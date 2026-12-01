const express = require('express');
const { PersistentLedgerStore } = require('./ledgerStore');

function createWalletApp(options = {}) {
  const store = options.store || new PersistentLedgerStore(options);
  const app = express();
  app.use(express.json());

  // Health & Dependency Readiness Probe (used by Docker Compose healthcheck)
  app.get('/health', (_req, res) => {
    const health = store.getHealthStatus();
    const statusCode = store.isDependencyReady() ? 200 : 503;
    return res.status(statusCode).json({
      success: store.isDependencyReady(),
      data: health
    });
  });

  // Guard middleware ensuring database/storage dependency is ready before serving traffic
  function requireDependencyReady(_req, res, next) {
    if (!store.isDependencyReady()) {
      return res.status(503).json({
        success: false,
        error: {
          code: 'DEPENDENCY_NOT_READY',
          message: 'Ledger database dependency is not ready yet. Please retry after health check passes.'
        }
      });
    }
    return next();
  }

  app.get('/wallets', requireDependencyReady, (_req, res) => {
    const wallets = store.listWallets();
    return res.status(200).json({
      success: true,
      data: {
        count: wallets.length,
        wallets
      }
    });
  });

  app.get('/wallets/:walletId', requireDependencyReady, (req, res) => {
    const wallet = store.getWallet(req.params.walletId);
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'WALLET_NOT_FOUND',
          message: `Wallet '${req.params.walletId}' does not exist.`
        }
      });
    }
    const entries = store.listLedgerEntries(wallet.walletId);
    return res.status(200).json({
      success: true,
      data: {
        wallet,
        ledgerEntries: entries
      }
    });
  });

  app.get('/ledger', requireDependencyReady, (req, res) => {
    const walletId = req.query && req.query.walletId;
    const entries = store.listLedgerEntries(walletId);
    return res.status(200).json({
      success: true,
      data: {
        count: entries.length,
        entries
      }
    });
  });

  app.post('/payments/transfer', requireDependencyReady, (req, res) => {
    const idempotencyKey =
      req.headers && (req.headers['idempotency-key'] || req.headers['Idempotency-Key']);

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 4) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: "Header 'Idempotency-Key' (min 4 characters) is required for payment transfers."
        }
      });
    }

    const { fromWalletId, toWalletId, amountCents, currency, description } = req.body || {};

    if (!fromWalletId || !toWalletId || fromWalletId === toWalletId) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_WALLET_PAIR',
          message: 'Distinct fromWalletId and toWalletId are required.'
        }
      });
    }

    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_AMOUNT',
          message: "'amountCents' must be a positive integer."
        }
      });
    }

    try {
      const result = store.executeIdempotentTransfer({
        idempotencyKey: idempotencyKey.trim(),
        fromWalletId,
        toWalletId,
        amountCents,
        currency,
        description
      });

      return res.status(result.status).json({
        success: true,
        idempotentReplay: result.idempotentReplay,
        message: result.idempotentReplay
          ? 'Idempotent replay: returning cached transfer receipt without double-charging.'
          : 'Transfer executed and committed to transaction ledger.',
        data: result.data
      });
    } catch (err) {
      return res.status(err.status || 500).json({
        success: false,
        error: {
          code: err.code || 'INTERNAL_LEDGER_ERROR',
          message: err.message
        }
      });
    }
  });

  return { app, store };
}

module.exports = { createWalletApp };
