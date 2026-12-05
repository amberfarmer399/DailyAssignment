'use strict';

const { performance } = require('node:perf_hooks');
const { CachedWalletService } = require('../src/walletService');

const TOTAL_READS = 200;
const SIMULATED_DB_LATENCY_MS = 15; // Realistic indexed Postgres join (wallet + last 10 ledger rows)
const HOT_WALLETS = ['wal-alice', 'wal-bob', 'wal-merchant'];

async function runScenario(label, cacheEnabled) {
  const service = new CachedWalletService({
    cacheEnabled,
    dbReadDelayMs: SIMULATED_DB_LATENCY_MS,
    summaryTtlSeconds: 60
  });

  const latenciesMs = [];
  const startAll = performance.now();

  for (let i = 0; i < TOTAL_READS; i += 1) {
    // Interleave two real transfers mid-benchmark to measure invalidation + warm-up overhead
    if (i === 70) {
      await service.executeIdempotentTransfer({
        idempotencyKey: 'bench-tx-001',
        fromWalletId: 'wal-alice',
        toWalletId: 'wal-merchant',
        amountCents: 2500,
        description: 'Cloud Hosting'
      });
    } else if (i === 140) {
      await service.executeIdempotentTransfer({
        idempotencyKey: 'bench-tx-002',
        fromWalletId: 'wal-bob',
        toWalletId: 'wal-alice',
        amountCents: 1500,
        description: 'Dinner Split'
      });
    }

    const walletId = HOT_WALLETS[i % HOT_WALLETS.length];
    const t0 = performance.now();
    await service.getWalletSummary(walletId);
    latenciesMs.push(performance.now() - t0);
  }

  const totalMs = performance.now() - startAll;
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const meanMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;
  const p50Ms = sorted[Math.floor(sorted.length * 0.5)];
  const p95Ms = sorted[Math.floor(sorted.length * 0.95)];
  const metrics = service.getMetrics();

  return {
    label,
    totalReads: metrics.summaryRequests,
    dbQueries: metrics.dbSummaryQueries,
    cacheHits: metrics.cacheHits,
    cacheMisses: metrics.cacheMisses,
    hitRatePct: metrics.hitRatePct,
    invalidations: metrics.cacheInvalidations,
    totalMs: Number(totalMs.toFixed(1)),
    meanMs: Number(meanMs.toFixed(2)),
    p50Ms: Number(p50Ms.toFixed(2)),
    p95Ms: Number(p95Ms.toFixed(2))
  };
}

async function main() {
  console.log(
    `=== Digital Wallet Summary Cache Benchmark (${TOTAL_READS} reads, 2 transfers, ${SIMULATED_DB_LATENCY_MS}ms DB read) ===\n`
  );

  const before = await runScenario('BEFORE (No Cache)', false);
  const after = await runScenario('AFTER  (Redis Cache-Aside + DEL Invalidation)', true);

  console.log(JSON.stringify({ before, after }, null, 2));

  const dbReductionPct = Number(
    (((before.dbQueries - after.dbQueries) / before.dbQueries) * 100).toFixed(1)
  );
  const speedupFactor = Number((before.totalMs / Math.max(after.totalMs, 0.1)).toFixed(1));

  console.log('\n--- Summary Impact ---');
  console.log(`Primary DB Queries: ${before.dbQueries} -> ${after.dbQueries} (${dbReductionPct}% reduction)`);
  console.log(`Cache Hit Rate:     ${after.hitRatePct}% (${after.cacheHits} hits / ${after.cacheMisses} misses)`);
  console.log(`Total Elapsed Time: ${before.totalMs}ms -> ${after.totalMs}ms (${speedupFactor}x faster)`);
  console.log(`p50 Read Latency:   ${before.p50Ms}ms -> ${after.p50Ms}ms`);
  console.log(`p95 Read Latency:   ${before.p95Ms}ms -> ${after.p95Ms}ms`);
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
