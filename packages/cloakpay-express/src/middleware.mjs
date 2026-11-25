import crypto from 'node:crypto';
import {
  resolveMinConfirmations,
  resolveNetwork,
  sanitizeErrorMessage,
  verifyScannerPrerequisites,
} from './scanner.mjs';
import {
  DEFAULT_CACHE_RETENTION_MS,
  DEFAULT_EXECUTION_LEASE_MS,
  DEFAULT_PURGE_INTERVAL_MS,
  TursoSessionStore,
} from './turso-store.mjs';
import { createSidecarClient } from './sidecar-client.mjs';

export const DEFAULT_TESTNET_MERCHANT_ADDRESS =
  'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8';

export const DEFAULT_MAX_CACHE_BYTES = 1024 * 1024; // 1 MiB default replay cache limit

export {
  resolveNetwork,
  resolveMinConfirmations,
  DEFAULT_CACHE_RETENTION_MS,
  DEFAULT_EXECUTION_LEASE_MS,
  TursoSessionStore,
};

/**
 * Returns the human-readable network label for HTTP responses.
 */
export function getNetworkDisplayName(network) {
  return resolveNetwork(network) === 'mainnet' ? 'Zcash Mainnet' : 'Zcash Testnet';
}

/**
 * Returns the currency symbol for the active network ('ZEC' or 'TAZ').
 */
export function getTokenSymbol(network) {
  return resolveNetwork(network) === 'mainnet' ? 'ZEC' : 'TAZ';
}

/**
 * Converts integer zatoshis to an exact ZEC string using BigInt decimal arithmetic.
 * Avoids any floating-point representation or rounding drift.
 *
 * @param {number|bigint} zatoshis
 * @returns {string} Exact decimal ZEC representation (e.g. 100000 -> "0.001")
 */
export function zatoshisToZEC(zatoshis) {
  if (typeof zatoshis === 'bigint') {
    if (zatoshis <= 0n) {
      throw new TypeError(`amountZatoshis must be a positive integer, got: ${zatoshis}`);
    }
  } else if (!Number.isInteger(zatoshis) || zatoshis <= 0) {
    throw new TypeError(`amountZatoshis must be a positive integer, got: ${zatoshis}`);
  }

  const zecBig = BigInt(zatoshis);
  const integerPart = zecBig / 100000000n;
  const fracPart = zecBig % 100000000n;

  if (fracPart === 0n) {
    return `${integerPart}.0`;
  }

  const fracStr = fracPart.toString().padStart(8, '0').replace(/0+$/, '');
  return `${integerPart}.${fracStr}`;
}

/**
 * Base64url encoding conforming to RFC 4648 §5 without '=' padding (ZIP-321 specification).
 */
export function encodeZip321Memo(memoText) {
  return Buffer.from(memoText, 'utf-8')
    .toString('base64url')
    .replace(/=+$/, '');
}

/**
 * Builds standard ZIP-321 URI for Zcash payment requests.
 */
export function buildZip321Uri({ address, amount, memo }) {
  const base64urlMemo = encodeZip321Memo(memo);
  return `zcash:${address}?amount=${amount}&memo=${base64urlMemo}`;
}

/**
 * Computes a deterministic SHA-256 hash of the request identity (method, path, body, query).
 * Stores only the 32-byte hex hash to bind challenges without persisting sensitive payloads.
 */
export function computeRequestHash(req) {
  const method = req.method || 'GET';
  const urlPath = req.baseUrl ? `${req.baseUrl}${req.path}` : (req.path || req.url || '/');
  const bodyStr = req.body !== undefined && req.body !== null ? JSON.stringify(req.body) : '';
  const queryStr = req.query ? JSON.stringify(req.query) : '';

  return crypto
    .createHash('sha256')
    .update(`${method}:${urlPath}:${bodyStr}:${queryStr}`)
    .digest('hex');
}

function cloneSessionSnapshot(session, now = Date.now()) {
  if (!session) return null;

  let cachedResult = session.cachedResult ? { ...session.cachedResult } : null;
  let cacheExpired = Boolean(session.cacheExpired);

  if (cachedResult && cachedResult.cachedExpiresAt !== undefined && now > cachedResult.cachedExpiresAt) {
    cachedResult = null;
    cacheExpired = true;
    session.cachedResult = null;
    session.cacheExpired = true;
  }

  return {
    id: session.id,
    sessionId: session.sessionId,
    network: session.network,
    memo: session.memo,
    amountZatoshis: session.amountZatoshis,
    amountZEC: session.amountZEC,
    merchantAddress: session.merchantAddress,
    route: session.route,
    method: session.method,
    requestHash: session.requestHash,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    paymentStatus: session.paymentStatus,
    executionState: session.executionState,
    executionLeaseExpiresAt: session.executionLeaseExpiresAt ?? null,
    executionLeaseToken: session.executionLeaseToken ?? null,
    replayable: session.replayable,
    cacheExceeded: session.cacheExceeded,
    cacheExpired,
    consumedTxid: session.consumedTxid,
    consumedAt: session.consumedAt ?? null,
    paymentDetails: session.paymentDetails ? { ...session.paymentDetails } : null,
    cachedResult,
    lastError: session.lastError ? { ...session.lastError } : null,
  };
}

/**
 * In-memory session store restricted to unit tests and local Testnet development.
 * Uses the same async interface, recoverable execution leases, and cloned snapshots as TursoSessionStore.
 * Rejected in Mainnet mode.
 */
export class MemorySessionStore {
  constructor(options = {}) {
    this.isDurable = false;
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
    this._lastPurgeAt = 0;

    this.sessions = new Map();
    this.consumedTxids = new Map();
  }

  async init() {}

  async healthCheck() {
    return { ok: true, durable: false };
  }

  async purgeExpiredCachedBodies({ now = Date.now() } = {}) {
    let purged = 0;
    for (const session of this.sessions.values()) {
      if (
        session.cachedResult &&
        session.cachedResult.cachedExpiresAt !== undefined &&
        now > session.cachedResult.cachedExpiresAt
      ) {
        session.cachedResult = null;
        session.cacheExpired = true;
        purged += 1;
      }
    }
    return purged;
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
    route,
    method,
    requestHash,
    ttlMinutes = 15,
    network,
    now = Date.now(),
  }) {
    if (!Number.isInteger(amountZatoshis) || amountZatoshis <= 0) {
      throw new TypeError(`amountZatoshis must be a positive integer, got: ${amountZatoshis}`);
    }

    await this.maybePurgeExpiredCachedBodies(now);
    const activeNetwork = resolveNetwork(network);
    const amountZEC = zatoshisToZEC(amountZatoshis);
    const randomEntropy = crypto.randomBytes(16).toString('hex');
    const sessionId = `sess_${randomEntropy}`;
    const memo = `cp_${activeNetwork}_${randomEntropy}`;
    const expiresAt = now + ttlMinutes * 60 * 1000;

    const session = {
      id: sessionId,
      sessionId,
      network: activeNetwork,
      memo,
      amountZatoshis,
      amountZEC,
      merchantAddress,
      route,
      method,
      requestHash,
      createdAt: now,
      expiresAt,
      paymentStatus: 'unpaid', // 'unpaid' | 'mempool' | 'confirmed'
      executionState: 'unpaid', // 'unpaid' | 'executing' | 'completed' | 'failed'
      executionLeaseExpiresAt: null,
      executionLeaseToken: null,
      replayable: true,
      cacheExceeded: false,
      cacheExpired: false,
      consumedTxid: null,
      consumedAt: null,
      paymentDetails: null,
      cachedResult: null,
      lastError: null,
    };

    this.sessions.set(sessionId, session);
    return cloneSessionSnapshot(session, now);
  }

  async getSession(sessionId, { now = Date.now() } = {}) {
    await this.maybePurgeExpiredCachedBodies(now);
    const session = this.sessions.get(sessionId);
    return cloneSessionSnapshot(session, now);
  }

  async isTxidConsumed(txid) {
    return this.consumedTxids.has(txid);
  }

  async confirmSessionPayment({ sessionId, txid, paymentDetails, now = Date.now() }) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('SESSION_NOT_FOUND');
    }
    if (now > session.expiresAt) {
      throw new Error('SESSION_EXPIRED');
    }

    if (this.consumedTxids.has(txid)) {
      const existing = this.consumedTxids.get(txid);
      if (existing.sessionId !== sessionId) {
        throw new Error('TXID_ALREADY_CONSUMED_REPLAY_ATTACK');
      }
    } else {
      this.consumedTxids.set(txid, {
        sessionId,
        consumedAt: now,
        amountZatoshis: paymentDetails?.amountZatoshis ?? session.amountZatoshis,
      });
    }

    session.paymentStatus = 'confirmed';
    session.consumedTxid = txid;
    session.consumedAt = session.consumedAt ?? now;
    session.paymentDetails = paymentDetails ? { ...paymentDetails } : null;
    return cloneSessionSnapshot(session, now);
  }

  async consumeTxid(txid, sessionId, paymentDetails) {
    return this.confirmSessionPayment({ sessionId, txid, paymentDetails });
  }

  async beginExecution(sessionId, { now = Date.now(), leaseMs } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { acquired: false, session: null };
    }
    const effectiveLeaseMs = leaseMs !== undefined ? leaseMs : this.executionLeaseMs;
    if (!Number.isInteger(effectiveLeaseMs) || effectiveLeaseMs <= 0) {
      throw new TypeError(`executionLeaseMs must be a positive integer, got: ${effectiveLeaseMs}`);
    }

    const canAcquire =
      session.paymentStatus === 'confirmed' &&
      (
        session.executionState === 'unpaid' ||
        session.executionState === 'paid' ||
        session.executionState === 'failed' ||
        (
          session.executionState === 'executing' &&
          session.executionLeaseExpiresAt !== null &&
          session.executionLeaseExpiresAt <= now
        )
      );

    if (canAcquire) {
      const leaseToken = `lease_${crypto.randomBytes(16).toString('hex')}`;
      const leaseExpiresAt = now + effectiveLeaseMs;
      session.executionState = 'executing';
      session.executionLeaseExpiresAt = leaseExpiresAt;
      session.executionLeaseToken = leaseToken;
      return { acquired: true, leaseToken, leaseExpiresAt };
    }
    return { acquired: false, session: cloneSessionSnapshot(session, now) };
  }

  async completeSessionExecution({
    sessionId,
    leaseToken = null,
    replayable = true,
    cacheExceeded = false,
    cachedResult = null,
    cacheRetentionMs,
    now = Date.now(),
  }) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('SESSION_NOT_FOUND');
    }
    if (leaseToken && session.executionLeaseToken !== leaseToken) {
      throw new Error('STALE_EXECUTION_LEASE');
    }

    const effectiveRetentionMs = cacheRetentionMs !== undefined ? cacheRetentionMs : this.cacheRetentionMs;
    const canRetainBody = Boolean(
      replayable &&
      !cacheExceeded &&
      cachedResult &&
      effectiveRetentionMs > 0
    );

    session.executionState = 'completed';
    session.executionLeaseExpiresAt = null;
    session.executionLeaseToken = null;
    session.replayable = canRetainBody;
    session.cacheExceeded = Boolean(cacheExceeded);
    session.cacheExpired = false;
    session.lastError = null;
    session.cachedResult = canRetainBody
      ? {
          status: cachedResult.status,
          contentType: cachedResult.contentType,
          body: cachedResult.body,
          cachedExpiresAt: Math.min(session.expiresAt, now + effectiveRetentionMs),
        }
      : null;
  }

  async failSessionExecution({ sessionId, leaseToken = null, lastError = null }) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('SESSION_NOT_FOUND');
    }
    if (leaseToken && session.executionLeaseToken !== leaseToken) {
      return { updated: false };
    }
    session.executionState = 'failed';
    session.executionLeaseExpiresAt = null;
    session.executionLeaseToken = null;
    session.cachedResult = null;
    session.lastError = lastError ? { ...lastError } : null;
    return { updated: true };
  }
}

/**
 * Validates merchant address configuration against the active network and scanner capability.
 * Supports both boolean second argument (isCustomVerifier) and options object { isCustomVerifier, network }.
 */
export function validateMerchantAddress(merchantAddress, optionsOrIsCustomVerifier = false) {
  const isCustomVerifier = typeof optionsOrIsCustomVerifier === 'boolean'
    ? optionsOrIsCustomVerifier
    : Boolean(optionsOrIsCustomVerifier?.isCustomVerifier);
  const networkOverride = typeof optionsOrIsCustomVerifier === 'object' && optionsOrIsCustomVerifier !== null
    ? optionsOrIsCustomVerifier.network
    : undefined;

  const activeNetwork = resolveNetwork(networkOverride);

  if (typeof merchantAddress !== 'string' || !merchantAddress.trim()) {
    throw new Error(
      activeNetwork === 'mainnet'
        ? 'Merchant address is required for Zcash Mainnet and must be a non-empty Unified Address starting with "u1".'
        : 'Merchant address is required and must be a non-empty string.'
    );
  }

  const trimmed = merchantAddress.trim();

  if (activeNetwork === 'mainnet') {
    if (!trimmed.startsWith('u1')) {
      throw new Error(
        `Invalid merchant address: "${trimmed}". Address must be a Zcash Mainnet unified address starting with "u1". Testnet ("utest1...") and transparent addresses are not supported when ZCASH_NETWORK=mainnet.`
      );
    }

    const configuredAddress = process.env.ZCASH_MERCHANT_ADDRESS || process.env.MERCHANT_ADDRESS;
    if (!isCustomVerifier && configuredAddress && trimmed !== configuredAddress.trim()) {
      throw new Error(
        `Conflicting merchant address: The live watch-only scanner is bound to a single wallet address (${configuredAddress}). ` +
        `Passing an alternate merchantAddress ("${trimmed}") is not supported because the scanner cannot scan notes sent to a different wallet. ` +
        `Configure ZCASH_MERCHANT_ADDRESS in the environment or inject a custom verifier.`
      );
    }

    return trimmed;
  }

  // Testnet validation
  if (!trimmed.startsWith('utest1')) {
    throw new Error(
      `Invalid merchant address: "${trimmed}". Address must be a Zcash Testnet unified address starting with "utest1". Mainnet addresses or transparent addresses are not supported in Testnet mode.`
    );
  }

  const configuredAddress =
    process.env.ZCASH_MERCHANT_ADDRESS ||
    process.env.MERCHANT_ADDRESS ||
    DEFAULT_TESTNET_MERCHANT_ADDRESS;

  if (!isCustomVerifier && trimmed !== configuredAddress.trim()) {
    throw new Error(
      `Conflicting merchant address: The live watch-only scanner is bound to a single wallet address (${configuredAddress}). ` +
      `Passing an alternate merchantAddress ("${trimmed}") is not supported because the scanner cannot scan notes sent to a different wallet. ` +
      `Configure ZCASH_MERCHANT_ADDRESS or MERCHANT_ADDRESS in the environment or inject a custom verifier.`
    );
  }

  return trimmed;
}

/**
 * Express middleware that protects a route behind a shielded Zcash (ZEC / TAZ) payment challenge.
 *
 * Security & Binding Invariants:
 * 1. Dedicated Headers: Requires session token in X-CloakPay-Session or Authorization: CloakPay <sessionId> header.
 * 2. Query Param Rejection: Explicitly rejects session credentials passed via URL query parameters.
 * 3. Exact Challenge Binding: Binds challenge to network, recipient, exact amount, expiry, HTTP method, route, and SHA-256 requestHash.
 * 4. Durable Mainnet Requirement: On Mainnet, requires a durable store (TursoSessionStore) and fails closed if missing or unavailable.
 * 5. Atomic Payment & Execution Persistence: All state transitions await durable async store operations rather than mutating cached objects.
 * 6. Bounded Response Caching & Retention: Retains up to maxCacheBytes (default 1 MiB) for at most cacheRetentionMs (default 15m,
 *    capped at session expiry). Oversized or expired cached responses return 409 Conflict without rerunning the handler.
 * 7. Developer Idempotency Contract: Downstream handlers must be idempotent for a given req.cloakPay.sessionId (or req.cloakPay.txid).
 */
export function cloakPayGate(options = {}) {
  const activeNetwork = resolveNetwork(options.network);
  const networkLabel = getNetworkDisplayName(activeNetwork);
  const tokenSymbol = getTokenSymbol(activeNetwork);
  const isCustomVerifier = typeof options.verifier === 'function';

  const rawMerchantAddress =
    options.merchantAddress ||
    process.env.ZCASH_MERCHANT_ADDRESS ||
    process.env.MERCHANT_ADDRESS ||
    (activeNetwork === 'testnet' ? DEFAULT_TESTNET_MERCHANT_ADDRESS : '');

  const merchantAddress = validateMerchantAddress(rawMerchantAddress, {
    isCustomVerifier,
    network: activeNetwork,
  });

  const rawAmount = options.amountZatoshis !== undefined ? options.amountZatoshis : 100000;
  if (!Number.isInteger(rawAmount) || rawAmount <= 0) {
    throw new TypeError(`amountZatoshis must be a positive integer, got: ${rawAmount}`);
  }
  const amountZatoshis = rawAmount;
  const amountZEC = zatoshisToZEC(amountZatoshis);
  const ttlMinutes = options.ttlMinutes || 15;

  const rawMaxCacheBytes = options.maxCacheBytes !== undefined
    ? options.maxCacheBytes
    : DEFAULT_MAX_CACHE_BYTES;
  if (!Number.isInteger(rawMaxCacheBytes) || rawMaxCacheBytes <= 0) {
    throw new TypeError(`maxCacheBytes must be a positive integer, got: ${rawMaxCacheBytes}`);
  }
  const maxCacheBytes = rawMaxCacheBytes;

  const rawCacheRetentionMs = options.cacheRetentionMs !== undefined
    ? options.cacheRetentionMs
    : DEFAULT_CACHE_RETENTION_MS;
  if (!Number.isInteger(rawCacheRetentionMs) || rawCacheRetentionMs < 0) {
    throw new TypeError(`cacheRetentionMs must be a non-negative integer, got: ${rawCacheRetentionMs}`);
  }
  const cacheRetentionMs = rawCacheRetentionMs;

  const executionLeaseMs = options.executionLeaseMs !== undefined
    ? options.executionLeaseMs
    : DEFAULT_EXECUTION_LEASE_MS;
  if (!Number.isInteger(executionLeaseMs) || executionLeaseMs <= 0) {
    throw new TypeError(`executionLeaseMs must be a positive integer, got: ${executionLeaseMs}`);
  }

  const minConfirmations = resolveMinConfirmations(activeNetwork, options.minConfirmations);

  const explicitSidecarUrl = options.scannerUrl || process.env.ZCASH_SCANNER_URL;
  if (activeNetwork === 'mainnet' && !isCustomVerifier && !explicitSidecarUrl) {
    const prereq = verifyScannerPrerequisites(activeNetwork, { merchantAddress });
    if (!prereq.ok) {
      throw new Error(sanitizeErrorMessage(prereq.error) || 'Mainnet scanner prerequisites failed.');
    }
  }

  let store = options.store;
  if (!store) {
    if (activeNetwork === 'mainnet' || process.env.TURSO_DATABASE_URL) {
      store = new TursoSessionStore({ cacheRetentionMs, executionLeaseMs });
    } else {
      store = new MemorySessionStore({ cacheRetentionMs, executionLeaseMs });
    }
  }

  if (activeNetwork === 'mainnet' && !store.isDurable) {
    throw new Error(
      'Mainnet mode requires a durable session store (TursoSessionStore). MemorySessionStore is restricted to unit tests and local Testnet development.'
    );
  }

  let verifier = options.verifier;
  if (!verifier && explicitSidecarUrl) {
    const sidecarClient = createSidecarClient({
      scannerUrl: explicitSidecarUrl,
      network: activeNetwork,
      merchantAddress,
      minConfirmations,
      ...(options.tokenEnvVar ? { tokenEnvVar: options.tokenEnvVar } : {}),
      ...(options.sidecarTimeoutMs ? { timeoutMs: options.sidecarTimeoutMs } : {}),
      ...(options.sidecarMaxAgeMs ? { maxAgeMs: options.sidecarMaxAgeMs } : {}),
      ...(options.sidecarMaxResponseBytes ? { maxResponseBytes: options.sidecarMaxResponseBytes } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    verifier = sidecarClient.asVerifier();
  }
  if (!verifier) {
    verifier = async (args) => {
      const { scanForPayment } = await import('./scanner.mjs');
      return scanForPayment({ ...args, merchantAddress });
    };
  }

  // Process-local concurrency coalescing map (never stored inside session objects)
  const inFlightExecutions = new Map();

  let storeInitPromise = null;
  async function ensureStoreReady() {
    if (typeof store.init !== 'function') return;
    if (!storeInitPromise) {
      storeInitPromise = Promise.resolve(store.init()).catch((err) => {
        storeInitPromise = null;
        throw err;
      });
    }
    return storeInitPromise;
  }

  const middleware = async function cloakPayGateMiddleware(req, res, next) {
    // 1. Reject query parameter credentials
    if (req.query && (req.query.session || req.query.sessionId || req.query.cloakpay_session)) {
      return res.status(400).json({
        error: 'Disallowed Credentials Location',
        message: 'Session credentials must not be passed in URL query parameters. Use the X-CloakPay-Session or Authorization header.',
      });
    }

    // 2. Ensure durable store is initialized and reachable (fail closed)
    try {
      await ensureStoreReady();
    } catch (storeErr) {
      return res.status(503).json({
        error: 'Session Store Unavailable',
        message: sanitizeErrorMessage(storeErr?.message) || 'Durable session store unavailable.',
      });
    }

    // 3. Extract session token from dedicated headers
    let sessionId = req.headers['x-cloakpay-session'];
    if (!sessionId && req.headers.authorization) {
      const authHeader = req.headers.authorization.trim();
      if (authHeader.startsWith('CloakPay ')) {
        sessionId = authHeader.slice(9).trim();
      }
    }

    const currentRoute = req.baseUrl ? `${req.baseUrl}${req.path}` : (req.path || req.url || '/');
    const currentMethod = req.method || 'GET';
    const currentHash = computeRequestHash(req);

    // 4. Issue challenge if no session header provided
    if (!sessionId) {
      let session;
      try {
        session = await store.createSession({
          merchantAddress,
          amountZatoshis,
          route: currentRoute,
          method: currentMethod,
          requestHash: currentHash,
          ttlMinutes,
          network: activeNetwork,
        });
      } catch (storeErr) {
        return res.status(503).json({
          error: 'Session Store Unavailable',
          message: sanitizeErrorMessage(storeErr?.message) || 'Failed to persist payment session.',
        });
      }

      const base64urlMemo = encodeZip321Memo(session.memo);
      const zip321Uri = buildZip321Uri({
        address: session.merchantAddress,
        amount: session.amountZEC,
        memo: session.memo,
      });

      const challengeHeader = `Zcash-ZIP321 address="${session.merchantAddress}", amount="${session.amountZEC}", memo="${base64urlMemo}"`;
      res.setHeader('WWW-Authenticate', challengeHeader);

      const pricing = {
        amountZatoshis: session.amountZatoshis,
        amountZEC: session.amountZEC,
        token: tokenSymbol,
      };
      if (activeNetwork === 'testnet') {
        pricing.notice = 'TAZ has no real-world value. Zcash Testnet only.';
      }

      return res.status(402).json({
        error: 'Payment Required',
        status: 402,
        network: networkLabel,
        pricing,
        session: {
          sessionId: session.id,
          memo: session.memo,
          base64urlMemo,
          merchantAddress: session.merchantAddress,
          zip321Uri,
          route: session.route,
          method: session.method,
          requestHash: session.requestHash,
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
        },
      });
    }

    // 5. Validate existing session from durable store
    let session;
    try {
      session = await store.getSession(sessionId);
    } catch (storeErr) {
      return res.status(503).json({
        error: 'Session Store Unavailable',
        message: sanitizeErrorMessage(storeErr?.message) || 'Failed to load payment session.',
      });
    }

    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 6. Expiry validation (fail closed)
    if (Date.now() > session.expiresAt) {
      return res.status(410).json({
        error: 'Session expired',
        expired: true,
        sessionId,
      });
    }

    // 7. Request identity & binding validation
    if (session.route !== currentRoute) {
      return res.status(403).json({
        error: 'Session Binding Violation',
        message: 'This payment challenge was issued for a different API route.',
      });
    }
    if (session.method !== currentMethod) {
      return res.status(403).json({
        error: 'Session Binding Violation',
        message: 'This payment challenge was issued for a different HTTP method.',
      });
    }
    if (session.requestHash !== currentHash) {
      return res.status(403).json({
        error: 'Session Binding Violation',
        message: 'Request payload or query does not match the challenged request identity.',
      });
    }

    // 8. Check if already completed (idempotent cached replay or non-replayable conflict)
    if (session.executionState === 'completed') {
      return sendCompletedSessionResponse(res, session, maxCacheBytes);
    }

    // 9. Process-local concurrency lock: attach to in-flight operation for the same sessionId
    const existingInFlight = inFlightExecutions.get(sessionId);
    if (existingInFlight) {
      try {
        const outcome = await existingInFlight;
        return handleInFlightOutcome(res, outcome);
      } catch {
        return res.status(500).json({ error: 'Concurrent execution failed' });
      }
    }

    // 10. Primary Executor: Register in-flight promise synchronously BEFORE any await
    let inFlightResolve;
    const inFlightPromise = new Promise((resolve) => {
      inFlightResolve = resolve;
    });
    inFlightExecutions.set(sessionId, inFlightPromise);

    let executionCompleted = false;
    const settleInFlight = (outcome) => {
      if (!executionCompleted) {
        executionCompleted = true;
        inFlightExecutions.delete(sessionId);
        inFlightResolve(outcome);
      }
    };

    try {
      let activeSession = session;

      // Step A: Payment verification against on-chain note scanner (if not already confirmed)
      if (activeSession.paymentStatus !== 'confirmed') {
        let payment = null;
        try {
          payment = await verifier({
            expectedMemo: activeSession.memo,
            expectedZatoshis: activeSession.amountZatoshis,
            network: activeNetwork,
            merchantAddress,
            minConfirmations,
          });
        } catch (scanErr) {
          const cleanMsg = sanitizeErrorMessage(scanErr.message) || 'Payment scanner unavailable';
          const payload = {
            error: 'Payment Scanner Error',
            unlocked: false,
            message: cleanMsg,
          };
          settleInFlight({ type: 'status_503', payload });
          return res.status(503).json(payload);
        }

        if (!payment) {
          const payload = {
            status: 'waiting',
            unlocked: false,
            confirmations: 0,
            message: 'No incoming payment detected for this session memo yet.',
          };
          settleInFlight({ type: 'status_402', payload });
          return res.status(402).json(payload);
        }

        if (payment.status === 'mempool') {
          const confirmationUnit = minConfirmations === 1 ? 'confirmation' : 'confirmations';
          const payload = {
            status: 'mempool',
            unlocked: false,
            confirmations: 0,
            requiredConfirmations: minConfirmations,
            txid: payment.txid,
            message: `Payment detected in ${networkLabel} mempool. Awaiting ${minConfirmations} on-chain block ${confirmationUnit} before unlock.`,
          };
          settleInFlight({ type: 'status_402', payload });
          return res.status(402).json(payload);
        }

        if (payment.status === 'confirming') {
          const payload = {
            status: 'confirming',
            unlocked: false,
            confirmations: Number.isInteger(payment.confirmations) ? payment.confirmations : 0,
            requiredConfirmations: minConfirmations,
            txid: payment.txid,
            message: `Transaction included in block, awaiting ${minConfirmations} on-chain confirmation${minConfirmations === 1 ? '' : 's'} before unlock.`,
          };
          settleInFlight({ type: 'status_402', payload });
          return res.status(402).json(payload);
        }

        if (payment.status === 'confirmed') {
          if (!Number.isInteger(payment.confirmations) || payment.confirmations < minConfirmations) {
            const payload = {
              status: 'confirming',
              unlocked: false,
              confirmations: Number.isInteger(payment.confirmations) ? payment.confirmations : 0,
              requiredConfirmations: minConfirmations,
              txid: payment.txid,
              message: `Transaction included in block, awaiting ${minConfirmations} on-chain confirmation${minConfirmations === 1 ? '' : 's'} before unlock.`,
            };
            settleInFlight({ type: 'status_402', payload });
            return res.status(402).json(payload);
          }

          // Atomically claim txid and mark session confirmed in durable storage
          try {
            if (typeof store.confirmSessionPayment === 'function') {
              activeSession = await store.confirmSessionPayment({
                sessionId: activeSession.id,
                txid: payment.txid,
                paymentDetails: payment,
              });
            } else {
              await store.consumeTxid(payment.txid, activeSession.sessionId, payment);
              activeSession = {
                ...activeSession,
                paymentStatus: 'confirmed',
                consumedTxid: payment.txid,
                paymentDetails: payment,
              };
            }
          } catch (consumeErr) {
            if (consumeErr.message === 'TXID_ALREADY_CONSUMED_REPLAY_ATTACK') {
              const payload = {
                error: 'Transaction replay detected. This transaction ID has already unlocked another session.',
              };
              settleInFlight({ type: 'status_409', payload });
              return res.status(409).json(payload);
            }
            if (consumeErr.message === 'SESSION_EXPIRED') {
              const payload = { error: 'Session expired', expired: true, sessionId };
              settleInFlight({ type: 'status_410', payload });
              return res.status(410).json(payload);
            }
            const payload = {
              error: 'Session Store Unavailable',
              message: sanitizeErrorMessage(consumeErr?.message) || 'Failed to persist payment confirmation.',
            };
            settleInFlight({ type: 'status_503', payload });
            return res.status(503).json(payload);
          }
        } else {
          const payload = {
            status: 'unknown',
            unlocked: false,
            message: 'Payment status could not be verified.',
          };
          settleInFlight({ type: 'status_402', payload });
          return res.status(402).json(payload);
        }
      }

      // Step B: Atomically acquire or reclaim recoverable execution lease in durable store
      let executionLeaseToken = null;
      if (typeof store.beginExecution === 'function') {
        try {
          const lease = await store.beginExecution(activeSession.id, { leaseMs: executionLeaseMs });
          if (!lease.acquired) {
            const latest = lease.session || (await store.getSession(activeSession.id));
            if (latest && latest.executionState === 'completed') {
              if (latest.replayable !== false && latest.cachedResult) {
                settleInFlight({ type: 'success', result: latest.cachedResult });
                return sendCompletedSessionResponse(res, latest, maxCacheBytes);
              }
              const payload = buildNonReplayablePayload(maxCacheBytes, classifyNonReplayableReason(latest));
              settleInFlight({ type: 'non_replayable', payload });
              return res.status(409).json(payload);
            }
            const payload = {
              error: 'Session Execution In Progress',
              message: 'This paid session is currently being executed by another request.',
            };
            settleInFlight({ type: 'status_409', payload });
            return res.status(409).json(payload);
          }
          executionLeaseToken = lease.leaseToken || null;
        } catch (leaseErr) {
          const payload = {
            error: 'Session Store Unavailable',
            message: sanitizeErrorMessage(leaseErr?.message) || 'Failed to acquire execution lease.',
          };
          settleInFlight({ type: 'status_503', payload });
          return res.status(503).json(payload);
        }
      }

      // Step C: Downstream Response Interception
      // Stream full response to first paid caller while buffering <= maxCacheBytes and awaiting durable persistence on end
      let capturedChunks = [];
      let capturedBytes = 0;
      let cacheLimitExceeded = false;
      let endStarted = false;
      const originalWrite = res.write.bind(res);
      const originalEnd = res.end.bind(res);

      const captureChunk = (chunk, encoding) => {
        if (cacheLimitExceeded) return;
        const buf = toChunkBuffer(chunk, encoding);
        if (!buf || buf.length === 0) return;

        if (capturedBytes + buf.length > maxCacheBytes) {
          cacheLimitExceeded = true;
          capturedChunks = [];
          capturedBytes = 0;
          return;
        }

        capturedChunks.push(buf);
        capturedBytes += buf.length;
      };

      res.write = function capturedWrite(chunk, ...args) {
        captureChunk(chunk, args[0]);
        return originalWrite(chunk, ...args);
      };

      res.end = function capturedEnd(chunk, ...args) {
        if (endStarted) {
          return originalEnd(chunk, ...args);
        }
        endStarted = true;
        captureChunk(chunk, args[0]);

        const statusCode = res.statusCode || 200;
        const contentType = res.getHeader('content-type');
        const normalizedContentType = typeof contentType === 'string' ? contentType : undefined;

        (async () => {
          try {
            if (statusCode >= 200 && statusCode < 400) {
              if (cacheLimitExceeded) {
                capturedChunks = [];
                capturedBytes = 0;
                await store.completeSessionExecution({
                  sessionId: activeSession.id,
                  leaseToken: executionLeaseToken,
                  replayable: false,
                  cacheExceeded: true,
                  cachedResult: null,
                  cacheRetentionMs,
                });
                settleInFlight({
                  type: 'non_replayable',
                  payload: buildNonReplayablePayload(maxCacheBytes, 'response_exceeded_max_cache_bytes'),
                });
              } else {
                const bodyStr = Buffer.concat(capturedChunks).toString('utf-8');
                capturedChunks = [];
                capturedBytes = 0;
                const cachedResult = {
                  status: statusCode,
                  contentType: normalizedContentType,
                  body: bodyStr,
                };
                await store.completeSessionExecution({
                  sessionId: activeSession.id,
                  leaseToken: executionLeaseToken,
                  replayable: cacheRetentionMs > 0,
                  cacheExceeded: false,
                  cachedResult: cacheRetentionMs > 0 ? cachedResult : null,
                  cacheRetentionMs,
                });
                if (cacheRetentionMs > 0) {
                  settleInFlight({
                    type: 'success',
                    result: cachedResult,
                  });
                } else {
                  settleInFlight({
                    type: 'non_replayable',
                    payload: buildNonReplayablePayload(maxCacheBytes, 'response_caching_disabled'),
                  });
                }
              }
            } else {
              const bodyStr = cacheLimitExceeded ? '' : Buffer.concat(capturedChunks).toString('utf-8');
              capturedChunks = [];
              capturedBytes = 0;
              await store.failSessionExecution({
                sessionId: activeSession.id,
                leaseToken: executionLeaseToken,
                lastError: { status: statusCode, body: bodyStr },
              });
              settleInFlight({
                type: 'handler_error',
                status: statusCode,
                contentType: normalizedContentType,
                body: bodyStr,
              });
            }

            return originalEnd(chunk, ...args);
          } catch (persistErr) {
            capturedChunks = [];
            capturedBytes = 0;
            const isStaleLease = persistErr?.message === 'STALE_EXECUTION_LEASE';
            const payload = isStaleLease
              ? {
                  error: 'Execution Lease Expired',
                  message: 'This execution lease expired and was reclaimed or superseded by another request.',
                }
              : {
                  error: 'Session Store Unavailable',
                  message: sanitizeErrorMessage(persistErr?.message) || 'Failed to persist session execution state.',
                };
            settleInFlight({ type: isStaleLease ? 'status_409' : 'status_503', payload });
            if (!res.headersSent) {
              res.removeHeader('Content-Length');
              res.statusCode = isStaleLease ? 409 : 503;
              res.setHeader('Content-Type', 'application/json');
              return originalEnd(JSON.stringify(payload));
            }
            return originalEnd();
          }
        })();

        return res;
      };

      // Handle client premature disconnect before res.end was called
      res.on('close', () => {
        if (!endStarted && !res.writableEnded && !executionCompleted) {
          Promise.resolve(
            store.failSessionExecution({
              sessionId: activeSession.id,
              leaseToken: executionLeaseToken,
              lastError: { message: 'Client disconnected before response completed' },
            })
          ).catch(() => {}).finally(() => {
            settleInFlight({
              type: 'client_disconnect',
              status: 499,
              body: JSON.stringify({ error: 'Client disconnected prematurely' }),
            });
          });
        }
      });

      // Attach verified payment context to request for developer access
      req.cloakPay = {
        sessionId: activeSession.id,
        network: activeNetwork,
        txid: activeSession.consumedTxid,
        amountZatoshis: activeSession.amountZatoshis,
        amountZEC: activeSession.amountZEC,
        payment: activeSession.paymentDetails,
      };

      // Step D: Invoke downstream developer handler
      return next();
    } catch (err) {
      if (!executionCompleted) {
        try {
          await store.failSessionExecution({
            sessionId: session.id,
            leaseToken: executionLeaseToken,
            lastError: { message: sanitizeErrorMessage(err.message) || 'Internal gate error' },
          });
        } catch {}
        settleInFlight({
          type: 'handler_error',
          status: 500,
          body: JSON.stringify({ error: 'Internal gate error' }),
        });
      }
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Internal gate error' });
      }
    }
  };

  middleware.ready = ensureStoreReady;
  middleware.store = store;
  return middleware;
}

function classifyNonReplayableReason(session) {
  if (session?.cacheExceeded) {
    return 'response_exceeded_max_cache_bytes';
  }
  if (session?.cacheExpired) {
    return 'cached_response_expired';
  }
  return 'response_caching_disabled';
}

function sendCompletedSessionResponse(res, session, maxCacheBytes) {
  if (session.replayable !== false && session.cachedResult) {
    res.status(session.cachedResult.status);
    if (session.cachedResult.contentType) {
      res.setHeader('Content-Type', session.cachedResult.contentType);
    }
    res.setHeader('X-CloakPay-Replay', 'idempotent-cached');
    return res.send(session.cachedResult.body);
  }

  return res.status(409).json(buildNonReplayablePayload(maxCacheBytes, classifyNonReplayableReason(session)));
}

function toChunkBuffer(chunk, encoding) {
  if (chunk === null || chunk === undefined || typeof chunk === 'function') {
    return null;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
  }
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(chunk);
}

function buildNonReplayablePayload(maxCacheBytes, reason = 'response_exceeded_max_cache_bytes') {
  let message;
  if (reason === 'cached_response_expired') {
    message = 'This paid session has already completed, and its cached response body exceeded the retention window. Re-execution is blocked to prevent duplicate handler execution.';
  } else if (reason === 'response_caching_disabled') {
    message = 'This paid session has already completed, and response caching is disabled (cacheRetentionMs: 0). Re-execution is blocked to prevent duplicate handler execution.';
  } else {
    message = 'This paid session has already completed, and its response exceeded the configured replay cache limit (maxCacheBytes). Re-execution is blocked to prevent duplicate handler execution.';
  }

  return {
    error: 'Session Response Not Replayable',
    replayable: false,
    reason,
    maxCacheBytes,
    message,
  };
}

function handleInFlightOutcome(res, outcome) {
  if (outcome.type === 'success') {
    res.status(outcome.result.status);
    if (outcome.result.contentType) {
      res.setHeader('Content-Type', outcome.result.contentType);
    }
    res.setHeader('X-CloakPay-Replay', 'concurrent-shared');
    return res.send(outcome.result.body);
  }

  if (outcome.type === 'non_replayable') {
    return res.status(409).json(outcome.payload);
  }

  if (outcome.type === 'status_402') {
    return res.status(402).json(outcome.payload);
  }

  if (outcome.type === 'status_409') {
    return res.status(409).json(outcome.payload);
  }

  if (outcome.type === 'status_410') {
    return res.status(410).json(outcome.payload);
  }

  if (outcome.type === 'status_503') {
    return res.status(503).json(outcome.payload);
  }

  if (outcome.type === 'handler_error' || outcome.type === 'client_disconnect') {
    res.status(outcome.status || 500);
    if (outcome.contentType) {
      res.setHeader('Content-Type', outcome.contentType);
    }
    return res.send(outcome.body);
  }

  return res.status(500).json({ error: 'Concurrent execution failed' });
}
