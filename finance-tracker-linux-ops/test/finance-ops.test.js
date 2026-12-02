'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FinanceTrackerService, categorizeExpense } = require('../src/financeService');

test('Expense categorization maps merchants automatically and respects explicit overrides', () => {
  assert.equal(categorizeExpense('Whole Foods Market #42'), 'groceries');
  assert.equal(categorizeExpense('Starbucks Coffee Downtown'), 'dining');
  assert.equal(categorizeExpense('ConEd Electric Utility'), 'utilities');
  assert.equal(categorizeExpense('Uber Trip to Airport'), 'transport');
  assert.equal(categorizeExpense('Local Bookstore'), 'uncategorized');
  assert.equal(categorizeExpense('Local Bookstore', 'Entertainment'), 'entertainment');
});

test('Monthly budget alerts trigger WARNING at >= 80% and CRITICAL at >= 100%', () => {
  const tmpLogs = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-logs-'));
  try {
    const service = new FinanceTrackerService({
      logDir: tmpLogs,
      budgets: { dining: 20000 } // $200.00 monthly cap
    });

    // 1. $100.00 (50%) -> OK, no alert
    const r1 = service.recordExpense({
      merchant: 'Downtown Bistro',
      amountCents: 10000,
      date: '2026-12-01'
    });
    assert.equal(r1.expense.category, 'dining');
    assert.equal(r1.budgetStatus.alertLevel, 'OK');
    assert.equal(r1.alert, null);

    // 2. +$60.00 = $160.00 (80.0%) -> WARNING alert persisted to budget-alerts.log
    const r2 = service.recordExpense({
      merchant: 'Artisan Coffee Cafe',
      amountCents: 6000,
      date: '2026-12-02'
    });
    assert.equal(r2.budgetStatus.utilizationPct, 80);
    assert.equal(r2.budgetStatus.alertLevel, 'WARNING');
    assert.equal(r2.alert.event, 'BUDGET_WARNING_80PCT');
    assert.equal(r2.alertDelivery.persisted, true);

    // 3. +$55.00 = $215.00 (107.5%) -> CRITICAL exceeded alert persisted
    const r3 = service.recordExpense({
      merchant: 'Harbor Sushi Restaurant',
      amountCents: 5500,
      date: '2026-12-03'
    });
    assert.equal(r3.budgetStatus.utilizationPct, 107.5);
    assert.equal(r3.budgetStatus.alertLevel, 'CRITICAL');
    assert.equal(r3.alert.event, 'BUDGET_EXCEEDED_100PCT');
    assert.equal(r3.alertDelivery.persisted, true);

    const alertLines = fs
      .readFileSync(path.join(tmpLogs, 'budget-alerts.log'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(alertLines.length, 2);
  } finally {
    fs.rmSync(tmpLogs, { recursive: true, force: true });
  }
});

test('EDGE CASE: Read-only budget-alerts.log (chmod 0444 -> EACCES) degrades gracefully and recovers after chmod 0644', () => {
  const tmpLogs = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-perm-edge-'));
  const alertLogPath = path.join(tmpLogs, 'budget-alerts.log');
  try {
    const service = new FinanceTrackerService({
      logDir: tmpLogs,
      budgets: { transport: 10000 } // $100.00 cap
    });

    // Simulate misconfigured read-only permissions (0444) on budget-alerts.log
    fs.writeFileSync(alertLogPath, '', { mode: 0o644 });
    fs.chmodSync(alertLogPath, 0o444);

    // Record $90 Uber expense (90% -> WARNING alert tries to write to read-only log)
    const blockedResult = service.recordExpense({
      merchant: 'Uber Airport Transfer',
      amountCents: 9000,
      date: '2026-12-02'
    });

    // Expense is still safely recorded; alert delivery captures EACCES instead of crashing
    assert.equal(blockedResult.expense.category, 'transport');
    assert.equal(blockedResult.alert.event, 'BUDGET_WARNING_80PCT');
    assert.equal(blockedResult.alertDelivery.persisted, false);
    assert.equal(blockedResult.alertDelivery.errorCode, 'EACCES');

    // Verify diagnostic ERROR with chmod remediation was written to finance-tracker.log
    const appLog = fs.readFileSync(path.join(tmpLogs, 'finance-tracker.log'), 'utf8');
    assert.ok(appLog.includes('ALERT_LOG_WRITE_FAILED'));
    assert.ok(appLog.includes('EACCES'));

    // Repair permissions (chmod 0644) and record another expense exceeding 100%
    fs.chmodSync(alertLogPath, 0o644);
    const recoveredResult = service.recordExpense({
      merchant: 'Metro Monthly Pass',
      amountCents: 2500,
      date: '2026-12-02'
    });
    assert.equal(recoveredResult.alert.event, 'BUDGET_EXCEEDED_100PCT');
    assert.equal(recoveredResult.alertDelivery.persisted, true);
  } finally {
    if (fs.existsSync(alertLogPath)) {
      fs.chmodSync(alertLogPath, 0o644);
    }
    fs.rmSync(tmpLogs, { recursive: true, force: true });
  }
});
