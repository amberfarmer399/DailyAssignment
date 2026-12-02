'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MONTHLY_BUDGETS_CENTS = {
  groceries: 40000,     // $400.00
  dining: 20000,        // $200.00
  utilities: 15000,     // $150.00
  transport: 12000,     // $120.00
  entertainment: 10000, // $100.00
  housing: 150000       // $1,500.00
};

const CATEGORY_RULES = [
  { category: 'groceries', keywords: ['whole foods', 'trader joe', 'kroger', 'aldi', 'market', 'grocery'] },
  { category: 'dining', keywords: ['cafe', 'coffee', 'bistro', 'pizza', 'restaurant', 'sushi', 'starbucks'] },
  { category: 'utilities', keywords: ['electric', 'water', 'internet', 'fiber', 'gas bill', 'coned', 'power'] },
  { category: 'transport', keywords: ['uber', 'lyft', 'metro', 'transit', 'shell', 'fuel', 'parking', 'train'] },
  { category: 'entertainment', keywords: ['cinema', 'spotify', 'netflix', 'concert', 'theater', 'museum'] },
  { category: 'housing', keywords: ['rent', 'mortgage', 'hoa', 'apartment'] }
];

function categorizeExpense(merchant, explicitCategory) {
  if (explicitCategory && typeof explicitCategory === 'string' && explicitCategory.trim() !== '') {
    return explicitCategory.trim().toLowerCase();
  }
  const normalized = String(merchant || '').toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((kw) => normalized.includes(kw))) {
      return rule.category;
    }
  }
  return 'uncategorized';
}

class FinanceTrackerService {
  constructor(options = {}) {
    this.budgets = { ...DEFAULT_MONTHLY_BUDGETS_CENTS, ...(options.budgets || {}) };
    this.expenses = [];
    this.logDir = options.logDir || path.join(__dirname, '..', 'logs');
    this.appLogPath = path.join(this.logDir, 'finance-tracker.log');
    this.alertLogPath = path.join(this.logDir, 'budget-alerts.log');
    this.sequence = 0;

    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
  }

  writeLog(filePath, entry) {
    const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n';
    try {
      fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o644 });
      return { persisted: true, filePath };
    } catch (err) {
      return {
        persisted: false,
        filePath,
        errorCode: err.code || 'LOG_WRITE_ERROR',
        message: err.message
      };
    }
  }

  recordExpense({ merchant, amountCents, date, category }) {
    if (!merchant || typeof merchant !== 'string' || merchant.trim().length < 2) {
      const err = new Error('Merchant name is required (min 2 characters).');
      err.code = 'INVALID_MERCHANT';
      err.status = 400;
      throw err;
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      const err = new Error("'amountCents' must be a positive integer.");
      err.code = 'INVALID_AMOUNT';
      err.status = 400;
      throw err;
    }
    const isoDate = date || new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
      const err = new Error("'date' must be formatted as YYYY-MM-DD.");
      err.code = 'INVALID_DATE';
      err.status = 400;
      throw err;
    }

    const month = isoDate.slice(0, 7); // YYYY-MM
    const resolvedCategory = categorizeExpense(merchant, category);
    this.sequence += 1;

    const expense = {
      expenseId: `exp-${this.sequence}`,
      merchant: merchant.trim(),
      category: resolvedCategory,
      amountCents,
      date: isoDate,
      month
    };
    this.expenses.push(expense);

    const monthSummary = this.getCategoryMonthlySummary(month, resolvedCategory);
    let alert = null;
    let alertDelivery = null;

    if (monthSummary.alertLevel !== 'OK') {
      alert = {
        event: monthSummary.alertLevel === 'CRITICAL' ? 'BUDGET_EXCEEDED_100PCT' : 'BUDGET_WARNING_80PCT',
        severity: monthSummary.alertLevel,
        month,
        category: resolvedCategory,
        spentCents: monthSummary.spentCents,
        budgetCents: monthSummary.budgetCents,
        utilizationPct: monthSummary.utilizationPct,
        triggeredByExpenseId: expense.expenseId
      };

      alertDelivery = this.writeLog(this.alertLogPath, alert);
      if (!alertDelivery.persisted) {
        // Edge-case resilience: log permission/IO failure without dropping the expense
        this.writeLog(this.appLogPath, {
          level: 'ERROR',
          event: 'ALERT_LOG_WRITE_FAILED',
          errorCode: alertDelivery.errorCode,
          filePath: this.alertLogPath,
          remediation: `Check file ownership/permissions with 'ls -la ${this.alertLogPath}' and fix with 'chmod 644 ${this.alertLogPath}'`
        });
      }
    }

    this.writeLog(this.appLogPath, {
      level: 'INFO',
      event: 'EXPENSE_RECORDED',
      expenseId: expense.expenseId,
      category: resolvedCategory,
      amountCents,
      month,
      alertLevel: monthSummary.alertLevel
    });

    return {
      expense,
      budgetStatus: monthSummary,
      alert,
      alertDelivery
    };
  }

  getCategoryMonthlySummary(month, category) {
    const spentCents = this.expenses
      .filter((e) => e.month === month && e.category === category)
      .reduce((sum, e) => sum + e.amountCents, 0);
    const budgetCents = this.budgets[category] || null;

    if (!budgetCents) {
      return {
        month,
        category,
        spentCents,
        budgetCents: null,
        utilizationPct: null,
        alertLevel: 'OK'
      };
    }

    const utilizationPct = Number(((spentCents / budgetCents) * 100).toFixed(1));
    let alertLevel = 'OK';
    if (utilizationPct >= 100) {
      alertLevel = 'CRITICAL';
    } else if (utilizationPct >= 80) {
      alertLevel = 'WARNING';
    }

    return {
      month,
      category,
      spentCents,
      budgetCents,
      remainingCents: budgetCents - spentCents,
      utilizationPct,
      alertLevel
    };
  }

  getMonthlyOverview(month) {
    const categories = new Set([
      ...Object.keys(this.budgets),
      ...this.expenses.filter((e) => e.month === month).map((e) => e.category)
    ]);

    const breakdown = [];
    for (const category of categories) {
      breakdown.push(this.getCategoryMonthlySummary(month, category));
    }
    return {
      month,
      categories: breakdown
    };
  }
}

module.exports = {
  FinanceTrackerService,
  categorizeExpense,
  DEFAULT_MONTHLY_BUDGETS_CENTS
};
