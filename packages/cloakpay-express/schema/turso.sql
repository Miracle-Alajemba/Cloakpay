-- CloakPay Durable Session & Replay Protection Schema for Turso / libSQL
-- Apply this schema before running CloakPay in Mainnet or multi-instance production.
-- TursoSessionStore.init() executes idempotent migrations and verifies required columns/PKs.

CREATE TABLE IF NOT EXISTS cloakpay_schema_migrations (
  version INTEGER PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cloakpay_sessions (
  session_id TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  memo TEXT NOT NULL,
  amount_zatoshis INTEGER NOT NULL,
  amount_zec TEXT NOT NULL,
  merchant_address TEXT NOT NULL,
  route TEXT,
  method TEXT,
  request_hash TEXT,
  preset_id TEXT,
  locked_content TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  execution_state TEXT NOT NULL DEFAULT 'unpaid',
  execution_lease_expires_at INTEGER,
  execution_lease_token TEXT,
  replayable INTEGER NOT NULL DEFAULT 1,
  cache_exceeded INTEGER NOT NULL DEFAULT 0,
  consumed_txid TEXT,
  consumed_at INTEGER,
  payment_details_json TEXT,
  cached_status INTEGER,
  cached_content_type TEXT,
  cached_body TEXT,
  cached_expires_at INTEGER,
  last_error_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_expires_at
  ON cloakpay_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_cached_expires_at
  ON cloakpay_sessions (cached_expires_at);

CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_lease
  ON cloakpay_sessions (execution_state, execution_lease_expires_at);

-- Enforces global transaction-ID uniqueness across concurrent redemptions and restarts.
-- Rows here are retained permanently (never purged with cached response bodies) to prevent txid replay.
CREATE TABLE IF NOT EXISTS cloakpay_consumed_txids (
  txid TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  consumed_at INTEGER NOT NULL,
  amount_zatoshis INTEGER NOT NULL
);
