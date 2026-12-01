-- Digital Wallet Simulator: PostgreSQL Ledger & Idempotency Schema
-- Mounted via /docker-entrypoint-initdb.d/01-init.sql in ledger-db container

CREATE TABLE IF NOT EXISTS wallets (
    wallet_id VARCHAR(64) PRIMARY KEY,
    owner_name VARCHAR(120) NOT NULL,
    currency CHAR(3) NOT NULL DEFAULT 'USD',
    balance_cents BIGINT NOT NULL CHECK (balance_cents >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transfers (
    transfer_id VARCHAR(64) PRIMARY KEY,
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    from_wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    to_wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency CHAR(3) NOT NULL DEFAULT 'USD',
    description TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_entries (
    entry_id VARCHAR(64) PRIMARY KEY,
    transfer_id VARCHAR(64) NOT NULL REFERENCES transfers(transfer_id),
    wallet_id VARCHAR(64) NOT NULL REFERENCES wallets(wallet_id),
    direction VARCHAR(10) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    balance_after_cents BIGINT NOT NULL CHECK (balance_after_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_records (
    idempotency_key VARCHAR(128) PRIMARY KEY,
    request_fingerprint VARCHAR(64) NOT NULL,
    transfer_id VARCHAR(64) NOT NULL REFERENCES transfers(transfer_id),
    response_status INT NOT NULL,
    response_payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_wallet_created
    ON ledger_entries (wallet_id, created_at DESC);

INSERT INTO wallets (wallet_id, owner_name, currency, balance_cents)
VALUES
    ('wal-alice', 'Alice Vance', 'USD', 50000),
    ('wal-bob', 'Bob Rivera', 'USD', 25000),
    ('wal-merchant', 'Acme Cloud Services', 'USD', 100000)
ON CONFLICT (wallet_id) DO NOTHING;
