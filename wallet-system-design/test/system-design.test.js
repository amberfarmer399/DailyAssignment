'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { WalletSystemArchitecture } = require('../src/architectureSimulator');

describe('Digital Wallet Simulator — Component System Design Verification', () => {
  it('enforces deterministic row-lock ordering (deadlock prevention), double-entry ledger, and idempotency', () => {
    const sys = new WalletSystemArchitecture({
      initialWallets: { 'wal-alice': 50000, 'wal-bob': 30000 }
    });

    const t1 = sys.submitPayment({
      idempotencyKey: 'idem-001',
      fromWalletId: 'wal-bob',
      toWalletId: 'wal-alice',
      amountCents: 5000
    });
    const t2 = sys.submitPayment({
      idempotencyKey: 'idem-002',
      fromWalletId: 'wal-alice',
      toWalletId: 'wal-bob',
      amountCents: 2000
    });

    // Both opposing directions lock in identical sorted order ['wal-alice', 'wal-bob']
    assert.deepEqual(t1.lockOrder, ['wal-alice', 'wal-bob']);
    assert.deepEqual(t2.lockOrder, ['wal-alice', 'wal-bob']);

    // Idempotent replay returns cached receipt without double-debiting
    const replay = sys.submitPayment({
      idempotencyKey: 'idem-001',
      fromWalletId: 'wal-bob',
      toWalletId: 'wal-alice',
      amountCents: 5000
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(sys.db.getTotalSystemBalanceCents(), 80000);
  });

  it('isolates failure boundaries: Redis & Queue outages do NOT break payments, while Primary DB outage fails fast (503)', () => {
    const sys = new WalletSystemArchitecture({
      initialWallets: { 'wal-alice': 50000, 'wal-merchant': 100000 }
    });

    // Simulate BOTH soft dependencies failing simultaneously (Redis down + Queue Worker down)
    sys.cache.down = true;
    sys.worker.down = true;

    const payment = sys.submitPayment({
      idempotencyKey: 'idem-outage-1',
      fromWalletId: 'wal-alice',
      toWalletId: 'wal-merchant',
      amountCents: 12500
    });
    assert.equal(payment.idempotentReplay, false);
    assert.equal(sys.db.outboxEvents[0].status, 'PENDING');
    assert.equal(sys.worker.deliveredReceipts.length, 0);

    // Reads degrade gracefully to Read Replica bypass while Redis is down
    const summary = sys.getWalletSummary('wal-alice');
    assert.equal(summary.source, 'READ_REPLICA_BYPASS');
    assert.equal(summary.summary.balanceCents, 37500);

    // Worker recovers -> drains durable transactional outbox with zero lost notifications
    sys.worker.down = false;
    const drain = sys.worker.drainOutbox();
    assert.equal(drain.delivered, 1);
    assert.equal(sys.worker.deliveredReceipts.length, 1);

    // Hard Failure Boundary: Primary Ledger DB outage rejects writes fast with 503
    sys.db.down = true;
    assert.throws(
      () =>
        sys.submitPayment({
          idempotencyKey: 'idem-hard-fail',
          fromWalletId: 'wal-alice',
          toWalletId: 'wal-merchant',
          amountCents: 1000
        }),
      (err) => err.code === 'PRIMARY_LEDGER_UNAVAILABLE' && err.status === 503
    );
  });

  it('scales hot-merchant write bottleneck via 8 sharded settlement buckets with exact money conservation', () => {
    const PAYMENT_COUNT = 80;
    const initialWallets = { 'wal-merchant': 0 };
    for (let i = 0; i < PAYMENT_COUNT; i += 1) {
      initialWallets[`wal-cust-${i}`] = 10000;
    }

    // 1. Unsharded baseline: all 80 writes contend on single 'wal-merchant' row
    const unsharded = new WalletSystemArchitecture({ initialWallets });
    for (let i = 0; i < PAYMENT_COUNT; i += 1) {
      unsharded.submitPayment({
        idempotencyKey: `unsharded-${i}`,
        fromWalletId: `wal-cust-${i}`,
        toWalletId: 'wal-merchant',
        amountCents: 1000
      });
    }
    const unshardedHotRowLocks = unsharded.db.rowLockHits.get('wal-merchant');
    assert.equal(unshardedHotRowLocks, 80);

    // 2. Scaled with 8 sharded merchant sub-buckets ('wal-merchant#0..#7')
    const sharded = new WalletSystemArchitecture({
      initialWallets,
      hotMerchantShards: { 'wal-merchant': 8 }
    });
    const totalBefore = sharded.db.getTotalSystemBalanceCents();

    for (let i = 0; i < PAYMENT_COUNT; i += 1) {
      sharded.submitPayment({
        idempotencyKey: `sharded-${i}`,
        fromWalletId: `wal-cust-${i}`,
        toWalletId: 'wal-merchant',
        amountCents: 1000
      });
    }

    let peakShardLocks = 0;
    for (let b = 0; b < 8; b += 1) {
      peakShardLocks = Math.max(peakShardLocks, sharded.db.rowLockHits.get(`wal-merchant#${b}`) || 0);
    }

    assert.ok(
      peakShardLocks < 20,
      `Expected peak shard lock contention (<20) to be dramatically lower than unsharded (80), got ${peakShardLocks}`
    );

    // Merchant summary reflects real-time combined balance even before sweep
    const liveSummary = sharded.getWalletSummary('wal-merchant');
    assert.equal(liveSummary.summary.balanceCents, 80000);

    // Sweep sub-buckets into main merchant wallet -> exact zero-cent conservation
    const sweep = sharded.sweepMerchantBuckets('wal-merchant');
    assert.equal(sweep.sweptCents, 80000);
    assert.equal(sweep.mainBalanceCents, 80000);
    assert.equal(sharded.db.getTotalSystemBalanceCents(), totalBefore);
  });
});
