'use strict';

const crypto = require('node:crypto');
const {
  InMemoryRedisClient,
  DEFAULT_SUMMARY_TTL_SECONDS,
  walletSummaryCacheKey
} = require('./redisCache');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSeedLedger() {
  const now = new Date().toISOString();
  return {
    wallets: {
      'wal-alice': {
        walletId: 'wal-alice',
        ownerName: 'Alice Vance',
        currency: 'USD',
        balanceCents: 100000, // $1,000.00
        updatedAt: now
      },
      'wal-bob': {
        walletId: 'wal-bob',
        ownerName: 'Bob Rivera',
        currency: 'USD',
        balanceCents: 45000, // $450.00
        updatedAt: now
      },
      'wal-merchant': {
        walletId: 'wal-merchant',
        ownerName: 'CloudPay Merchant',
        currency: 'USD',
        balanceCents: 250000, // $2,500.00
        updatedAt: now
      }
    },
    transfers: [],
    ledgerEntries: [],
    idempotencyRecords: {}
  };
}

function fingerprintPayment({ fromWalletId, toWalletId, amountCents, currency }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ fromWalletId, toWalletId, amountCents, currency: currency || 'USD' }))
    .digest('hex');
}

class CachedWalletService {
  constructor(options = {}) {
    this.cacheEnabled = options.cacheEnabled !== undefined ? Boolean(options.cacheEnabled) : true;
    this.redis = options.redis || new InMemoryRedisClient();
    this.summaryTtlSeconds = options.summaryTtlSeconds || DEFAULT_SUMMARY_TTL_SECONDS;
    this.dbReadDelayMs = options.dbReadDelayMs || 0;
    this.recentEntriesLimit = options.recentEntriesLimit || 10;
    this.ledger = createSeedLedger();

    // Single-flight map to prevent cache-miss stampedes for hot wallets
    this.inflightReads = new Map();

    // Observability counters for before/after verification
    this.metrics = {
      summaryRequests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheBypasses: 0,
      dbSummaryQueries: 0,
      cacheInvalidations: 0,
      transfersCommitted: 0,
      idempotentReplays: 0
    };
  }

  async _queryPrimaryLedgerSummary(walletId) {
    this.metrics.dbSummaryQueries += 1;
    if (this.dbReadDelayMs > 0) {
      await sleep(this.dbReadDelayMs);
    }

    const wallet = this.ledger.wallets[walletId];
    if (!wallet) {
      const err = new Error(`Wallet '${walletId}' was not found.`);
      err.code = 'WALLET_NOT_FOUND';
      err.status = 404;
      throw err;
    }

    const recentLedgerEntries = this.ledger.ledgerEntries
      .filter((entry) => entry.walletId === walletId)
      .slice(-this.recentEntriesLimit)
      .reverse();

    return {
      wallet: { ...wallet },
      recentLedgerCount: recentLedgerEntries.length,
      recentLedgerEntries
    };
  }

  /**
   * Read-heavy endpoint backing method: GET /api/wallets/:walletId/summary
   * Implements Cache-Aside + Single-Flight Stampede Guard + Graceful Redis Fallback.
   */
  async getWalletSummary(walletId) {
    this.metrics.summaryRequests += 1;
    const cacheKey = walletSummaryCacheKey(walletId);

    if (!this.cacheEnabled) {
      const summary = await this._queryPrimaryLedgerSummary(walletId);
      return {
        cacheKey,
        cacheStatus: 'DISABLED',
        ttlSeconds: 0,
        summary
      };
    }

    // 1. Attempt Redis cache lookup
    let redisAvailable = true;
    try {
      const cachedJson = await this.redis.get(cacheKey);
      if (cachedJson !== null) {
        this.metrics.cacheHits += 1;
        return {
          cacheKey,
          cacheStatus: 'HIT',
          ttlSeconds: this.summaryTtlSeconds,
          summary: JSON.parse(cachedJson)
        };
      }
      this.metrics.cacheMisses += 1;
    } catch (_redisErr) {
      redisAvailable = false;
      this.metrics.cacheBypasses += 1;
    }

    // 2. Cache miss (or Redis unavailable): coalesce concurrent misses via single-flight map
    let pendingPromise = this.inflightReads.get(walletId);
    if (!pendingPromise) {
      pendingPromise = this._queryPrimaryLedgerSummary(walletId).finally(() => {
        this.inflightReads.delete(walletId);
      });
      this.inflightReads.set(walletId, pendingPromise);
    }

    const summary = await pendingPromise;

    // 3. Populate Redis asynchronously/safely on cache miss with bounded TTL
    if (redisAvailable) {
      try {
        await this.redis.set(cacheKey, JSON.stringify(summary), this.summaryTtlSeconds);
      } catch (_writeErr) {
        // Never fail the balance read if Redis write-back fails
      }
    }

    return {
      cacheKey,
      cacheStatus: redisAvailable ? 'MISS' : 'BYPASS',
      ttlSeconds: redisAvailable ? this.summaryTtlSeconds : 0,
      summary
    };
  }

  /**
   * Idempotent payment transfer: updates double-entry ledger and actively invalidates
   * BOTH sender and recipient wallet summary keys in Redis.
   */
  async executeIdempotentTransfer({
    idempotencyKey,
    fromWalletId,
    toWalletId,
    amountCents,
    currency = 'USD',
    description = 'Wallet transfer'
  }) {
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 4) {
      const err = new Error("Header 'Idempotency-Key' (min 4 chars) is required.");
      err.code = 'IDEMPOTENCY_KEY_REQUIRED';
      err.status = 400;
      throw err;
    }
    if (!fromWalletId || !toWalletId || fromWalletId === toWalletId) {
      const err = new Error('Distinct fromWalletId and toWalletId are required.');
      err.code = 'INVALID_WALLET_PAIR';
      err.status = 400;
      throw err;
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      const err = new Error("'amountCents' must be a positive integer.");
      err.code = 'INVALID_AMOUNT';
      err.status = 400;
      throw err;
    }

    const normalizedKey = idempotencyKey.trim();
    const fingerprint = fingerprintPayment({ fromWalletId, toWalletId, amountCents, currency });
    const existing = this.ledger.idempotencyRecords[normalizedKey];

    // 1. Idempotent replay check -> returns cached receipt without invalidating Redis
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        const err = new Error(
          `Idempotency-Key '${normalizedKey}' was already used with a different payment payload.`
        );
        err.code = 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH';
        err.status = 409;
        throw err;
      }
      this.metrics.idempotentReplays += 1;
      return {
        status: 200,
        idempotentReplay: true,
        invalidatedKeys: [],
        data: existing.responseData
      };
    }

    // 2. Validate balances & commit double-entry DEBIT + CREDIT ledger entries
    const sender = this.ledger.wallets[fromWalletId];
    const receiver = this.ledger.wallets[toWalletId];
    if (!sender || !receiver) {
      const err = new Error('Sender or recipient wallet was not found.');
      err.code = 'WALLET_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    if (sender.balanceCents < amountCents) {
      const err = new Error(`Insufficient funds in '${fromWalletId}'.`);
      err.code = 'INSUFFICIENT_FUNDS';
      err.status = 422;
      throw err;
    }

    const now = new Date().toISOString();
    const transferId = `tx-${this.ledger.transfers.length + 1}`;
    sender.balanceCents -= amountCents;
    sender.updatedAt = now;
    receiver.balanceCents += amountCents;
    receiver.updatedAt = now;

    const debitEntry = {
      entryId: `led-${this.ledger.ledgerEntries.length + 1}`,
      transferId,
      walletId: fromWalletId,
      direction: 'DEBIT',
      amountCents,
      balanceAfterCents: sender.balanceCents,
      createdAt: now
    };
    const creditEntry = {
      entryId: `led-${this.ledger.ledgerEntries.length + 2}`,
      transferId,
      walletId: toWalletId,
      direction: 'CREDIT',
      amountCents,
      balanceAfterCents: receiver.balanceCents,
      createdAt: now
    };

    const transfer = {
      transferId,
      idempotencyKey: normalizedKey,
      fromWalletId,
      toWalletId,
      amountCents,
      currency,
      description,
      status: 'COMPLETED',
      createdAt: now
    };

    this.ledger.transfers.push(transfer);
    this.ledger.ledgerEntries.push(debitEntry, creditEntry);
    this.metrics.transfersCommitted += 1;

    const responseData = {
      transfer,
      ledgerEntries: [debitEntry, creditEntry],
      balances: {
        [fromWalletId]: sender.balanceCents,
        [toWalletId]: receiver.balanceCents
      }
    };

    this.ledger.idempotencyRecords[normalizedKey] = {
      fingerprint,
      responseData
    };

    // 3. Active Cache Invalidation: DEL both sender and receiver summary keys after commit
    const keysToInvalidate = [
      walletSummaryCacheKey(fromWalletId),
      walletSummaryCacheKey(toWalletId)
    ];

    if (this.cacheEnabled) {
      try {
        await this.redis.del(...keysToInvalidate);
        this.metrics.cacheInvalidations += keysToInvalidate.length;
      } catch (_delErr) {
        // Bounded TTL (60s) serves as safety net if Redis DEL temporarily fails
      }
    }

    return {
      status: 201,
      idempotentReplay: false,
      invalidatedKeys: keysToInvalidate,
      data: responseData
    };
  }

  getMetrics() {
    const totalCacheLookups = this.metrics.cacheHits + this.metrics.cacheMisses;
    const hitRatePct =
      totalCacheLookups > 0
        ? Number(((this.metrics.cacheHits / totalCacheLookups) * 100).toFixed(2))
        : 0;
    return {
      ...this.metrics,
      hitRatePct
    };
  }
}

module.exports = { CachedWalletService };
