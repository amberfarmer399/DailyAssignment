'use strict';

const express = require('express');
const {
  createSecurityError,
  loadSecretsFromEnv,
  verifySessionToken,
  validateCategory,
  buildParameterizedExpenseQuery,
  stripLogInjection,
  sanitizeCsvCell,
  redactSensitiveData,
  toPublicExpense,
  toPublicUser
} = require('./securityControls');

const CATEGORY_KEYWORDS = [
  { category: 'groceries', keywords: ['whole foods', 'trader joe', 'kroger', 'market', 'grocery'] },
  { category: 'dining', keywords: ['cafe', 'coffee', 'bistro', 'restaurant', 'pizza'] },
  { category: 'utilities', keywords: ['electric', 'water', 'internet', 'fiber', 'power'] },
  { category: 'transport', keywords: ['uber', 'lyft', 'metro', 'transit', 'fuel'] },
  { category: 'healthcare', keywords: ['clinic', 'pharmacy', 'dental', 'hospital', 'medical'] },
  { category: 'entertainment', keywords: ['cinema', 'spotify', 'netflix', 'concert'] }
];

function inferCategory(merchant, explicitCategory) {
  if (explicitCategory !== undefined && explicitCategory !== '') {
    return validateCategory(explicitCategory);
  }
  const normalized = String(merchant || '').toLowerCase();
  for (const rule of CATEGORY_KEYWORDS) {
    if (rule.keywords.some((kw) => normalized.includes(kw))) {
      return rule.category;
    }
  }
  return 'uncategorized';
}

function createSeedFinanceStore() {
  return {
    users: [
      {
        id: 'usr-alice',
        name: 'Alice Vance',
        email: 'alice@budgetguard.io',
        passwordHash: 'scrypt$demo-salt$demo-derived-key-never-exposed',
        rawBankRoutingInternal: '021000021-INTERNAL-ONLY',
        budgets: {
          groceries: 30000, // $300.00
          dining: 15000,
          healthcare: 25000,
          utilities: 15000
        }
      },
      {
        id: 'usr-bob',
        name: 'Bob Rivera',
        email: 'bob@budgetguard.io',
        passwordHash: 'scrypt$demo-salt-bob$demo-derived-key-never-exposed',
        rawBankRoutingInternal: '026009593-INTERNAL-ONLY',
        budgets: {
          groceries: 25000,
          dining: 20000
        }
      }
    ],
    expenses: [
      {
        expenseId: 'exp-alice-1',
        ownerId: 'usr-alice',
        merchant: 'City Dental Clinic',
        category: 'healthcare',
        amountCents: 18500,
        date: '2026-12-01',
        month: '2026-12',
        note: 'Routine checkup paid with [REDACTED-CARD-4242]',
        internalAuditToken: 'audit-secret-do-not-leak'
      },
      {
        expenseId: 'exp-bob-1',
        ownerId: 'usr-bob',
        merchant: 'Metro Coffee Cafe',
        category: 'dining',
        amountCents: 1450,
        date: '2026-12-02',
        month: '2026-12',
        note: 'Morning espresso',
        internalAuditToken: 'audit-secret-bob'
      }
    ],
    auditLogs: []
  };
}

function createHardenedFinanceApp(options = {}) {
  const secrets = options.secrets || loadSecretsFromEnv(options.env || process.env);
  const store = options.store || createSeedFinanceStore();
  const app = express();
  app.use(express.json());

  // Safe reference helper used ONLY in scripts/security-audit-demo.js to contrast vulnerable IDOR lookup
  function unsafeLookupExpenseById(expenseId) {
    return store.expenses.find((e) => e.expenseId === expenseId) || null;
  }

  // Authentication Middleware
  function authenticate(req, _res, next) {
    const header = req.headers && (req.headers.authorization || req.headers.Authorization);
    if (!header || !String(header).startsWith('Bearer ')) {
      return next(
        createSecurityError('UNAUTHORIZED', 'Missing Bearer token in Authorization header.', 401)
      );
    }
    try {
      const token = String(header).slice('Bearer '.length).trim();
      const claims = verifySessionToken(token, secrets.sessionSigningSecret);
      const user = store.users.find((u) => u.id === claims.sub);
      if (!user) {
        return next(createSecurityError('UNAUTHORIZED', 'Authenticated user no longer exists.', 401));
      }
      req.user = user;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  // GET /api/me — DTO allowlist prevents passwordHash / internal routing leakage
  app.get('/api/me', authenticate, (req, res) => {
    return res.status(200).json({
      success: true,
      data: {
        profile: toPublicUser(req.user),
        budgets: { ...req.user.budgets }
      }
    });
  });

  // GET /api/expenses/export.csv — Owned-only CSV export with spreadsheet formula neutralization
  app.get('/api/expenses/export.csv', authenticate, (req, res) => {
    const owned = store.expenses.filter((e) => e.ownerId === req.user.id);
    const headerRow = ['expenseId', 'date', 'merchant', 'category', 'amountCents', 'note'].join(',');
    const rows = owned.map((e) =>
      [
        sanitizeCsvCell(e.expenseId),
        sanitizeCsvCell(e.date),
        sanitizeCsvCell(e.merchant),
        sanitizeCsvCell(e.category),
        sanitizeCsvCell(e.amountCents),
        sanitizeCsvCell(e.note)
      ].join(',')
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="expenses.csv"');
    return res.status(200).send([headerRow, ...rows].join('\n'));
  });

  // GET /api/expenses/:expenseId — Strict BOLA/IDOR Ownership Check + Public DTO
  app.get('/api/expenses/:expenseId', authenticate, (req, res, next) => {
    const expense = store.expenses.find((e) => e.expenseId === req.params.expenseId);
    if (!expense) {
      return next(createSecurityError('EXPENSE_NOT_FOUND', 'Expense not found.', 404));
    }
    if (expense.ownerId !== req.user.id) {
      store.auditLogs.push({
        event: 'BOLA_ACCESS_DENIED',
        actorId: req.user.id,
        targetExpenseId: expense.expenseId
      });
      return next(
        createSecurityError(
          'FORBIDDEN_RESOURCE_OWNERSHIP',
          'Access denied. You can only access your own personal finance expenses.',
          403
        )
      );
    }
    return res.status(200).json({
      success: true,
      data: toPublicExpense(expense)
    });
  });

  // GET /api/expenses — Parameterized query builder + strict category allowlist
  app.get('/api/expenses', authenticate, (req, res, next) => {
    try {
      const category = req.query && req.query.category;
      const month = req.query && req.query.month;
      const parameterizedQuery = buildParameterizedExpenseQuery({
        ownerId: req.user.id,
        category,
        month
      });

      const filtered = store.expenses
        .filter((e) => e.ownerId === req.user.id)
        .filter((e) => (!category ? true : e.category === validateCategory(category)))
        .filter((e) => (!month ? true : e.month === month))
        .map(toPublicExpense);

      return res.status(200).json({
        success: true,
        data: {
          queryPlan: parameterizedQuery,
          count: filtered.length,
          expenses: filtered
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/expenses — Categorize, redact sensitive PII/PAN, strip CRLF, evaluate budget alerts
  app.post('/api/expenses', authenticate, (req, res, next) => {
    try {
      const { merchant, amountCents, date, category, note } = req.body || {};
      if (typeof merchant !== 'string' || merchant.trim().length < 2) {
        throw createSecurityError('INVALID_MERCHANT', 'Merchant must be a string (min 2 chars).', 400);
      }
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        throw createSecurityError('INVALID_AMOUNT', "'amountCents' must be a positive integer.", 400);
      }
      const isoDate = date || '2026-12-07';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
        throw createSecurityError('INVALID_DATE', "'date' must use YYYY-MM-DD format.", 400);
      }

      const safeMerchant = stripLogInjection(merchant);
      const safeNote = redactSensitiveData(stripLogInjection(note || ''));
      const resolvedCategory = inferCategory(safeMerchant, category);
      const month = isoDate.slice(0, 7);

      const newExpense = {
        expenseId: `exp-${req.user.id}-${store.expenses.length + 1}`,
        ownerId: req.user.id,
        merchant: safeMerchant,
        category: resolvedCategory,
        amountCents,
        date: isoDate,
        month,
        note: safeNote,
        internalAuditToken: 'internal-only-never-serialized'
      };
      store.expenses.push(newExpense);

      // Evaluate monthly budget alert strictly for authenticated owner
      const budgetCents = req.user.budgets[resolvedCategory] || null;
      const spentCents = store.expenses
        .filter((e) => e.ownerId === req.user.id && e.month === month && e.category === resolvedCategory)
        .reduce((sum, e) => sum + e.amountCents, 0);

      let alert = null;
      if (budgetCents) {
        const utilizationPct = Number(((spentCents / budgetCents) * 100).toFixed(1));
        if (utilizationPct >= 80) {
          alert = {
            severity: utilizationPct >= 100 ? 'CRITICAL' : 'WARNING',
            category: resolvedCategory,
            month,
            spentCents,
            budgetCents,
            utilizationPct
          };
          store.auditLogs.push({
            event: 'MONTHLY_BUDGET_ALERT',
            ownerId: req.user.id,
            category: resolvedCategory,
            severity: alert.severity,
            merchant: safeMerchant,
            note: safeNote
          });
        }
      }

      return res.status(201).json({
        success: true,
        data: {
          expense: toPublicExpense(newExpense),
          alert
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  // PATCH /api/budgets/:category — Enforces category allowlist & blocks prototype pollution
  app.patch('/api/budgets/:category', authenticate, (req, res, next) => {
    try {
      const safeCategory = validateCategory(req.params.category);
      const { monthlyCapCents } = req.body || {};
      if (!Number.isInteger(monthlyCapCents) || monthlyCapCents < 100) {
        throw createSecurityError(
          'INVALID_BUDGET_CAP',
          "'monthlyCapCents' must be an integer >= 100.",
          400
        );
      }
      req.user.budgets[safeCategory] = monthlyCapCents;
      return res.status(200).json({
        success: true,
        data: {
          category: safeCategory,
          monthlyCapCents
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  // Centralized Error Middleware — sanitizes internal errors (never leaks stack traces or secrets)
  app.use((err, _req, res, _next) => {
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      error: {
        code: err.code || 'INTERNAL_SERVER_ERROR',
        message: status >= 500 ? 'An unexpected internal error occurred.' : err.message
      }
    });
  });

  return { app, store, secrets, unsafeLookupExpenseById };
}

module.exports = { createHardenedFinanceApp };
