'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { InMemoryRedisClient, walletSummaryCacheKey } = require('../src/redisCache');
const { CachedWalletService } = require('../src/walletService');
const { createCachedWalletApp } = require('../src/app');

function invokeExpress(app, { method, url, headers = {}, body = undefined }) {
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

describe('Digital Wallet Simulator — Redis Cache Design & Verification', () => {
  it('caches GET /api/wallets/:walletId/summary under wallet:v1:summary:<id> with 60s TTL (MISS -> HIT -> TTL Expiry)', async () => {
    let fakeClock = 1_700_000_000_000;
    const redis = new InMemoryRedisClient({ now: () => fakeClock });
    const service = new CachedWalletService({ redis, summaryTtlSeconds: 60 });
    const { app } = createCachedWalletApp({ service });

    // 1. Cold cache -> MISS, hits DB once, sets 60s TTL
    const first = await invokeExpress(app, { method: 'GET', url: '/api/wallets/wal-alice/summary' });
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-cache'], 'MISS');
    assert.equal(first.headers['x-cache-key'], 'wallet:v1:summary:wal-alice');
    assert.equal(service.getMetrics().dbSummaryQueries, 1);
    assert.equal(await redis.ttl('wallet:v1:summary:wal-alice'), 60);

    // 2. Subsequent read within TTL -> HIT, 0 additional DB queries
    fakeClock += 30_000; // +30s
    const second = await invokeExpress(app, { method: 'GET', url: '/api/wallets/wal-alice/summary' });
    assert.equal(second.headers['x-cache'], 'HIT');
    assert.equal(service.getMetrics().dbSummaryQueries, 1);

    // 3. Advance past 60s TTL -> expires and triggers MISS -> DB reload
    fakeClock += 31_000; // +61s total
    const afterExpiry = await invokeExpress(app, {
      method: 'GET',
      url: '/api/wallets/wal-alice/summary'
    });
    assert.equal(afterExpiry.headers['x-cache'], 'MISS');
    assert.equal(service.getMetrics().dbSummaryQueries, 2);
  });

  it('actively invalidates both sender and recipient cache keys on transfer, and skips invalidation on idempotent replay', async () => {
    const redis = new InMemoryRedisClient();
    const service = new CachedWalletService({ redis, summaryTtlSeconds: 60 });
    const { app } = createCachedWalletApp({ service });

    // Warm cache for both Alice and Merchant
    await invokeExpress(app, { method: 'GET', url: '/api/wallets/wal-alice/summary' });
    await invokeExpress(app, { method: 'GET', url: '/api/wallets/wal-merchant/summary' });
    assert.ok(await redis.get(walletSummaryCacheKey('wal-alice')));
    assert.ok(await redis.get(walletSummaryCacheKey('wal-merchant')));

    // Commit transfer ($120.00) -> invalidates BOTH keys
    const txRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-pay-001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 12000,
        description: 'Annual API Plan'
      }
    });
    assert.equal(txRes.status, 201);
    assert.deepEqual(txRes.body.invalidatedKeys, [
      'wallet:v1:summary:wal-alice',
      'wallet:v1:summary:wal-merchant'
    ]);
    assert.equal(await redis.get(walletSummaryCacheKey('wal-alice')), null);
    assert.equal(await redis.get(walletSummaryCacheKey('wal-merchant')), null);

    // Next read fetches fresh updated balance ($880.00 = 88000 cents) and re-warms cache
    const aliceFresh = await invokeExpress(app, {
      method: 'GET',
      url: '/api/wallets/wal-alice/summary'
    });
    assert.equal(aliceFresh.headers['x-cache'], 'MISS');
    assert.equal(aliceFresh.body.data.wallet.balanceCents, 88000);
    assert.equal(aliceFresh.body.data.recentLedgerEntries[0].direction, 'DEBIT');

    // Idempotent replay with same Idempotency-Key -> 200 OK, does NOT invalidate warm cache
    const replayRes = await invokeExpress(app, {
      method: 'POST',
      url: '/api/payments/transfer',
      headers: { 'Idempotency-Key': 'idem-pay-001' },
      body: {
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 12000,
        description: 'Annual API Plan'
      }
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.idempotentReplay, true);
    assert.deepEqual(replayRes.body.invalidatedKeys, []);
    assert.ok(await redis.get(walletSummaryCacheKey('wal-alice')), 'Cache must remain warm after replay');
  });

  it('coalesces concurrent cache misses (single-flight stampede guard) into a single DB query', async () => {
    const service = new CachedWalletService({ dbReadDelayMs: 25 });
    const responses = await Promise.all([
      service.getWalletSummary('wal-alice'),
      service.getWalletSummary('wal-alice'),
      service.getWalletSummary('wal-alice'),
      service.getWalletSummary('wal-alice'),
      service.getWalletSummary('wal-alice')
    ]);

    assert.equal(responses.length, 5);
    assert.equal(
      service.getMetrics().dbSummaryQueries,
      1,
      '5 concurrent cold-cache requests must coalesce into 1 primary DB query'
    );
  });

  it('degrades gracefully (X-Cache: BYPASS) to primary ledger DB when Redis is unreachable', async () => {
    const redis = new InMemoryRedisClient();
    redis.setUnavailable(true);
    const service = new CachedWalletService({ redis });
    const { app } = createCachedWalletApp({ service });

    const res = await invokeExpress(app, { method: 'GET', url: '/api/wallets/wal-bob/summary' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-cache'], 'BYPASS');
    assert.equal(res.body.data.wallet.balanceCents, 45000);
    assert.equal(service.getMetrics().cacheBypasses, 1);
  });
});
