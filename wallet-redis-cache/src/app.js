'use strict';

const express = require('express');
const { CachedWalletService } = require('./walletService');

function createCachedWalletApp(options = {}) {
  const service = options.service || new CachedWalletService(options);
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    return res.status(200).json({
      success: true,
      service: 'digital-wallet-redis-cache-api',
      cacheEnabled: service.cacheEnabled,
      summaryTtlSeconds: service.summaryTtlSeconds
    });
  });

  // Read-heavy cached endpoint: Wallet balance + 10 most recent ledger entries
  app.get('/api/wallets/:walletId/summary', async (req, res, next) => {
    try {
      const result = await service.getWalletSummary(req.params.walletId);
      res.setHeader('X-Cache', result.cacheStatus);
      res.setHeader('X-Cache-Key', result.cacheKey);
      return res.status(200).json({
        success: true,
        cache: {
          status: result.cacheStatus,
          key: result.cacheKey,
          ttlSeconds: result.ttlSeconds
        },
        data: result.summary
      });
    } catch (err) {
      return next(err);
    }
  });

  // Idempotent write endpoint that invalidates both sender and recipient cache keys
  app.post('/api/payments/transfer', async (req, res, next) => {
    try {
      const idempotencyKey =
        req.headers && (req.headers['idempotency-key'] || req.headers['Idempotency-Key']);
      const result = await service.executeIdempotentTransfer({
        idempotencyKey,
        ...(req.body || {})
      });
      return res.status(result.status).json({
        success: true,
        idempotentReplay: result.idempotentReplay,
        invalidatedKeys: result.invalidatedKeys,
        data: result.data
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/metrics/cache', (_req, res) => {
    return res.status(200).json({
      success: true,
      data: service.getMetrics()
    });
  });

  app.use((err, _req, res, _next) => {
    return res.status(err.status || 500).json({
      success: false,
      error: {
        code: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  });

  return { app, service };
}

module.exports = { createCachedWalletApp };
