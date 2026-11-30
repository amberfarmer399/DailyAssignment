const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createInitialState(defaultCurrency = 'USD') {
  const now = new Date().toISOString();
  return {
    meta: {
      schemaVersion: 1,
      defaultCurrency,
      createdAt: now,
      updatedAt: now
    },
    wallets: {
      'wal-alice': {
        walletId: 'wal-alice',
        ownerName: 'Alice Vance',
        currency: defaultCurrency,
        balanceCents: 50000, // $500.00
        updatedAt: now
      },
      'wal-bob': {
        walletId: 'wal-bob',
        ownerName: 'Bob Rivera',
        currency: defaultCurrency,
        balanceCents: 25000, // $250.00
        updatedAt: now
      },
      'wal-merchant': {
        walletId: 'wal-merchant',
        ownerName: 'Acme Cloud Services',
        currency: defaultCurrency,
        balanceCents: 100000, // $1,000.00
        updatedAt: now
      }
    },
    transfers: [],
    ledgerEntries: [],
    idempotencyRecords: {}
  };
}

function computeRequestFingerprint({ fromWalletId, toWalletId, amountCents, currency }) {
  const canonical = JSON.stringify({
    fromWalletId,
    toWalletId,
    amountCents,
    currency: currency || 'USD'
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

class PersistentLedgerStore {
  constructor(options = {}) {
    this.storagePath =
      options.storagePath ||
      process.env.LEDGER_STORAGE_PATH ||
      path.join(__dirname, '..', '.ledger-data', 'ledger-state.json');
    this.defaultCurrency = options.defaultCurrency || process.env.DEFAULT_CURRENCY || 'USD';
    this.dbConfig = {
      host: options.dbHost || process.env.DB_HOST || 'ledger-db',
      port: Number(options.dbPort || process.env.DB_PORT || 5432),
      database: options.dbName || process.env.DB_NAME || 'digital_wallet_ledger',
      user: options.dbUser || process.env.DB_USER || 'wallet_admin'
    };
    this.dependencyReady = options.dependencyReady !== undefined ? Boolean(options.dependencyReady) : true;
    this.bootedAt = new Date().toISOString();
    this.state = this._loadOrInitialize();
  }

  _loadOrInitialize() {
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(this.storagePath)) {
      const raw = fs.readFileSync(this.storagePath, 'utf8');
      return JSON.parse(raw);
    }
    const initial = createInitialState(this.defaultCurrency);
    this._persist(initial);
    return initial;
  }

  _persist(stateToSave = this.state) {
    stateToSave.meta.updatedAt = new Date().toISOString();
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.storagePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(stateToSave, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.storagePath);
  }

  setDependencyReady(isReady) {
    this.dependencyReady = Boolean(isReady);
  }

  isDependencyReady() {
    return this.dependencyReady;
  }

  getHealthStatus() {
    const wallets = Object.values(this.state.wallets);
    return {
      status: this.dependencyReady ? 'healthy' : 'unhealthy',
      service: 'digital-wallet-simulator',
      bootedAt: this.bootedAt,
      dependencies: {
        ledgerDatabase: {
          ready: this.dependencyReady,
          host: this.dbConfig.host,
          port: this.dbConfig.port,
          database: this.dbConfig.database
        },
        persistentVolume: {
          mounted: fs.existsSync(this.storagePath),
          storagePath: this.storagePath
        }
      },
      metrics: {
        walletCount: wallets.length,
        transferCount: this.state.transfers.length,
        ledgerEntryCount: this.state.ledgerEntries.length,
        idempotencyKeyCount: Object.keys(this.state.idempotencyRecords).length
      }
    };
  }

  listWallets() {
    return Object.values(this.state.wallets);
  }

  getWallet(walletId) {
    return this.state.wallets[walletId] || null;
  }

  listLedgerEntries(walletId) {
    if (walletId) {
      return this.state.ledgerEntries.filter((e) => e.walletId === walletId);
    }
    return [...this.state.ledgerEntries];
  }

  /**
   * Executes an atomic, idempotent wallet-to-wallet payment transfer and records
   * balanced DEBIT and CREDIT entries in the persistent transaction ledger.
   */
  executeIdempotentTransfer({ idempotencyKey, fromWalletId, toWalletId, amountCents, currency, description }) {
    const normalizedCurrency = (currency || this.defaultCurrency).toUpperCase();
    const fingerprint = computeRequestFingerprint({
      fromWalletId,
      toWalletId,
      amountCents,
      currency: normalizedCurrency
    });

    // 1. Check idempotency store first
    const existingRecord = this.state.idempotencyRecords[idempotencyKey];
    if (existingRecord) {
      if (existingRecord.requestFingerprint !== fingerprint) {
        const err = new Error(
          `Idempotency-Key '${idempotencyKey}' was already used with different payment parameters.`
        );
        err.code = 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH';
        err.status = 409;
        throw err;
      }
      return {
        status: 200,
        idempotentReplay: true,
        data: existingRecord.responseData
      };
    }

    // 2. Validate wallets and balance
    const sender = this.state.wallets[fromWalletId];
    if (!sender) {
      const err = new Error(`Sender wallet '${fromWalletId}' not found.`);
      err.code = 'WALLET_NOT_FOUND';
      err.status = 404;
      throw err;
    }

    const receiver = this.state.wallets[toWalletId];
    if (!receiver) {
      const err = new Error(`Recipient wallet '${toWalletId}' not found.`);
      err.code = 'WALLET_NOT_FOUND';
      err.status = 404;
      throw err;
    }

    if (sender.balanceCents < amountCents) {
      const err = new Error(
        `Insufficient funds in wallet '${fromWalletId}'. Available: ${sender.balanceCents} cents, required: ${amountCents} cents.`
      );
      err.code = 'INSUFFICIENT_FUNDS';
      err.status = 422;
      throw err;
    }

    // 3. Apply atomic balance updates & append double-entry DEBIT + CREDIT ledger records
    const now = new Date().toISOString();
    const transferNumber = this.state.transfers.length + 1;
    const transferId = `tx-${transferNumber}-${crypto.randomBytes(3).toString('hex')}`;

    sender.balanceCents -= amountCents;
    sender.updatedAt = now;

    receiver.balanceCents += amountCents;
    receiver.updatedAt = now;

    const debitEntry = {
      entryId: `led-${this.state.ledgerEntries.length + 1}`,
      transferId,
      walletId: fromWalletId,
      direction: 'DEBIT',
      amountCents,
      balanceAfterCents: sender.balanceCents,
      createdAt: now
    };

    const creditEntry = {
      entryId: `led-${this.state.ledgerEntries.length + 2}`,
      transferId,
      walletId: toWalletId,
      direction: 'CREDIT',
      amountCents,
      balanceAfterCents: receiver.balanceCents,
      createdAt: now
    };

    const transferRecord = {
      transferId,
      idempotencyKey,
      fromWalletId,
      toWalletId,
      amountCents,
      currency: normalizedCurrency,
      description: description || 'Peer-to-peer wallet transfer',
      status: 'COMPLETED',
      createdAt: now
    };

    this.state.transfers.push(transferRecord);
    this.state.ledgerEntries.push(debitEntry, creditEntry);

    const responseData = {
      transfer: transferRecord,
      ledgerEntries: [debitEntry, creditEntry],
      balances: {
        [fromWalletId]: sender.balanceCents,
        [toWalletId]: receiver.balanceCents
      }
    };

    this.state.idempotencyRecords[idempotencyKey] = {
      idempotencyKey,
      requestFingerprint: fingerprint,
      transferId,
      responseData,
      createdAt: now
    };

    // 4. Flush durably to mounted volume
    this._persist();

    return {
      status: 201,
      idempotentReplay: false,
      data: responseData
    };
  }
}

module.exports = {
  PersistentLedgerStore,
  computeRequestFingerprint
};
