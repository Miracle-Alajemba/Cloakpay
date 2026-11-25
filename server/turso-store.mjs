import crypto from 'node:crypto';
import { createClient } from '@libsql/client';
import { resolveNetwork, sanitizeErrorMessage } from './scanner.mjs';

export const DEFAULT_CACHE_RETENTION_MS = 15 * 60 * 1000; // 15 minutes max retention for cached API response bodies
export const DEFAULT_EXECUTION_LEASE_MS = 60 * 1000; // 60 seconds default execution lease TTL
export const DEFAULT_PURGE_INTERVAL_MS = 60 * 1000; // Throttle automatic expired-cache purge to once per 60s

const REQUIRED_SESSIONS_COLUMNS = [
  'session_id',
  'network',
  'memo',
  'amount_zatoshis',
  'amount_zec',
  'merchant_address',
  'route',
  'method',
  'request_hash',
  'preset_id',
  'locked_content',
  'created_at',
  'expires_at',
  'payment_status',
  'execution_state',
  'execution_lease_expires_at',
  'execution_lease_token',
  'replayable',
  'cache_exceeded',
  'consumed_txid',
  'consumed_at',
  'payment_details_json',
  'cached_status',
  'cached_content_type',
  'cached_body',
  'cached_expires_at',
  'last_error_json',
];

const REQUIRED_CONSUMED_TXIDS_COLUMNS = [
  'txid',
  'session_id',
  'consumed_at',
  'amount_zatoshis',
];

const MIGRATIONS = [
  {
    version: 1,
    description: 'Initial sessions and consumed txids tables',
    up: async (client) => {
      await client.execute(`CREATE TABLE IF NOT EXISTS cloakpay_sessions (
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
      )`);
      const sessInfo = await client.execute('PRAGMA table_info(cloakpay_sessions)');
      const sessCols = new Set((sessInfo.rows || []).map((r) => r.name));
      if (sessCols.has('expires_at')) {
        await client.execute('CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_expires_at ON cloakpay_sessions (expires_at)');
      }
      if (sessCols.has('cached_expires_at')) {
        await client.execute('CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_cached_expires_at ON cloakpay_sessions (cached_expires_at)');
      }
      await client.execute(`CREATE TABLE IF NOT EXISTS cloakpay_consumed_txids (
        txid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        consumed_at INTEGER NOT NULL,
        amount_zatoshis INTEGER NOT NULL
      )`);
    },
  },
  {
    version: 2,
    description: 'Add recoverable execution lease columns and index',
    up: async (client) => {
      const info = await client.execute('PRAGMA table_info(cloakpay_sessions)');
      const cols = new Set((info.rows || []).map((r) => r.name));
      if (!cols.has('execution_lease_expires_at')) {
        await client.execute('ALTER TABLE cloakpay_sessions ADD COLUMN execution_lease_expires_at INTEGER');
      }
      if (!cols.has('execution_lease_token')) {
        await client.execute('ALTER TABLE cloakpay_sessions ADD COLUMN execution_lease_token TEXT');
      }
      if (cols.has('execution_state')) {
        await client.execute(
          'CREATE INDEX IF NOT EXISTS idx_cloakpay_sessions_lease ON cloakpay_sessions (execution_state, execution_lease_expires_at)'
        );
      }
    },
  },
];

function zatoshisToZECInternal(zatoshis) {
  const zecBig = BigInt(zatoshis);
  const integerPart = zecBig / 100000000n;
  const fracPart = zecBig % 100000000n;
  if (fracPart === 0n) return `${integerPart}.0`;
  const fracStr = fracPart.toString().padStart(8, '0').replace(/0+$/, '');
  return `${integerPart}.${fracStr}`;
}

function isUniqueConstraintError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return (
    code.includes('CONSTRAINT') ||
    msg.includes('unique constraint') ||
    msg.includes('primary key') ||
    msg.includes('sqlite_constraint')
  );
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function rowToSession(row, now = Date.now()) {
  if (!row) return null;

  const cachedExpiresAt = row.cached_expires_at !== null && row.cached_expires_at !== undefined
    ? Number(row.cached_expires_at)
    : null;
  const hasCachedBody = row.cached_status !== null && row.cached_status !== undefined && row.cached_body !== null && row.cached_body !== undefined;
  const cacheExpired = hasCachedBody && cachedExpiresAt !== null && now > cachedExpiresAt;

  const cachedResult = (hasCachedBody && !cacheExpired)
    ? {
        status: Number(row.cached_status),
        contentType: row.cached_content_type || undefined,
        body: String(row.cached_body),
        cachedExpiresAt,
      }
    : null;

  return {
    id: row.session_id,
    sessionId: row.session_id,
    network: row.network,
    memo: row.memo,
    amountZatoshis: Number(row.amount_zatoshis),
    amountZEC: row.amount_zec,
    merchantAddress: row.merchant_address,
    route: row.route ?? undefined,
    method: row.method ?? undefined,
    requestHash: row.request_hash ?? undefined,
    presetId: row.preset_id ?? undefined,
    lockedContent: row.locked_content ?? undefined,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    paymentStatus: row.payment_status,
    executionState: row.execution_state,
    executionLeaseExpiresAt:
      row.execution_lease_expires_at !== null && row.execution_lease_expires_at !== undefined
        ? Number(row.execution_lease_expires_at)
        : null,
    executionLeaseToken: row.execution_lease_token ?? null,
    replayable: Boolean(Number(row.replayable)),
    cacheExceeded: Boolean(Number(row.cache_exceeded)),
    cacheExpired,
    consumed: row.payment_status === 'confirmed' && row.execution_state === 'completed',
    consumedTxid: row.consumed_txid ?? null,
    consumedAt: row.consumed_at !== null && row.consumed_at !== undefined ? Number(row.consumed_at) : null,
    paymentDetails: parseJsonSafe(row.payment_details_json),
    cachedResult,
    lastError: parseJsonSafe(row.last_error_json),
  };
}

/**
 * Durable Turso / libSQL session & replay-protection store.
 * Reads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN at runtime only unless an explicit
 * client is injected for unit/mock testing. Never logs credentials.
 */
export class TursoSessionStore {
  constructor(options = {}) {
    this.isDurable = true;

    const rawRetention = options.cacheRetentionMs !== undefined
      ? options.cacheRetentionMs
      : DEFAULT_CACHE_RETENTION_MS;
    if (!Number.isInteger(rawRetention) || rawRetention < 0) {
      throw new TypeError(`cacheRetentionMs must be a non-negative integer, got: ${rawRetention}`);
    }
    this.cacheRetentionMs = rawRetention;

    const rawLeaseMs = options.executionLeaseMs !== undefined
      ? options.executionLeaseMs
      : DEFAULT_EXECUTION_LEASE_MS;
    if (!Number.isInteger(rawLeaseMs) || rawLeaseMs <= 0) {
      throw new TypeError(`executionLeaseMs must be a positive integer, got: ${rawLeaseMs}`);
    }
    this.executionLeaseMs = rawLeaseMs;

    const rawPurgeIntervalMs = options.purgeIntervalMs !== undefined
      ? options.purgeIntervalMs
      : DEFAULT_PURGE_INTERVAL_MS;
    if (!Number.isInteger(rawPurgeIntervalMs) || rawPurgeIntervalMs < 0) {
      throw new TypeError(`purgeIntervalMs must be a non-negative integer, got: ${rawPurgeIntervalMs}`);
    }
    this.purgeIntervalMs = rawPurgeIntervalMs;

    if (options.client) {
      this.client = options.client;
    } else {
      const url = (options.url ?? process.env.TURSO_DATABASE_URL ?? '').trim();
      const authToken = (options.authToken ?? process.env.TURSO_AUTH_TOKEN ?? '').trim();

      if (!url) {
        throw new Error(
          'TURSO_DATABASE_URL is required for TursoSessionStore. Configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in your environment.'
        );
      }
      if (/^(libsql|https|wss):/i.test(url) && !authToken) {
        throw new Error(
          'TURSO_AUTH_TOKEN is required when connecting to a remote Turso database.'
        );
      }

      this.client = createClient({
        url,
        ...(authToken ? { authToken } : {}),
      });
    }

    this._initPromise = null;
    this._initialized = false;
    this._lastPurgeAt = 0;
  }

  /**
   * Verifies that required tables, columns, and primary keys actually exist in the database.
   * Fails closed on incompatible pre-existing schemas.
   */
  async verifySchema() {
    const sessInfo = await this.client.execute('PRAGMA table_info(cloakpay_sessions)');
    const sessCols = new Map((sessInfo.rows || []).map((r) => [r.name, r]));
    const missingSessCols = REQUIRED_SESSIONS_COLUMNS.filter((c) => !sessCols.has(c));
    if (missingSessCols.length > 0) {
      throw new Error(`Incompatible Turso schema (cloakpay_sessions missing columns: ${missingSessCols.join(', ')})`);
    }
    if (!sessCols.get('session_id')?.pk) {
      throw new Error('Incompatible Turso schema: cloakpay_sessions.session_id must be PRIMARY KEY.');
    }

    const txidInfo = await this.client.execute('PRAGMA table_info(cloakpay_consumed_txids)');
    const txidCols = new Map((txidInfo.rows || []).map((r) => [r.name, r]));
    const missingTxidCols = REQUIRED_CONSUMED_TXIDS_COLUMNS.filter((c) => !txidCols.has(c));
    if (missingTxidCols.length > 0) {
      throw new Error(`Incompatible Turso schema (cloakpay_consumed_txids missing columns: ${missingTxidCols.join(', ')})`);
    }
    if (!txidCols.get('txid')?.pk) {
      throw new Error('Incompatible Turso schema: cloakpay_consumed_txids.txid must be PRIMARY KEY.');
    }
  }

  /**
   * Applies idempotent versioned migrations and validates the resulting schema and DB connectivity.
   */
  async init() {
    if (this._initialized) return;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      await this.client.execute(`CREATE TABLE IF NOT EXISTS cloakpay_schema_migrations (
        version INTEGER PRIMARY KEY,
        description TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )`);

      const appliedRes = await this.client.execute('SELECT version FROM cloakpay_schema_migrations');
      const appliedVersions = new Set((appliedRes.rows || []).map((r) => Number(r.version)));

      for (const migration of MIGRATIONS) {
        if (!appliedVersions.has(migration.version)) {
          await migration.up(this.client);
          await this.client.execute({
            sql: 'INSERT OR IGNORE INTO cloakpay_schema_migrations (version, description, applied_at) VALUES (?, ?, ?)',
            args: [migration.version, migration.description, Date.now()],
          });
        }
      }

      await this.verifySchema();
      await this.client.execute('SELECT 1');
      this._initialized = true;
    })().catch((err) => {
      this._initPromise = null;
      const safeMsg = sanitizeErrorMessage(err?.message) || 'Turso database initialization failed';
      const wrapped = new Error(`Turso store unavailable: ${safeMsg}`);
      wrapped.cause = err;
      throw wrapped;
    });

    return this._initPromise;
  }

  async healthCheck() {
    await this.init();
    await this.client.execute('SELECT 1');
    return { ok: true, durable: true };
  }

  async maybePurgeExpiredCachedBodies(now = Date.now()) {
    if (this.purgeIntervalMs === 0 || (now - this._lastPurgeAt) >= this.purgeIntervalMs) {
      this._lastPurgeAt = now;
      return this.purgeExpiredCachedBodies({ now });
    }
    return 0;
  }

  async createSession({
    merchantAddress,
    amountZatoshis = 100000,
    route = null,
    method = null,
    requestHash = null,
    ttlMinutes = 15,
    network,
    presetId = null,
    lockedContent = null,
    now = Date.now(),
  }) {
    if (!Number.isInteger(amountZatoshis) || amountZatoshis <= 0) {
      throw new TypeError(`amountZatoshis must be a positive integer, got: ${amountZatoshis}`);
    }

    await this.init();
    await this.maybePurgeExpiredCachedBodies(now);

    const activeNetwork = resolveNetwork(network);
    const amountZEC = zatoshisToZECInternal(amountZatoshis);
    const randomEntropy = crypto.randomBytes(16).toString('hex');
    const sessionId = `sess_${randomEntropy}`;
    const memo = `cp_${activeNetwork}_${randomEntropy}`;
    const expiresAt = now + ttlMinutes * 60 * 1000;

    await this.client.execute({
      sql: `INSERT INTO cloakpay_sessions (
        session_id, network, memo, amount_zatoshis, amount_zec, merchant_address,
        route, method, request_hash, preset_id, locked_content,
        created_at, expires_at, payment_status, execution_state, replayable, cache_exceeded
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpaid', 'unpaid', 1, 0)`,
      args: [
        sessionId,
        activeNetwork,
        memo,
        amountZatoshis,
        amountZEC,
        merchantAddress,
        route,
        method,
        requestHash,
        presetId,
        lockedContent,
        now,
        expiresAt,
      ],
    });

    return {
      id: sessionId,
      sessionId,
      network: activeNetwork,
      memo,
      amountZatoshis,
      amountZEC,
      merchantAddress,
      route: route ?? undefined,
      method: method ?? undefined,
      requestHash: requestHash ?? undefined,
      presetId: presetId ?? undefined,
      lockedContent: lockedContent ?? undefined,
      createdAt: now,
      expiresAt,
      paymentStatus: 'unpaid',
      executionState: 'unpaid',
      executionLeaseExpiresAt: null,
      executionLeaseToken: null,
      replayable: true,
      cacheExceeded: false,
      cacheExpired: false,
      consumed: false,
      consumedTxid: null,
      consumedAt: null,
      paymentDetails: null,
      cachedResult: null,
      lastError: null,
    };
  }

  async getSession(sessionId, { now = Date.now() } = {}) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    await this.init();
    await this.maybePurgeExpiredCachedBodies(now);

    const res = await this.client.execute({
      sql: 'SELECT * FROM cloakpay_sessions WHERE session_id = ?',
      args: [sessionId],
    });
    const row = res.rows?.[0];
    if (!row) return null;

    const session = rowToSession(row, now);

    // Scrub expired cached response bodies from durable storage immediately while retaining replay protection
    if (session.cacheExpired) {
      await this.client.execute({
        sql: `UPDATE cloakpay_sessions
              SET cached_status = NULL,
                  cached_content_type = NULL,
                  cached_body = NULL,
                  cached_expires_at = NULL
              WHERE session_id = ? AND cached_expires_at IS NOT NULL AND cached_expires_at <= ?`,
        args: [sessionId, now],
      });
    }

    return session;
  }

  async isTxidConsumed(txid) {
    if (!txid || typeof txid !== 'string') return false;
    await this.init();
    const res = await this.client.execute({
      sql: 'SELECT 1 FROM cloakpay_consumed_txids WHERE txid = ?',
      args: [txid],
    });
    return (res.rows?.length || 0) > 0;
  }

  /**
   * Atomically claims a txid (enforcing DB primary-key uniqueness) and marks the session payment confirmed.
   */
  async confirmSessionPayment({ sessionId, txid, paymentDetails, now = Date.now() }) {
    await this.init();
    const tx = await this.client.transaction('write');
    try {
      const sessRes = await tx.execute({
        sql: 'SELECT * FROM cloakpay_sessions WHERE session_id = ?',
        args: [sessionId],
      });
      const sessRow = sessRes.rows?.[0];
      if (!sessRow) {
        throw new Error('SESSION_NOT_FOUND');
      }
      if (now > Number(sessRow.expires_at)) {
        throw new Error('SESSION_EXPIRED');
      }

      const existingTxRes = await tx.execute({
        sql: 'SELECT session_id FROM cloakpay_consumed_txids WHERE txid = ?',
        args: [txid],
      });
      const existingTx = existingTxRes.rows?.[0];

      if (existingTx) {
        if (existingTx.session_id !== sessionId) {
          throw new Error('TXID_ALREADY_CONSUMED_REPLAY_ATTACK');
        }
      } else {
        try {
          await tx.execute({
            sql: 'INSERT INTO cloakpay_consumed_txids (txid, session_id, consumed_at, amount_zatoshis) VALUES (?, ?, ?, ?)',
            args: [txid, sessionId, now, Number(paymentDetails?.amountZatoshis ?? sessRow.amount_zatoshis ?? 0)],
          });
        } catch (insertErr) {
          if (isUniqueConstraintError(insertErr)) {
            throw new Error('TXID_ALREADY_CONSUMED_REPLAY_ATTACK');
          }
          throw insertErr;
        }
      }

      await tx.execute({
        sql: `UPDATE cloakpay_sessions
              SET payment_status = 'confirmed',
                  consumed_txid = ?,
                  consumed_at = COALESCE(consumed_at, ?),
                  payment_details_json = ?
              WHERE session_id = ?`,
        args: [txid, now, JSON.stringify(paymentDetails ?? null), sessionId],
      });

      const updatedRes = await tx.execute({
        sql: 'SELECT * FROM cloakpay_sessions WHERE session_id = ?',
        args: [sessionId],
      });
      await tx.commit();
      return rowToSession(updatedRes.rows?.[0], now);
    } catch (err) {
      try {
        await tx.rollback();
      } catch {
        // Ignore rollback failure after error
      }
      throw err;
    }
  }

  /**
   * Backward-compatible alias for redeeming a txid against a session atomically.
   */
  async consumeTxid(txid, sessionId, paymentDetails) {
    return this.confirmSessionPayment({ sessionId, txid, paymentDetails });
  }

  /**
   * Atomically acquires or reclaims an expired execution lease with a fenced leaseToken
   * so concurrent workers cannot both execute the handler.
   */
  async beginExecution(sessionId, { now = Date.now(), leaseMs } = {}) {
    await this.init();
    const effectiveLeaseMs = leaseMs !== undefined ? leaseMs : this.executionLeaseMs;
    if (!Number.isInteger(effectiveLeaseMs) || effectiveLeaseMs <= 0) {
      throw new TypeError(`executionLeaseMs must be a positive integer, got: ${effectiveLeaseMs}`);
    }

    const leaseToken = `lease_${crypto.randomBytes(16).toString('hex')}`;
    const leaseExpiresAt = now + effectiveLeaseMs;

    const res = await this.client.execute({
      sql: `UPDATE cloakpay_sessions
            SET execution_state = 'executing',
                execution_lease_expires_at = ?,
                execution_lease_token = ?
            WHERE session_id = ?
              AND payment_status = 'confirmed'
              AND (
                execution_state IN ('unpaid', 'paid', 'failed')
                OR (
                  execution_state = 'executing'
                  AND execution_lease_expires_at IS NOT NULL
                  AND execution_lease_expires_at <= ?
                )
              )`,
      args: [leaseExpiresAt, leaseToken, sessionId, now],
    });

    if (Number(res.rowsAffected || 0) === 1) {
      return { acquired: true, leaseToken, leaseExpiresAt };
    }

    const session = await this.getSession(sessionId, { now });
    return { acquired: false, session };
  }

  /**
   * Persists completed execution state and bounded cached response, fenced by leaseToken if supplied.
   */
  async completeSessionExecution({
    sessionId,
    leaseToken = null,
    replayable = true,
    cacheExceeded = false,
    cachedResult = null,
    cacheRetentionMs,
    now = Date.now(),
  }) {
    await this.init();
    const effectiveRetentionMs = cacheRetentionMs !== undefined ? cacheRetentionMs : this.cacheRetentionMs;

    const tx = await this.client.transaction('write');
    try {
      const sessRes = await tx.execute({
        sql: 'SELECT expires_at, execution_lease_token FROM cloakpay_sessions WHERE session_id = ?',
        args: [sessionId],
      });
      const sessRow = sessRes.rows?.[0];
      if (!sessRow) {
        throw new Error('SESSION_NOT_FOUND');
      }

      if (leaseToken && sessRow.execution_lease_token !== leaseToken) {
        throw new Error('STALE_EXECUTION_LEASE');
      }

      const sessionExpiresAt = Number(sessRow.expires_at);
      const canRetainBody = Boolean(
        replayable &&
        !cacheExceeded &&
        cachedResult &&
        effectiveRetentionMs > 0
      );

      const cachedExpiresAt = canRetainBody
        ? Math.min(sessionExpiresAt, now + effectiveRetentionMs)
        : null;

      const updateRes = await tx.execute({
        sql: `UPDATE cloakpay_sessions
              SET execution_state = 'completed',
                  execution_lease_expires_at = NULL,
                  execution_lease_token = NULL,
                  replayable = ?,
                  cache_exceeded = ?,
                  cached_status = ?,
                  cached_content_type = ?,
                  cached_body = ?,
                  cached_expires_at = ?,
                  last_error_json = NULL
              WHERE session_id = ?
                AND (? IS NULL OR execution_lease_token = ?)`,
        args: [
          canRetainBody ? 1 : 0,
          cacheExceeded ? 1 : 0,
          canRetainBody ? cachedResult.status : null,
          canRetainBody ? (cachedResult.contentType ?? null) : null,
          canRetainBody ? cachedResult.body : null,
          cachedExpiresAt,
          sessionId,
          leaseToken,
          leaseToken,
        ],
      });

      if (Number(updateRes.rowsAffected || 0) !== 1) {
        throw new Error('STALE_EXECUTION_LEASE');
      }

      await tx.commit();
    } catch (err) {
      try {
        await tx.rollback();
      } catch {}
      throw err;
    }
  }

  /**
   * Marks execution failed while preserving payment confirmation, fenced by leaseToken if supplied.
   */
  async failSessionExecution({ sessionId, leaseToken = null, lastError = null }) {
    await this.init();
    const res = await this.client.execute({
      sql: `UPDATE cloakpay_sessions
            SET execution_state = 'failed',
                execution_lease_expires_at = NULL,
                execution_lease_token = NULL,
                cached_status = NULL,
                cached_content_type = NULL,
                cached_body = NULL,
                cached_expires_at = NULL,
                last_error_json = ?
            WHERE session_id = ?
              AND (? IS NULL OR execution_lease_token = ?)`,
      args: [JSON.stringify(lastError ?? null), sessionId, leaseToken, leaseToken],
    });
    return { updated: Number(res.rowsAffected || 0) === 1 };
  }

  /**
   * Scrubs expired cached response bodies without deleting consumed txids.
   */
  async purgeExpiredCachedBodies({ now = Date.now() } = {}) {
    await this.init();
    const res = await this.client.execute({
      sql: `UPDATE cloakpay_sessions
            SET cached_status = NULL,
                cached_content_type = NULL,
                cached_body = NULL,
                cached_expires_at = NULL
            WHERE cached_expires_at IS NOT NULL AND cached_expires_at <= ?`,
      args: [now],
    });
    return Number(res.rowsAffected || 0);
  }

  async close() {
    if (this.client && typeof this.client.close === 'function') {
      this.client.close();
    }
  }
}
