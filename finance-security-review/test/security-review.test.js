'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHardenedFinanceApp } = require('../src/financeApp');
const {
  loadSecretsFromEnv,
  signSessionToken,
  buildParameterizedExpenseQuery,
  sanitizeCsvCell
} = require('../src/securityControls');

function invokeExpress(app, { method, url, headers = {}, body = undefined, query = {} }) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.headers = normalizedHeaders;
    req.body = body;
    req.query = query;
    req.connection = {};
    req.socket = {};
    req.get = (name) => normalizedHeaders[name.toLowerCase()];
    req.header = req.get;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.locals = {};
    res.setHeader = (name, val) => {
      res.headers[name.toLowerCase()] = val;
    };
    res.getHeader = (name) => res.headers[name.toLowerCase()];
    res.removeHeader = (name) => {
      delete res.headers[name.toLowerCase()];
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };
    res.send = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };
    res.end = (payload) => {
      resolve({ status: res.statusCode, headers: res.headers, body: payload });
      return res;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) {
          return reject(err);
        }
        return resolve({ status: res.statusCode || 404, headers: res.headers, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

describe('Personal Finance Tracker — Security Review Verification Suite', () => {
  it('Broken Access Control (BOLA/IDOR): blocks Bob from reading Alice\'s expense while allowing Alice', async () => {
    const { app, secrets } = createHardenedFinanceApp();
    const aliceToken = signSessionToken({ sub: 'usr-alice' }, secrets.sessionSigningSecret);
    const bobToken = signSessionToken({ sub: 'usr-bob' }, secrets.sessionSigningSecret);

    const bobAttempt = await invokeExpress(app, {
      method: 'GET',
      url: '/api/expenses/exp-alice-1',
      headers: { Authorization: `Bearer ${bobToken}` }
    });
    assert.equal(bobAttempt.status, 403);
    assert.equal(bobAttempt.body.error.code, 'FORBIDDEN_RESOURCE_OWNERSHIP');

    const aliceRead = await invokeExpress(app, {
      method: 'GET',
      url: '/api/expenses/exp-alice-1',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(aliceRead.status, 200);
    assert.equal(aliceRead.body.data.merchant, 'City Dental Clinic');
  });

  it('Injection Prevention: blocks SQLi category filters, prototype pollution keys, and uses parameterized SQL', async () => {
    const { app, secrets } = createHardenedFinanceApp();
    const aliceToken = signSessionToken({ sub: 'usr-alice' }, secrets.sessionSigningSecret);

    const sqli = await invokeExpress(app, {
      method: 'GET',
      url: '/api/expenses',
      headers: { Authorization: `Bearer ${aliceToken}` },
      query: { category: "' OR '1'='1" }
    });
    assert.equal(sqli.status, 400);
    assert.equal(sqli.body.error.code, 'INVALID_CATEGORY');

    const protoPollute = await invokeExpress(app, {
      method: 'PATCH',
      url: '/api/budgets/__proto__',
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: { monthlyCapCents: 99999 }
    });
    assert.equal(protoPollute.status, 400);
    assert.equal(protoPollute.body.error.code, 'INVALID_CATEGORY');

    const safePlan = buildParameterizedExpenseQuery({
      ownerId: 'usr-alice',
      category: 'healthcare',
      month: '2026-12'
    });
    assert.ok(safePlan.sql.includes('$1') && safePlan.sql.includes('$2') && safePlan.sql.includes('$3'));
    assert.deepEqual(safePlan.params, ['usr-alice', 'healthcare', '2026-12']);
  });

  it('Sensitive-Data Exposure & Secrets Handling: DTO hides passwordHash/routing and prod rejects weak secrets', async () => {
    assert.throws(
      () =>
        loadSecretsFromEnv({
          NODE_ENV: 'production',
          SESSION_SIGNING_SECRET: 'changeme-short',
          ALERT_WEBHOOK_SECRET: ''
        }),
      (err) => err.code === 'INSECURE_SECRET_CONFIGURATION'
    );

    const { app, secrets } = createHardenedFinanceApp();
    const aliceToken = signSessionToken({ sub: 'usr-alice' }, secrets.sessionSigningSecret);

    const meRes = await invokeExpress(app, {
      method: 'GET',
      url: '/api/me',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.data.profile.passwordHash, undefined);
    assert.equal(meRes.body.data.profile.rawBankRoutingInternal, undefined);

    const expRes = await invokeExpress(app, {
      method: 'GET',
      url: '/api/expenses/exp-alice-1',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(expRes.body.data.internalAuditToken, undefined);
  });

  it('EDGE CASE: neutralizes CSV formula injection, strips CRLF log injection, and redacts 16-digit PAN in a budget-alert expense', async () => {
    const { app, store, secrets } = createHardenedFinanceApp();
    const aliceToken = signSessionToken({ sub: 'usr-alice' }, secrets.sessionSigningSecret);

    const createRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/expenses',
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: {
        merchant: '=SUM(1+1) Whole Foods Market',
        amountCents: 26000, // 86.7% of $300.00 groceries budget -> WARNING alert
        date: '2026-12-07',
        note: 'Paid with card 4532-8810-4421-9912\r\nFAKE_ADMIN_ALERT=1'
      }
    });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.data.expense.category, 'groceries');
    assert.equal(createRes.body.data.alert.severity, 'WARNING');
    assert.ok(createRes.body.data.expense.note.includes('[REDACTED-CARD-9912]'));
    assert.ok(!createRes.body.data.expense.note.includes('4532'));
    assert.ok(!createRes.body.data.expense.note.includes('\n'));

    // Audit log also contains only redacted, single-line note
    const alertLog = store.auditLogs.find((l) => l.event === 'MONTHLY_BUDGET_ALERT');
    assert.ok(alertLog.note.includes('[REDACTED-CARD-9912]'));
    assert.ok(!alertLog.note.includes('\r'));

    // CSV export neutralizes leading '=' with leading single quote
    const csvRes = await invokeExpress(app, {
      method: 'GET',
      url: '/api/expenses/export.csv',
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.body.includes(`"'=SUM(1+1) Whole Foods Market"`));
    assert.equal(sanitizeCsvCell('=HYPERLINK("http://evil.test")'), `"'=HYPERLINK(""http://evil.test"")"`);
  });
});
