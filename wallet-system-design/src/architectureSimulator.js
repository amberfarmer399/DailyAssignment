'use strict';

const crypto = require('node:crypto');

function createSystemError(code, message, status = 500) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function fingerprint({ fromWalletId, toWalletId, amountCents }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ fromWalletId, toWalletId, amountCents }))
    .digest('hex');
}

/**
 * Models the ACID Primary Ledger DB (PostgreSQL) with:
 * - Deterministic row-lock ordering (prevents AB/BA deadlocks)
 * - Append-only double-entry ledger_entries (DEBIT + CREDIT)
 * - Idempotency key deduplication
 * - Transactional Outbox (outbox_events) committed in the same transaction
 */
class PrimaryLedgerDB {
  constructor(initialWallets = {}) {
    this.down = false;
    this.wallets = new Map();
    for (const [walletId, balanceCents] of Object.entries(initialWallets)) {
      this.wallets.set(walletId, { walletId, balanceCents });
    }
    this.ledgerEntries = [];
    this.idempotencyRecords = new Map();
    this.outboxEvents = [];
    this.rowLockHits = new Map(); // Tracks per-wallet lock contention for bottleneck analysis
    this.lockHistory = [];
    this.txSeq = 0;
  }

  ensureWallet(walletId, initialBalanceCents = 0) {
    if (!this.wallets.has(walletId)) {
      this.wallets.set(walletId, { walletId, balanceCents: initialBalanceCents });
    }
  }

  getTotalSystemBalanceCents() {
    let sum = 0;
    for (const wallet of this.wallets.values()) {
      sum += wallet.balanceCents;
    }
    return sum;
  }

  commitTransfer({ idempotencyKey, fromWalletId, toWalletId, amountCents, logicalRecipientId }) {
    if (this.down) {
      throw createSystemError(
        'PRIMARY_LEDGER_UNAVAILABLE',
        'Hard failure boundary: Primary Ledger DB is unavailable; payment rejected safely.',
        503
      );
    }

    const reqFp = fingerprint({
      fromWalletId,
      toWalletId: logicalRecipientId || toWalletId,
      amountCents
    });

    const existing = this.idempotencyRecords.get(idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== reqFp) {
        throw createSystemError(
          'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH',
          `Idempotency-Key '${idempotencyKey}' reused with mismatched parameters.`,
          409
        );
      }
      return { idempotentReplay: true, receipt: existing.receipt };
    }

    // Deterministic lock ordering: always lock lexicographically smaller walletId first
    const lockOrder = [fromWalletId, toWalletId].sort();
    this.lockHistory.push(lockOrder);
    for (const id of lockOrder) {
      this.rowLockHits.set(id, (this.rowLockHits.get(id) || 0) + 1);
    }

    const sender = this.wallets.get(fromWalletId);
    const receiver = this.wallets.get(toWalletId);
    if (!sender || !receiver) {
      throw createSystemError('WALLET_NOT_FOUND', 'Sender or recipient wallet not found.', 404);
    }
    if (sender.balanceCents < amountCents) {
      throw createSystemError('INSUFFICIENT_FUNDS', 'Insufficient funds.', 422);
    }

    // Atomic balance mutation + double-entry ledger + transactional outbox event
    this.txSeq += 1;
    const transferId = `tx-${this.txSeq}`;
    sender.balanceCents -= amountCents;
    receiver.balanceCents += amountCents;

    const debitEntry = {
      transferId,
      walletId: fromWalletId,
      direction: 'DEBIT',
      amountCents,
      balanceAfterCents: sender.balanceCents
    };
    const creditEntry = {
      transferId,
      walletId: toWalletId,
      direction: 'CREDIT',
      amountCents,
      balanceAfterCents: receiver.balanceCents
    };
    this.ledgerEntries.push(debitEntry, creditEntry);

    const outboxEvent = {
      eventId: `outbox-${this.txSeq}`,
      eventType: 'PAYMENT_COMPLETED',
      transferId,
      fromWalletId,
      toWalletId: logicalRecipientId || toWalletId,
      settlementBucketId: toWalletId,
      amountCents,
      status: 'PENDING',
      attempts: 0
    };
    this.outboxEvents.push(outboxEvent);

    const receipt = {
      transferId,
      idempotencyKey,
      fromWalletId,
      toWalletId: logicalRecipientId || toWalletId,
      settlementBucketId: toWalletId,
      amountCents,
      outboxEventId: outboxEvent.eventId
    };
    this.idempotencyRecords.set(idempotencyKey, { fingerprint: reqFp, receipt });

    return { idempotentReplay: false, receipt, lockOrder };
  }
}

/**
 * Models Redis Cache-Aside layer with injectable outage for soft failure boundary testing.
 */
class CacheLayer {
  constructor() {
    this.down = false;
    this.store = new Map();
  }

  get(key) {
    if (this.down) {
      throw createSystemError('REDIS_UNAVAILABLE', 'Redis cache unreachable.', 503);
    }
    return this.store.has(key) ? this.store.get(key) : null;
  }

  set(key, value) {
    if (this.down) {
      throw createSystemError('REDIS_UNAVAILABLE', 'Redis cache unreachable.', 503);
    }
    this.store.set(key, value);
  }

  del(...keys) {
    if (this.down) {
      throw createSystemError('REDIS_UNAVAILABLE', 'Redis cache unreachable.', 503);
    }
    for (const key of keys) {
      this.store.delete(key);
    }
  }
}

/**
 * Models Async Outbox Relay + Notification Worker + Dead-Letter Queue (DLQ).
 */
class OutboxQueueWorker {
  constructor(db, options = {}) {
    this.db = db;
    this.down = false;
    this.maxAttempts = options.maxAttempts || 3;
    this.deliveredReceipts = [];
    this.deadLetterQueue = [];
  }

  drainOutbox() {
    if (this.down) {
      return { delivered: 0, deferred: this.db.outboxEvents.filter((e) => e.status === 'PENDING').length };
    }

    let delivered = 0;
    for (const evt of this.db.outboxEvents) {
      if (evt.status !== 'PENDING') continue;
      evt.attempts += 1;

      if (evt.forcePoisonFailure) {
        if (evt.attempts >= this.maxAttempts) {
          evt.status = 'DLQ';
          this.deadLetterQueue.push({ ...evt });
        }
        continue;
      }

      evt.status = 'DELIVERED';
      this.deliveredReceipts.push({
        eventId: evt.eventId,
        transferId: evt.transferId,
        toWalletId: evt.toWalletId,
        amountCents: evt.amountCents
      });
      delivered += 1;
    }

    return { delivered, deferred: 0 };
  }
}

/**
 * Orchestrates the stateless Digital Wallet API layer over Primary DB, Read Replica,
 * Redis Cache, Async Outbox Worker, and optional Hot-Merchant Sharded Settlement Buckets.
 */
class WalletSystemArchitecture {
  constructor({ initialWallets, hotMerchantShards = {} } = {}) {
    this.db = new PrimaryLedgerDB(initialWallets);
    this.cache = new CacheLayer();
    this.worker = new OutboxQueueWorker(this.db);
    this.hotMerchantShards = { ...hotMerchantShards }; // e.g., { 'wal-merchant': 8 }

    // Provision sharded sub-bucket rows for configured hot merchants
    for (const [merchantId, shardCount] of Object.entries(this.hotMerchantShards)) {
      this.db.ensureWallet(merchantId, 0);
      for (let i = 0; i < shardCount; i += 1) {
        this.db.ensureWallet(`${merchantId}#${i}`, 0);
      }
    }
  }

  _resolveSettlementBucket(toWalletId, idempotencyKey) {
    const shardCount = this.hotMerchantShards[toWalletId];
    if (!shardCount || shardCount <= 1) {
      return toWalletId;
    }
    const digest = crypto.createHash('sha256').update(idempotencyKey).digest();
    const bucketIdx = digest.readUInt32BE(0) % shardCount;
    return `${toWalletId}#${bucketIdx}`;
  }

  submitPayment({ idempotencyKey, fromWalletId, toWalletId, amountCents }) {
    const settlementBucketId = this._resolveSettlementBucket(toWalletId, idempotencyKey);
    const result = this.db.commitTransfer({
      idempotencyKey,
      fromWalletId,
      toWalletId: settlementBucketId,
      amountCents,
      logicalRecipientId: toWalletId
    });

    // Soft failure boundary: cache invalidation failure never rolls back a committed payment
    if (!result.idempotentReplay) {
      try {
        this.cache.del(`wallet:v1:summary:${fromWalletId}`, `wallet:v1:summary:${toWalletId}`);
      } catch (_cacheErr) {
        // Bounded 60s TTL acts as safety net while Redis recovers
      }
      // Best-effort async relay trigger (if worker is down, event remains durable in outbox)
      this.worker.drainOutbox();
    }

    return result;
  }

  getWalletSummary(walletId) {
    const key = `wallet:v1:summary:${walletId}`;
    let cacheBypassed = false;

    try {
      const cached = this.cache.get(key);
      if (cached) {
        return { source: 'REDIS_CACHE_HIT', cacheBypassed: false, summary: cached };
      }
    } catch (_cacheErr) {
      cacheBypassed = true;
    }

    const wallet = this.db.wallets.get(walletId);
    if (!wallet) {
      throw createSystemError('WALLET_NOT_FOUND', `Wallet '${walletId}' not found.`, 404);
    }

    // Include any unswept sharded merchant sub-bucket balances in merchant view
    let pendingShardCents = 0;
    const shardCount = this.hotMerchantShards[walletId] || 0;
    for (let i = 0; i < shardCount; i += 1) {
      const bucket = this.db.wallets.get(`${walletId}#${i}`);
      if (bucket) {
        pendingShardCents += bucket.balanceCents;
      }
    }

    const summary = {
      walletId,
      balanceCents: wallet.balanceCents + pendingShardCents,
      settledBalanceCents: wallet.balanceCents,
      pendingShardCents
    };

    if (!cacheBypassed) {
      try {
        this.cache.set(key, summary);
      } catch (_err) {
        cacheBypassed = true;
      }
    }

    return {
      source: cacheBypassed ? 'READ_REPLICA_BYPASS' : 'READ_REPLICA_MISS',
      cacheBypassed,
      summary
    };
  }

  /**
   * Periodic background sweep moving funds from hot-merchant sub-buckets (`wal-merchant#0..N-1`)
   * into the primary merchant settlement row (`wal-merchant`) with zero-cent conservation.
   */
  sweepMerchantBuckets(merchantId) {
    const shardCount = this.hotMerchantShards[merchantId] || 0;
    const mainWallet = this.db.wallets.get(merchantId);
    let sweptCents = 0;

    for (let i = 0; i < shardCount; i += 1) {
      const bucket = this.db.wallets.get(`${merchantId}#${i}`);
      if (bucket && bucket.balanceCents > 0) {
        sweptCents += bucket.balanceCents;
        mainWallet.balanceCents += bucket.balanceCents;
        bucket.balanceCents = 0;
      }
    }

    try {
      this.cache.del(`wallet:v1:summary:${merchantId}`);
    } catch (_err) {
      // Ignore during Redis outage
    }

    return { merchantId, sweptCents, mainBalanceCents: mainWallet.balanceCents };
  }
}

module.exports = {
  WalletSystemArchitecture,
  PrimaryLedgerDB,
  CacheLayer,
  OutboxQueueWorker
};
