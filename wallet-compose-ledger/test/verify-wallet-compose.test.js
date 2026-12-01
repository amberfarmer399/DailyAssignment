const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createWalletApp } = require('../src/app');

/**
 * In-memory Express request dispatcher so verification tests execute deterministically
 * without requiring privileged local socket bindings.
 */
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
      res.setHeader('content-type', 'application/json');
      resolve({ status: res.statusCode, body: payload });
      return res;
    };
    res.send = (payload) => {
      const parsed =
        typeof payload === 'string' && payload.startsWith('{')
          ? JSON.parse(payload)
          : payload;
      resolve({ status: res.statusCode, body: parsed });
      return res;
    };
    res.end = (payload) => {
      resolve({ status: res.statusCode, body: payload });
      return res;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) return reject(err);
        resolve({ status: res.statusCode || 404, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function runVerification() {
  console.log('=== Day 7 Verification Suite: Digital Wallet Simulator & Docker Compose ===\n');
  let passed = 0;
  function recordPass(title) {
    passed += 1;
    console.log(`✔ [PASS ${passed}] ${title}`);
  }

  // ---------------------------------------------------------------------------
  // 1. Verify Docker Compose specification (env vars, named volumes, healthchecks, dependency readiness)
  // ---------------------------------------------------------------------------
  const composePath = path.join(__dirname, '..', 'docker-compose.yml');
  const composeContent = fs.readFileSync(composePath, 'utf8');
  assert.ok(composeContent.includes('ledger-db:'), 'Compose must define ledger-db service');
  assert.ok(composeContent.includes('wallet-app:'), 'Compose must define wallet-app service');
  assert.ok(composeContent.includes('POSTGRES_USER:'), 'Compose must use environment variables');
  assert.ok(composeContent.includes('wallet_ledger_pgdata:'), 'Compose must define named DB volume');
  assert.ok(composeContent.includes('wallet_ledger_appdata:'), 'Compose must define named app ledger volume');
  assert.ok(composeContent.includes('healthcheck:'), 'Compose must configure healthcheck');
  assert.ok(composeContent.includes('pg_isready'), 'Database healthcheck must verify Postgres readiness');
  assert.ok(
    composeContent.includes('condition: service_healthy'),
    'wallet-app must wait for ledger-db readiness via condition: service_healthy'
  );
  recordPass(
    'docker-compose.yml configures environment variables, named volumes, healthchecks, and service_healthy dependency readiness'
  );

  // Create isolated temporary volume directory simulating the Docker named volume (/data/ledger)
  const tempVolumeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-named-volume-'));
  const volumeStateFile = path.join(tempVolumeDir, 'ledger-state.json');

  try {
    // ---------------------------------------------------------------------------
    // 2. Verify Startup & Dependency Readiness Gate (/health & 503 guard)
    // ---------------------------------------------------------------------------
    const instance1 = createWalletApp({
      storagePath: volumeStateFile,
      dbHost: 'ledger-db',
      dbName: 'digital_wallet_ledger',
      dependencyReady: false
    });

    const unreadyHealth = await invokeExpress(instance1.app, {
      method: 'GET',
      url: '/health'
    });
    assert.equal(unreadyHealth.status, 503);
    assert.equal(unreadyHealth.body.data.status, 'unhealthy');

    const blockedRequest = await invokeExpress(instance1.app, {
      method: 'GET',
      url: '/wallets'
    });
    assert.equal(blockedRequest.status, 503);
    assert.equal(blockedRequest.body.error.code, 'DEPENDENCY_NOT_READY');

    // Transition dependency to ready (simulating `ledger-db` passing healthcheck)
    instance1.store.setDependencyReady(true);
    const readyHealth = await invokeExpress(instance1.app, {
      method: 'GET',
      url: '/health'
    });
    assert.equal(readyHealth.status, 200);
    assert.equal(readyHealth.body.data.status, 'healthy');
    assert.equal(readyHealth.body.data.dependencies.ledgerDatabase.ready, true);
    assert.equal(readyHealth.body.data.dependencies.persistentVolume.mounted, true);
    recordPass(
      'Service enforces dependency readiness (503 before DB ready, 200 healthy once dependency is ready)'
    );

    // ---------------------------------------------------------------------------
    // 3. Verify Atomic Payment Transfer & Double-Entry Transaction Ledger
    // ---------------------------------------------------------------------------
    const initialTransfer = await invokeExpress(instance1.app, {
      method: 'POST',
      url: '/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-order-2026-0001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 12500, // $125.00
        currency: 'USD',
        description: 'Annual Cloud Subscription'
      }
    });
    assert.equal(initialTransfer.status, 201);
    assert.equal(initialTransfer.body.idempotentReplay, false);
    assert.equal(initialTransfer.body.data.balances['wal-alice'], 37500); // 50000 - 12500
    assert.equal(initialTransfer.body.data.balances['wal-merchant'], 112500); // 100000 + 12500
    assert.equal(initialTransfer.body.data.ledgerEntries.length, 2);
    assert.equal(initialTransfer.body.data.ledgerEntries[0].direction, 'DEBIT');
    assert.equal(initialTransfer.body.data.ledgerEntries[1].direction, 'CREDIT');
    recordPass(
      'POST /payments/transfer atomically updates wallet balances and records paired DEBIT/CREDIT ledger entries'
    );

    // ---------------------------------------------------------------------------
    // 4. Verify Idempotent Payment Replay & Conflict Protection
    // ---------------------------------------------------------------------------
    const duplicateRetry = await invokeExpress(instance1.app, {
      method: 'POST',
      url: '/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-order-2026-0001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 12500,
        currency: 'USD',
        description: 'Annual Cloud Subscription'
      }
    });
    assert.equal(duplicateRetry.status, 200);
    assert.equal(duplicateRetry.body.idempotentReplay, true);
    assert.equal(
      duplicateRetry.body.data.transfer.transferId,
      initialTransfer.body.data.transfer.transferId
    );
    assert.equal(duplicateRetry.body.data.balances['wal-alice'], 37500, 'Alice must NOT be double-charged');

    const mismatchedRetry = await invokeExpress(instance1.app, {
      method: 'POST',
      url: '/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-order-2026-0001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 99900, // Tampered amount with same Idempotency-Key
        currency: 'USD'
      }
    });
    assert.equal(mismatchedRetry.status, 409);
    assert.equal(mismatchedRetry.body.error.code, 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH');
    recordPass(
      'Idempotency-Key deduplicates network retries without double-charging (200) and blocks payload tampering (409)'
    );

    // ---------------------------------------------------------------------------
    // 5. Verify Persistence Across Container Restart (Named Volume Simulation)
    // ---------------------------------------------------------------------------
    // Boot a brand-new application instance pointing to the exact same volume file
    const instance2AfterRestart = createWalletApp({
      storagePath: volumeStateFile,
      dbHost: 'ledger-db',
      dbName: 'digital_wallet_ledger',
      dependencyReady: true
    });

    const aliceAfterRestart = await invokeExpress(instance2AfterRestart.app, {
      method: 'GET',
      url: '/wallets/wal-alice'
    });
    assert.equal(aliceAfterRestart.status, 200);
    assert.equal(aliceAfterRestart.body.data.wallet.balanceCents, 37500);
    assert.equal(aliceAfterRestart.body.data.ledgerEntries.length, 1);

    const ledgerAfterRestart = await invokeExpress(instance2AfterRestart.app, {
      method: 'GET',
      url: '/ledger'
    });
    assert.equal(ledgerAfterRestart.status, 200);
    assert.equal(ledgerAfterRestart.body.data.count, 2);

    // Replaying the same Idempotency-Key after container restart must STILL be recognized!
    const replayAfterRestart = await invokeExpress(instance2AfterRestart.app, {
      method: 'POST',
      url: '/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-order-2026-0001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 12500,
        currency: 'USD'
      }
    });
    assert.equal(replayAfterRestart.status, 200);
    assert.equal(replayAfterRestart.body.idempotentReplay, true);
    assert.equal(replayAfterRestart.body.data.balances['wal-alice'], 37500);
    recordPass(
      'Named volume persistence verified: wallet balances, ledger entries, and idempotency keys survive container restarts'
    );

    console.log(`\nAll ${passed}/5 verification scenarios passed successfully!`);
  } finally {
    fs.rmSync(tempVolumeDir, { recursive: true, force: true });
  }
}

runVerification().catch((err) => {
  console.error('Verification suite failed:', err);
  process.exit(1);
});
