import './env.mjs';
import {
  MAX_SIDECAR_CLOCK_SKEW_MS,
  PERMITTED_SHIELDED_POOLS,
  SCANNER_READINESS_MAX_AGE_MS,
  resolveMinConfirmations,
  resolveNetwork,
  sanitizeErrorMessage,
  validateSidecarUrlOrigin,
} from './scanner.mjs';

export const DEFAULT_SIDECAR_TIMEOUT_MS = 5000;
export const DEFAULT_SIDECAR_MAX_RESPONSE_BYTES = 64 * 1024; // 64 KiB cap for JSON sidecar responses
export const DEFAULT_SIDECAR_TOKEN_ENV_VAR = 'ZCASH_SCANNER_TOKEN';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const STRICT_ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

// Module-private unforgeable store of health snapshots created strictly by SidecarScannerClient.getStatus().
// Never exposed or writable outside SidecarScannerClient.getStatus().
const verifiedHealthSnapshots = new WeakMap();

/**
 * Read-only internal lookup used by getScannerStatus() to verify a snapshot came from SidecarScannerClient.getStatus().
 * Not exported via package entry point.
 */
export function readVerifiedSidecarHealth(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return verifiedHealthSnapshots.get(snapshot) || null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function redactToken(text, secretToken) {
  let msg = typeof text === 'string' ? text : String(text || '');
  if (secretToken) {
    msg = msg.split(secretToken).join('<redacted-token>');
  }
  msg = msg.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+\b/gi, 'Bearer <redacted-token>');
  return sanitizeErrorMessage(msg);
}

function validateAddressForNetwork(address, network, label = 'merchantAddress') {
  if (typeof address !== 'string' || !address.trim()) {
    throw new Error(`Missing ${label} for Zcash ${network}.`);
  }
  const trimmed = address.trim();
  if (network === 'mainnet' && !trimmed.startsWith('u1')) {
    throw new Error(`Invalid Mainnet ${label}: must start with "u1".`);
  }
  if (network === 'testnet' && !trimmed.startsWith('utest1')) {
    throw new Error(`Invalid Testnet ${label}: must start with "utest1".`);
  }
  return trimmed;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw <= 0) {
      throw new Error('Malformed sidecar health: numeric lastSyncedAt must be a positive integer epoch in milliseconds.');
    }
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
    if (!match) {
      throw new Error('Malformed sidecar health: string lastSyncedAt must be an ISO-8601 timestamp with timezone.');
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const tzSign = match[8];
    const tzHour = tzSign ? Number(match[9]) : 0;
    const tzMin = tzSign ? Number(match[10]) : 0;

    if (
      month < 1 || month > 12 ||
      hour > 23 || minute > 59 || second > 59 ||
      (tzSign && (tzHour > 23 || tzMin > 59))
    ) {
      throw new Error('Malformed sidecar health: lastSyncedAt timestamp contains out-of-range fields.');
    }

    const maxDaysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > maxDaysInMonth) {
      throw new Error('Malformed sidecar health: lastSyncedAt calendar date is invalid.');
    }

    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error('Malformed sidecar health: lastSyncedAt ISO timestamp is invalid.');
    }
    return parsed;
  }
  throw new Error('Malformed sidecar health: missing lastSyncedAt.');
}

async function readResponseTextBounded(res, maxBytes) {
  if (res.headers && typeof res.headers.get === 'function') {
    const rawLen = res.headers.get('content-length');
    if (rawLen !== null && rawLen !== '') {
      const declared = Number(rawLen);
      if (Number.isFinite(declared) && declared > maxBytes) {
        if (res.body && typeof res.body.cancel === 'function') {
          await res.body.cancel().catch(() => { });
        }
        throw new Error(`Scanner sidecar response Content-Length (${declared}) exceeded maxResponseBytes (${maxBytes}).`);
      }
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const byteLen = value.byteLength ?? Buffer.byteLength(value);
          totalBytes += byteLen;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => { });
            throw new Error(`Scanner sidecar response body exceeded maxResponseBytes (${maxBytes}).`);
          }
          chunks.push(Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, byteLen));
        }
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      try {
        reader.releaseLock();
      } catch { }
    }
  }

  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Scanner sidecar response body exceeded maxResponseBytes (${maxBytes}).`);
    }
    return Buffer.from(ab).toString('utf8');
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Scanner sidecar response body exceeded maxResponseBytes (${maxBytes}).`);
    }
    return text;
  }

  throw new Error('Invalid response object from scanner sidecar: unreadable body.');
}

/**
 * Resolves sidecar configuration strictly from options (URL/network/address) and runtime env vars.
 * Bearer tokens are NEVER accepted as literal config options; they are read exclusively from process.env[tokenEnvVar].
 */
export function resolveSidecarConfig(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('Sidecar client options must be an object.');
  }
  if ('token' in options || 'bearerToken' in options || 'authToken' in options) {
    throw new TypeError(
      'Sidecar bearer tokens must not be passed as literal options; configure ZCASH_SCANNER_TOKEN (or tokenEnvVar) in the environment.'
    );
  }

  const network = resolveNetwork(options.network);
  const rawUrl = (options.scannerUrl ?? process.env.ZCASH_SCANNER_URL ?? '').trim();
  const tokenEnvVar = typeof options.tokenEnvVar === 'string' && options.tokenEnvVar.trim()
    ? options.tokenEnvVar.trim()
    : DEFAULT_SIDECAR_TOKEN_ENV_VAR;

  const scannerOrigin = validateSidecarUrlOrigin(rawUrl, { tokenEnvVar });

  const rawAddress = (
    options.merchantAddress ??
    process.env.ZCASH_MERCHANT_ADDRESS ??
    process.env.MERCHANT_ADDRESS ??
    ''
  ).trim();
  const merchantAddress = validateAddressForNetwork(rawAddress, network, 'merchantAddress');

  const minConfirmations = resolveMinConfirmations(network, options.minConfirmations);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SIDECAR_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`Sidecar timeoutMs must be a positive integer, got: ${timeoutMs}`);
  }

  const maxAgeMs = options.maxAgeMs ?? SCANNER_READINESS_MAX_AGE_MS;
  if (!Number.isInteger(maxAgeMs) || maxAgeMs <= 0) {
    throw new TypeError(`Sidecar maxAgeMs must be a positive integer, got: ${maxAgeMs}`);
  }

  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_SIDECAR_MAX_RESPONSE_BYTES;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new TypeError(`Sidecar maxResponseBytes must be a positive integer, got: ${maxResponseBytes}`);
  }

  return {
    scannerUrl: scannerOrigin,
    network,
    merchantAddress,
    minConfirmations,
    timeoutMs,
    maxAgeMs,
    maxResponseBytes,
    tokenEnvVar,
  };
}

/**
 * Strictly validates a sidecar GET /v1/health JSON payload.
 * Rejects missing fields, wrong network/address, non-watchOnly wallets, active syncError,
 * non-positive height, or stale/future sync timestamps.
 */
export function validateSidecarHealthResponse(data, {
  expectedNetwork,
  expectedMerchantAddress,
  maxAgeMs = SCANNER_READINESS_MAX_AGE_MS,
  now = Date.now(),
} = {}) {
  if (!isPlainObject(data)) {
    throw new Error('Malformed sidecar health: response must be a JSON object.');
  }

  const activeNetwork = resolveNetwork(expectedNetwork);
  if (typeof data.network !== 'string' || data.network.trim().toLowerCase() !== activeNetwork) {
    throw new Error(`Sidecar health network mismatch: expected "${activeNetwork}", got "${String(data.network)}".`);
  }

  const expectedAddr = validateAddressForNetwork(expectedMerchantAddress, activeNetwork, 'expectedMerchantAddress');
  const sidecarAddress = validateAddressForNetwork(data.merchantAddress, activeNetwork, 'sidecar merchantAddress');
  if (sidecarAddress !== expectedAddr) {
    throw new Error('Sidecar health merchantAddress mismatch with configured merchant address.');
  }

  if (data.watchOnly !== true) {
    throw new Error('Sidecar health check failed: wallet must be strictly watchOnly=true (spending wallets rejected).');
  }

  if (data.syncError !== null && data.syncError !== undefined && data.syncError !== '') {
    throw new Error(`Sidecar reported sync error: ${sanitizeErrorMessage(String(data.syncError)) || 'sync failed'}.`);
  }

  if (data.ok === false || data.ready === false) {
    throw new Error('Sidecar health reported not ready.');
  }
  if (!('ready' in data) && !('ok' in data)) {
    throw new Error('Malformed sidecar health: missing ready/ok status boolean.');
  }
  if ('ready' in data && typeof data.ready !== 'boolean') {
    throw new Error('Malformed sidecar health: ready must be a boolean.');
  }
  if ('ok' in data && typeof data.ok !== 'boolean') {
    throw new Error('Malformed sidecar health: ok must be a boolean.');
  }

  if (!Number.isInteger(data.currentHeight) || data.currentHeight <= 0) {
    throw new Error('Malformed sidecar health: currentHeight must be a positive integer.');
  }

  const lastSyncedAtMs = parseTimestampMs(data.lastSyncedAt);
  if (lastSyncedAtMs > now + MAX_SIDECAR_CLOCK_SKEW_MS) {
    throw new Error('Malformed sidecar health: lastSyncedAt timestamp exceeds allowed future clock skew.');
  }

  const syncAgeMs = Math.max(0, now - lastSyncedAtMs);
  if (syncAgeMs > maxAgeMs) {
    throw new Error(`Sidecar health is stale (${syncAgeMs}ms old; freshness limit is ${maxAgeMs}ms).`);
  }

  return {
    ready: true,
    network: activeNetwork,
    merchantAddress: sidecarAddress,
    watchOnly: true,
    currentHeight: data.currentHeight,
    lastSyncedAt: data.lastSyncedAt,
    lastSyncedAtMs,
    syncAgeMs,
    stale: false,
    syncError: null,
  };
}

/**
 * Strictly validates a sidecar POST /v1/verify-transfer JSON payload.
 * Never treats echoed/client-supplied values as valid unless every required field matches
 * the expected network, address, memo, amount, shielded pool, height, hash, and confirmations.
 * Never promotes an explicit "confirming" status to "confirmed".
 */
export function validateSidecarTransferResponse(data, {
  expectedMemo,
  expectedZatoshis,
  expectedNetwork,
  expectedMerchantAddress,
  minConfirmations = 1,
} = {}) {
  if (!isPlainObject(data)) {
    throw new Error('Malformed sidecar transfer response: must be a JSON object.');
  }

  const activeNetwork = resolveNetwork(expectedNetwork);
  if (typeof data.network !== 'string' || data.network.trim().toLowerCase() !== activeNetwork) {
    throw new Error(`Sidecar transfer network mismatch: expected "${activeNetwork}", got "${String(data.network)}".`);
  }

  const expectedAddr = validateAddressForNetwork(expectedMerchantAddress, activeNetwork, 'expectedMerchantAddress');
  const sidecarAddress = validateAddressForNetwork(data.merchantAddress, activeNetwork, 'sidecar merchantAddress');
  if (sidecarAddress !== expectedAddr) {
    throw new Error('Sidecar transfer merchantAddress mismatch with configured merchant address.');
  }

  if (data.watchOnly !== true) {
    throw new Error('Sidecar transfer rejected: wallet must be strictly watchOnly=true.');
  }

  if (data.syncError !== null && data.syncError !== undefined && data.syncError !== '') {
    throw new Error(`Sidecar transfer sync error: ${sanitizeErrorMessage(String(data.syncError)) || 'sync failed'}.`);
  }

  if (typeof data.status !== 'string') {
    throw new Error('Malformed sidecar transfer response: missing status.');
  }
  const status = data.status.trim();

  if (status === 'waiting' || status === 'not_found') {
    return null;
  }

  if (status !== 'mempool' && status !== 'confirming' && status !== 'confirmed') {
    throw new Error(`Malformed sidecar transfer status: "${status}".`);
  }

  if (typeof data.txid !== 'string' || !HEX_64_RE.test(data.txid)) {
    throw new Error('Malformed sidecar transfer: txid must be a 64-character hex transaction ID.');
  }

  if (typeof expectedMemo !== 'string' || !expectedMemo || data.memo !== expectedMemo) {
    throw new Error('Sidecar transfer memo does not match expected session memo.');
  }

  if (!Number.isInteger(expectedZatoshis) || expectedZatoshis <= 0 || data.amountZatoshis !== expectedZatoshis) {
    throw new Error('Sidecar transfer amountZatoshis does not match exact challenged amount.');
  }

  const rawPools = Array.isArray(data.pools)
    ? data.pools
    : (Array.isArray(data.poolsReceived) ? data.poolsReceived : null);
  if (!rawPools || rawPools.length === 0 || !rawPools.every((pool) => typeof pool === 'string' && PERMITTED_SHIELDED_POOLS.includes(pool))) {
    throw new Error('Sidecar transfer rejected: pools must contain only permitted shielded pools (Ironwood/Orchard).');
  }

  if (status === 'mempool') {
    if ('confirmations' in data && data.confirmations !== 0) {
      throw new Error('Malformed mempool sidecar transfer: confirmations must be 0.');
    }
    if ('blockHeight' in data && data.blockHeight !== null && data.blockHeight !== undefined && data.blockHeight !== 0) {
      throw new Error('Malformed mempool sidecar transfer: blockHeight must be 0 or null.');
    }
    return {
      txid: data.txid.toLowerCase(),
      amountZatoshis: data.amountZatoshis,
      status: 'mempool',
      confirmations: 0,
      blockHeight: 0,
      blockHash: null,
      currentHeight: Number.isInteger(data.currentHeight) && data.currentHeight > 0 ? data.currentHeight : 0,
      pool: 'Shielded Orchard (Ironwood)',
      pools: [...rawPools],
      memo: data.memo,
      memoMatched: true,
    };
  }

  if (!Number.isInteger(data.blockHeight) || data.blockHeight <= 0) {
    throw new Error('Sidecar transfer rejected: confirmed transfer requires a positive integer blockHeight.');
  }
  if (typeof data.blockHash !== 'string' || !HEX_64_RE.test(data.blockHash)) {
    throw new Error('Sidecar transfer rejected: blockHash must be a valid 64-character hex block hash.');
  }
  if (!Number.isInteger(data.currentHeight) || data.currentHeight < data.blockHeight) {
    throw new Error('Sidecar transfer rejected: currentHeight must be an integer >= blockHeight.');
  }
  if (!Number.isInteger(data.confirmations) || data.confirmations <= 0) {
    throw new Error('Sidecar transfer rejected: confirmations must be a positive integer.');
  }

  const expectedDepth = data.currentHeight - data.blockHeight + 1;
  if (data.confirmations !== expectedDepth) {
    throw new Error(
      `Sidecar transfer rejected: confirmations (${data.confirmations}) inconsistent with chain heights (${expectedDepth}).`
    );
  }

  if (!Number.isInteger(minConfirmations) || minConfirmations < 1) {
    throw new TypeError(`minConfirmations must be a positive integer >= 1, got: ${minConfirmations}`);
  }

  // Never promote an explicit "confirming" status to "confirmed" even if depth reaches minConfirmations
  if (status === 'confirming') {
    return {
      txid: data.txid.toLowerCase(),
      amountZatoshis: data.amountZatoshis,
      status: 'confirming',
      unlocked: false,
      confirmations: data.confirmations,
      requiredConfirmations: minConfirmations,
      blockHeight: data.blockHeight,
      blockHash: data.blockHash.toLowerCase(),
      currentHeight: data.currentHeight,
      pool: 'Shielded Orchard (Ironwood)',
      pools: [...rawPools],
      memo: data.memo,
      memoMatched: true,
    };
  }

  if (data.confirmations < minConfirmations) {
    throw new Error(
      `Under-confirmed sidecar transfer rejected: got ${data.confirmations} confirmation(s), require >= ${minConfirmations}.`
    );
  }

  return {
    txid: data.txid.toLowerCase(),
    amountZatoshis: data.amountZatoshis,
    status: 'confirmed',
    confirmations: data.confirmations,
    blockHeight: data.blockHeight,
    blockHash: data.blockHash.toLowerCase(),
    currentHeight: data.currentHeight,
    pool: 'Shielded Orchard (Ironwood)',
    pools: [...rawPools],
    memo: data.memo,
    memoMatched: true,
  };
}

/**
 * HTTP client interface for a supervised Zcash scanner sidecar daemon.
 * Note: This client is an interface awaiting a real sidecar implementation and
 * does NOT perform local Zcash scanning on its own.
 */
export class SidecarScannerClient {
  constructor(options = {}) {
    this.config = resolveSidecarConfig(options);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Global fetch API is unavailable; provide fetchImpl to SidecarScannerClient.');
    }
    this._inFlightHealth = null;
  }

  _readBearerToken() {
    const raw = process.env[this.config.tokenEnvVar];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed || null;
  }

  async _requestJson(pathname, { method = 'GET', body = null } = {}) {
    validateSidecarUrlOrigin(this.config.scannerUrl, { tokenEnvVar: this.config.tokenEnvVar });
    const token = this._readBearerToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const headers = { Accept: 'application/json' };
      if (body !== null) {
        headers['Content-Type'] = 'application/json';
      }
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const res = await this.fetchImpl(`${this.config.scannerUrl}${pathname}`, {
        method,
        headers,
        redirect: 'error',
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      if (!res || typeof res.ok !== 'boolean') {
        throw new Error('Invalid response object from scanner sidecar.');
      }

      if (res.redirected === true || (typeof res.status === 'number' && res.status >= 300 && res.status < 400)) {
        if (res.body && typeof res.body.cancel === 'function') {
          await res.body.cancel().catch(() => { });
        }
        throw new Error(`Scanner sidecar redirect rejected (HTTP ${res.status || 302}) on ${pathname}.`);
      }

      const rawText = await readResponseTextBounded(res, this.config.maxResponseBytes);
      if (!res.ok) {
        throw new Error(`Scanner sidecar HTTP ${res.status} on ${pathname}`);
      }

      try {
        return rawText ? JSON.parse(rawText) : null;
      } catch {
        throw new Error(`Malformed JSON received from scanner sidecar (${pathname}).`);
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`Scanner sidecar request timed out after ${this.config.timeoutMs}ms (${pathname}).`);
      }
      const clean = redactToken(err?.message || 'Scanner sidecar request failed.', token);
      throw new Error(clean || 'Scanner sidecar unavailable.');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Queries GET /v1/health and returns sanitized readiness metadata.
   * Never throws; fails closed with { ready: false, lastError }.
   */
  async getStatus({ now = Date.now() } = {}) {
    if (this._inFlightHealth) {
      return this._inFlightHealth;
    }

    this._inFlightHealth = (async () => {
      try {
        const data = await this._requestJson('/v1/health', { method: 'GET' });
        const validated = validateSidecarHealthResponse(data, {
          expectedNetwork: this.config.network,
          expectedMerchantAddress: this.config.merchantAddress,
          maxAgeMs: this.config.maxAgeMs,
          now,
        });
        const result = Object.freeze({
          ...validated,
          sidecarConfigured: true,
          lastError: null,
        });
        verifiedHealthSnapshots.set(result, Object.freeze({
          scannerUrl: this.config.scannerUrl,
          ready: true,
          network: validated.network,
          merchantAddress: validated.merchantAddress,
          watchOnly: validated.watchOnly,
          currentHeight: validated.currentHeight,
          lastSyncedAtMs: validated.lastSyncedAtMs,
          syncError: null,
        }));
        return result;
      } catch (err) {
        const token = this._readBearerToken();
        const safeErr = redactToken(err?.message || 'Scanner sidecar health check failed.', token);
        return {
          ready: false,
          sidecarConfigured: true,
          network: this.config.network,
          merchantAddress: this.config.merchantAddress,
          watchOnly: false,
          currentHeight: 0,
          syncAgeMs: null,
          stale: null,
          lastError: safeErr,
        };
      } finally {
        this._inFlightHealth = null;
      }
    })();

    return this._inFlightHealth;
  }

  /**
   * Calls POST /v1/verify-transfer and strictly validates the typed response.
   * Throws sanitized errors on HTTP 5xx/4xx, redirects, oversized bodies, timeouts, invalid JSON, or policy violations.
   */
  async verifyTransfer({
    expectedMemo,
    expectedZatoshis,
    network = this.config.network,
    merchantAddress = this.config.merchantAddress,
    minConfirmations = this.config.minConfirmations,
  } = {}) {
    const reqNetwork = resolveNetwork(network);
    if (reqNetwork !== this.config.network) {
      throw new Error(`Sidecar client configured for "${this.config.network}", cannot verify "${reqNetwork}" transfer.`);
    }

    const expectedAddr = merchantAddress || this.config.merchantAddress;
    if (expectedAddr !== this.config.merchantAddress) {
      throw new Error('Requested merchantAddress conflicts with configured sidecar merchantAddress.');
    }

    const data = await this._requestJson('/v1/verify-transfer', {
      method: 'POST',
      body: {
        expectedMemo,
        expectedZatoshis,
        network: reqNetwork,
        merchantAddress: expectedAddr,
        minConfirmations,
      },
    });

    return validateSidecarTransferResponse(data, {
      expectedMemo,
      expectedZatoshis,
      expectedNetwork: reqNetwork,
      expectedMerchantAddress: expectedAddr,
      minConfirmations,
    });
  }

  /**
   * Returns a verifier callback compatible with cloakPayGate({ verifier }).
   */
  asVerifier() {
    return (args) => this.verifyTransfer(args);
  }
}

export function createSidecarClient(options = {}) {
  return new SidecarScannerClient(options);
}
