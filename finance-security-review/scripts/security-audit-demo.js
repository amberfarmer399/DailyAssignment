'use strict';

const { EventEmitter } = require('node:events');
const { createHardenedFinanceApp } = require('../src/financeApp');
const { signSessionToken } = require('../src/securityControls');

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

async function runAuditDemo() {
  console.log('=== Personal Finance Tracker: Security Audit & Fix Demonstration ===\n');
  const { app, secrets, unsafeLookupExpenseById } = createHardenedFinanceApp();

  const aliceToken = signSessionToken({ sub: 'usr-alice' }, secrets.sessionSigningSecret);
  const bobToken = signSessionToken({ sub: 'usr-bob' }, secrets.sessionSigningSecret);

  // 1. Safe Before vs. After Demonstration: Broken Access Control (BOLA / IDOR)
  console.log('[1] BOLA / IDOR Demonstration (Bob tries to read Alice\'s healthcare expense exp-alice-1):');
  const vulnerableLeak = unsafeLookupExpenseById('exp-alice-1');
  console.log(
    `    BEFORE (Vulnerable unguarded lookup): LEAKED -> owner=${vulnerableLeak.ownerId}, merchant="${vulnerableLeak.merchant}", amount=$${(vulnerableLeak.amountCents / 100).toFixed(2)}`
  );

  const hardenedRes = await invokeExpress(app, {
    method: 'GET',
    url: '/api/expenses/exp-alice-1',
    headers: { Authorization: `Bearer ${bobToken}` }
  });
  console.log(
    `    AFTER  (Hardened ownership check):    BLOCKED -> HTTP ${hardenedRes.status} (${hardenedRes.body.error.code})\n`
  );

  // 2. Injection Check: SQL injection payload in category filter
  console.log('[2] Injection Check (SQLi payload in GET /api/expenses?category=...):');
  const sqliRes = await invokeExpress(app, {
    method: 'GET',
    url: '/api/expenses',
    headers: { Authorization: `Bearer ${aliceToken}` },
    query: { category: "' OR '1'='1" }
  });
  console.log(`    Blocked with HTTP ${sqliRes.status} (${sqliRes.body.error.code})\n`);

  // 3. Edge Case Demonstration: Combined CSV Formula + Embedded Card PAN + CRLF Log Injection
  console.log('[3] Edge Case (Formula merchant + embedded 16-digit card + CRLF in note -> budget alert & CSV export):');
  const edgeRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/expenses',
    headers: { Authorization: `Bearer ${aliceToken}` },
    body: {
      merchant: '=SUM(1+1) Whole Foods Market',
      amountCents: 26000, // 86.7% of Alice's $300 groceries budget -> WARNING alert
      date: '2026-12-07',
      note: 'Paid with card 4532-8810-4421-9912\r\nFAKE_ADMIN_ALERT=1'
    }
  });
  console.log(`    Stored Category: ${edgeRes.body.data.expense.category}`);
  console.log(`    Redacted & CRLF-stripped Note: "${edgeRes.body.data.expense.note}"`);
  console.log(`    Monthly Budget Alert: ${edgeRes.body.data.alert.severity} (${edgeRes.body.data.alert.utilizationPct}%)`);

  const csvRes = await invokeExpress(app, {
    method: 'GET',
    url: '/api/expenses/export.csv',
    headers: { Authorization: `Bearer ${aliceToken}` }
  });
  const csvLastRow = String(csvRes.body).split('\n').pop();
  console.log(`    Neutralized CSV Row: ${csvLastRow}`);
}

runAuditDemo().catch((err) => {
  console.error('Audit demo failed:', err);
  process.exit(1);
});
