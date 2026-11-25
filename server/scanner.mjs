import './env.mjs';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { readVerifiedSidecarHealth } from './sidecar-client.mjs';

export const DEFAULT_TESTNET_LIGHTWALLETD_URL = 'https://testnet.zec.rocks:443';
export const DEFAULT_MAINNET_LIGHTWALLETD_URL = 'https://zec.rocks:443';
export const DEFAULT_TESTNET_MIN_CONFIRMATIONS = 1;
export const DEFAULT_MAINNET_MIN_CONFIRMATIONS = 6;
export const PERMITTED_SHIELDED_POOLS = Object.freeze(['Ironwood', 'Orchard']);
export const MAX_SIDECAR_CLOCK_SKEW_MS = 5000;

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * Validates sidecar base URL origin and transport security policy BEFORE URL normalization.
 * - Rejects whitespace/control chars, embedded credentials, query strings, fragments, and non-root or dot-segment paths.
 * - Permits plain http:// strictly for loopback hosts; non-loopback requires https:// and bearer token.
 */
export function validateSidecarUrlOrigin(rawUrl, { tokenEnvVar = 'ZCASH_SCANNER_TOKEN' } = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new Error('ZCASH_SCANNER_URL is required when sidecar scanner mode is enabled.');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Invalid ZCASH_SCANNER_URL: whitespace and control characters are not permitted.');
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Invalid ZCASH_SCANNER_URL: query strings and fragments are not permitted.');
  }

  const schemeMatch = /^(https?):\/\/(.+)$/i.exec(trimmed);
  if (!schemeMatch) {
    throw new Error('Invalid ZCASH_SCANNER_URL: must be a valid http:// or https:// base origin URL.');
  }
  const authorityAndPath = schemeMatch[2];
  if (authorityAndPath.includes('@')) {
    throw new Error('Invalid ZCASH_SCANNER_URL: embedded URL credentials are not permitted.');
  }
  const slashIdx = authorityAndPath.indexOf('/');
  if (slashIdx !== -1) {
    const rawPath = authorityAndPath.slice(slashIdx);
    // Reject any path beyond a single trailing '/' BEFORE new URL() normalizes '.', '..', or '%2e'
    if (rawPath !== '/') {
      throw new Error('Invalid ZCASH_SCANNER_URL: ambiguous, dot-segment, or non-root paths are not permitted (use origin only, e.g. http://127.0.0.1:4100).');
    }
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid ZCASH_SCANNER_URL: must be a valid http:// or https:// base origin URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid ZCASH_SCANNER_URL protocol: only http:// and https:// are supported.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Invalid ZCASH_SCANNER_URL: must be a clean base origin URL with no credentials, query, fragment, or path.');
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback) {
    if (parsed.protocol !== 'https:') {
      throw new Error('Insecure ZCASH_SCANNER_URL: non-loopback sidecar endpoints must use https://.');
    }
    const token = process.env[tokenEnvVar];
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error(`Non-loopback ZCASH_SCANNER_URL requires a configured bearer token in ${tokenEnvVar}.`);
    }
  }

  return parsed.origin;
}

/**
 * Resolves the minimum required on-chain confirmations for payment acceptance.
 * Defaults to 6 on Mainnet (conservative threshold; does not prove immunity against deep reorgs)
 * and 1 on Testnet.
 */
export function resolveMinConfirmations(networkOverride, explicitValue) {
  const network = resolveNetwork(networkOverride);
  const raw = explicitValue !== undefined
    ? explicitValue
    : process.env.ZCASH_MIN_CONFIRMATIONS;

  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new TypeError(`minConfirmations must be a positive integer >= 1, got: ${raw}`);
    }
    return parsed;
  }

  return network === 'mainnet'
    ? DEFAULT_MAINNET_MIN_CONFIRMATIONS
    : DEFAULT_TESTNET_MIN_CONFIRMATIONS;
}

/**
 * Resolves the active Zcash network ('testnet' or 'mainnet').
 * Invalid values always throw. When ZCASH_NETWORK is unset, defaults to 'testnet'
 * only in local development/test environments (NODE_ENV unset, 'development', or 'test');
 * in production or any other NODE_ENV, an explicit ZCASH_NETWORK setting is required.
 */
export function resolveNetwork(networkOverride) {
  if (networkOverride !== undefined && networkOverride !== null) {
    if (typeof networkOverride !== 'string') {
      throw new Error(`Invalid Zcash network: "${String(networkOverride)}". Supported values are "testnet" and "mainnet".`);
    }
    const normalized = networkOverride.trim().toLowerCase();
    if (normalized === 'mainnet' || normalized === 'testnet') {
      return normalized;
    }
    throw new Error(`Invalid Zcash network: "${normalized}". Supported values are "testnet" and "mainnet".`);
  }

  const envNetwork = process.env.ZCASH_NETWORK;
  if (envNetwork !== undefined) {
    const normalized = String(envNetwork).trim().toLowerCase();
    if (normalized === 'mainnet' || normalized === 'testnet') {
      return normalized;
    }
    throw new Error(`Invalid ZCASH_NETWORK: "${normalized}". Supported values are "testnet" and "mainnet".`);
  }

  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error(
      `ZCASH_NETWORK must be explicitly set to "mainnet" or "testnet" when NODE_ENV="${process.env.NODE_ENV}".`
    );
  }

  return 'testnet';
}

/**
 * Expands leading tilde (~) in file paths to the user's home directory.
 */
export function expandTilde(filePath) {
  if (!filePath || typeof filePath !== 'string') return filePath;
  if (filePath === '~') {
    return os.homedir();
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolves the configured read-only Unified Full Viewing Key (UFVK), if set.
 */
export function resolveUfvk() {
  const raw = process.env.ZCASH_UFVK || process.env.MERCHANT_UFVK || '';
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Validates that a UFVK matches the active Zcash network without revealing the key material.
 */
export function validateUfvk(ufvk, networkOverride) {
  if (typeof ufvk !== 'string' || !ufvk.trim()) {
    return { ok: false, error: 'UFVK must be a non-empty string.' };
  }

  const trimmed = ufvk.trim();
  const network = resolveNetwork(networkOverride);

  if (network === 'mainnet') {
    if (!trimmed.startsWith('uview1')) {
      return {
        ok: false,
        error: 'Invalid Zcash Mainnet UFVK: read-only viewing key must start with "uview1". Testnet keys and spending keys are not accepted.',
      };
    }
    return { ok: true, network };
  }

  if (!trimmed.startsWith('uviewtest1')) {
    return {
      ok: false,
      error: 'Invalid Zcash Testnet UFVK: read-only viewing key must start with "uviewtest1". Mainnet keys and spending keys are not accepted.',
    };
  }

  return { ok: true, network };
}

/**
 * Resolves the Zingo CLI binary path.
 * Priority:
 * 1. ZINGO_CLI_PATH or ZINGO_CLI environment variable override.
 * 2. zingo-cli found on system PATH.
 * 3. Default user Cargo binary path: ~/.cargo/bin/zingo-cli.
 * 4. Fallback command name 'zingo-cli'.
 */
export function resolveZingoCli() {
  const customPath = process.env.ZINGO_CLI_PATH || process.env.ZINGO_CLI;
  if (customPath) {
    const resolved = path.resolve(expandTilde(customPath));
    return {
      path: resolved,
      exists: fs.existsSync(resolved),
      isExplicit: true,
    };
  }

  // Check system PATH
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, 'zingo-cli');
    try {
      if (fs.existsSync(candidate)) {
        return {
          path: candidate,
          exists: true,
          isExplicit: false,
        };
      }
    } catch {
      // Ignore directory access permission errors
    }
  }

  // Check ~/.cargo/bin/zingo-cli
  const cargoPath = path.join(os.homedir(), '.cargo', 'bin', 'zingo-cli');
  if (fs.existsSync(cargoPath)) {
    return {
      path: cargoPath,
      exists: true,
      isExplicit: false,
    };
  }

  return {
    path: 'zingo-cli',
    exists: false,
    isExplicit: false,
  };
}

/**
 * Resolves the merchant watch-only wallet data directory.
 * Priority:
 * 1. MERCHANT_DATA_DIR environment variable (supports ~ expansion).
 * 2. User-local default: ~/.cache/cp_merchant_watch (testnet) or ~/.cache/cp_merchant_watch_mainnet (mainnet).
 */
export function resolveMerchantDataDir(networkOverride) {
  if (process.env.MERCHANT_DATA_DIR) {
    const resolved = path.resolve(expandTilde(process.env.MERCHANT_DATA_DIR));
    return {
      path: resolved,
      exists: fs.existsSync(resolved),
      isExplicit: true,
    };
  }

  const network = resolveNetwork(networkOverride);
  const baseCache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const folderName = network === 'mainnet' ? 'cp_merchant_watch_mainnet' : 'cp_merchant_watch';
  const defaultDir = path.join(baseCache, folderName);
  return {
    path: defaultDir,
    exists: fs.existsSync(defaultDir),
    isExplicit: false,
  };
}

/**
 * Resolves the lightwalletd indexer endpoint.
 * Priority: ZCASH_LIGHTWALLETD_URL > ZINGO_SERVER > LIGHTWALLETD_SERVER > network default.
 */
export function resolveZingoServer(networkOverride) {
  const explicit = process.env.ZCASH_LIGHTWALLETD_URL || process.env.ZINGO_SERVER || process.env.LIGHTWALLETD_SERVER;
  if (explicit) {
    return explicit.trim();
  }
  const network = resolveNetwork(networkOverride);
  return network === 'mainnet'
    ? DEFAULT_MAINNET_LIGHTWALLETD_URL
    : DEFAULT_TESTNET_LIGHTWALLETD_URL;
}

/**
 * Resolves the optional preload library (e.g. ipv4_only.so).
 * Only configured and injected when explicitly specified and the file actually exists.
 */
export function resolvePreloadLibrary() {
  const configuredPath = process.env.ZINGO_PRELOAD || process.env.LD_PRELOAD_PATH;
  if (!configuredPath) {
    return {
      configured: false,
      usable: false,
      path: null,
    };
  }

  const resolved = path.resolve(expandTilde(configuredPath));
  const exists = fs.existsSync(resolved);
  return {
    configured: true,
    usable: exists,
    path: resolved,
  };
}

/**
 * Builds the isolated execution environment for the Zingo child process.
 * Guarantees that any host-inherited LD_PRELOAD or sensitive key env vars are stripped.
 */
export function buildSpawnEnvironment(preload = resolvePreloadLibrary()) {
  const spawnEnv = { ...process.env };
  delete spawnEnv.LD_PRELOAD;
  delete spawnEnv.ZINGO_SEED;
  delete spawnEnv.ZCASH_UFVK;
  delete spawnEnv.MERCHANT_UFVK;
  if (preload && preload.configured && preload.usable && preload.path) {
    spawnEnv.LD_PRELOAD = preload.path;
  }
  return spawnEnv;
}

/**
 * Strips usernames, home directories, filesystem paths, UFVKs, and private keys
 * from client-facing error strings.
 */
export function sanitizeErrorMessage(msg) {
  if (!msg || typeof msg !== 'string') return null;
  const username = os.userInfo?.()?.username;
  const homeDir = os.homedir?.();

  let sanitized = msg;

  // Redact any configured sensitive environment values if accidentally echoed
  for (const secretKey of [
    'ZCASH_UFVK',
    'MERCHANT_UFVK',
    'ZINGO_SEED',
    'TURSO_AUTH_TOKEN',
    'TURSO_DATABASE_URL',
    'ZCASH_SCANNER_TOKEN',
  ]) {
    const secretVal = process.env[secretKey];
    if (secretVal && secretVal.trim()) {
      sanitized = sanitized.replaceAll(secretVal.trim(), '<redacted>');
    }
  }

  // Redact Zcash viewing keys, spending keys, and remote database URLs/tokens by prefix
  sanitized = sanitized
    .replace(/\buviewtest1[0-9a-zA-Z]+\b/g, '<redacted-ufvk>')
    .replace(/\buview1[0-9a-zA-Z]+\b/g, '<redacted-ufvk>')
    .replace(/\bzxviews[0-9a-zA-Z]+\b/g, '<redacted-viewing-key>')
    .replace(/\bsecret-extended-key-[0-9a-zA-Z]+\b/g, '<redacted-spending-key>')
    .replace(/\blibsql:\/\/[^\s'"]+/gi, '<redacted-db-url>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted-token>');

  if (homeDir) {
    sanitized = sanitized.replaceAll(homeDir, '~');
  }
  if (username) {
    sanitized = sanitized.replaceAll(username, '<user>');
  }
  // Strip Unix absolute paths like /home/..., /usr/..., /tmp/...
  sanitized = sanitized.replace(/(?:\/[a-zA-Z0-9_\-.]+){2,}/g, '<path>');
  return sanitized;
}

/**
 * Validates static scanner prerequisites (network setting, UFVK format if present,
 * server URL consistency, CLI binary presence, and wallet-file presence).
 *
 * IMPORTANT: Prerequisite checks are NOT live readiness and do NOT prove that an
 * existing zingo-wallet.dat belongs to the configured network or that the configured
 * merchant address derives from ZCASH_UFVK or the wallet file. Installed Zingo CLI
 * (0.1.1) provides no standalone read-only command to verify a wallet file's internal
 * network without loading the wallet.
 *
 * Never exposes local filesystem paths, host usernames, seeds, viewing keys, or wallet secrets.
 */
export function verifyScannerPrerequisites(networkOverride, options = {}) {
  let network;
  try {
    network = resolveNetwork(networkOverride);
  } catch (err) {
    return {
      ok: false,
      error: sanitizeErrorMessage(err.message) || 'Invalid Zcash network configuration.',
    };
  }

  const ufvk = resolveUfvk();
  if (ufvk) {
    const ufvkCheck = validateUfvk(ufvk, network);
    if (!ufvkCheck.ok) {
      return {
        ok: false,
        error: ufvkCheck.error,
      };
    }
  }

  const serverUrl = resolveZingoServer(network);
  if (!serverUrl || !/^https?:\/\//i.test(serverUrl)) {
    return {
      ok: false,
      error: 'Invalid lightwalletd server URL. Expected an http(s):// endpoint.',
    };
  }
  if (network === 'mainnet' && /testnet|regtest/i.test(serverUrl)) {
    return {
      ok: false,
      error: 'Inconsistent Mainnet scanner configuration: lightwalletd endpoint cannot target a testnet or regtest server.',
    };
  }
  if (
    network === 'testnet' &&
    (serverUrl === DEFAULT_MAINNET_LIGHTWALLETD_URL || (/zec\.rocks/i.test(serverUrl) && !/testnet/i.test(serverUrl)))
  ) {
    return {
      ok: false,
      error: 'Inconsistent Testnet scanner configuration: lightwalletd endpoint cannot target a Mainnet server.',
    };
  }

  const dataDir = resolveMerchantDataDir(network);
  const dataDirBase = path.basename(dataDir.path);
  if (
    network === 'mainnet' &&
    (dataDirBase === 'cp_merchant_watch' || /(?:^|[\/_-])(testnet|regtest)(?:$|[\/_-])/i.test(dataDir.path))
  ) {
    return {
      ok: false,
      error: 'Inconsistent Mainnet configuration: merchant wallet directory appears to target a non-Mainnet wallet.',
    };
  }
  if (
    network === 'testnet' &&
    (dataDirBase === 'cp_merchant_watch_mainnet' || /(?:^|[\/_-])mainnet(?:$|[\/_-])/i.test(dataDir.path))
  ) {
    return {
      ok: false,
      error: 'Inconsistent Testnet configuration: merchant wallet directory appears to target a Mainnet wallet.',
    };
  }

  if (network === 'mainnet') {
    const merchantAddress = (
      options.merchantAddress ??
      process.env.ZCASH_MERCHANT_ADDRESS ??
      process.env.MERCHANT_ADDRESS ??
      ''
    ).trim();

    if (!merchantAddress) {
      return {
        ok: false,
        error: 'Mainnet configuration error: ZCASH_MERCHANT_ADDRESS (starting with "u1") is required on Mainnet.',
      };
    }
    if (!merchantAddress.startsWith('u1')) {
      return {
        ok: false,
        error: 'Inconsistent Mainnet configuration: merchant address must start with "u1" (Testnet and transparent addresses are rejected).',
      };
    }
  }

  const sidecarUrl = (options.scannerUrl ?? process.env.ZCASH_SCANNER_URL ?? '').trim();
  const useSidecar = Boolean(options.useSidecar || sidecarUrl);

  if (useSidecar) {
    try {
      validateSidecarUrlOrigin(sidecarUrl, {
        tokenEnvVar: options.tokenEnvVar || 'ZCASH_SCANNER_TOKEN',
      });
    } catch (urlErr) {
      return {
        ok: false,
        error: sanitizeErrorMessage(urlErr.message) || 'Invalid ZCASH_SCANNER_URL configuration.',
      };
    }

    const expectedAddress = (
      options.merchantAddress ??
      process.env.ZCASH_MERCHANT_ADDRESS ??
      process.env.MERCHANT_ADDRESS ??
      ''
    ).trim();
    if (!expectedAddress) {
      return {
        ok: false,
        error: `Configuration error: ZCASH_MERCHANT_ADDRESS is required for Zcash ${network} sidecar mode.`,
      };
    }
    if (network === 'mainnet' && !expectedAddress.startsWith('u1')) {
      return {
        ok: false,
        error: 'Inconsistent Mainnet configuration: merchant address must start with "u1" (Testnet and transparent addresses are rejected).',
      };
    }
    if (network === 'testnet' && !expectedAddress.startsWith('utest1')) {
      return {
        ok: false,
        error: 'Inconsistent Testnet configuration: merchant address must start with "utest1".',
      };
    }

    return {
      ok: true,
      mode: 'sidecar',
      prerequisitesOnly: true,
      liveVerificationAvailable: false,
      walletNetworkVerified: false,
      addressMatchesUfvkVerified: false,
      limitations: [
        'Sidecar URL and origin checks do not prove live /v1/health readiness; awaiting live sidecar /v1/health response.',
      ],
    };
  }

  const cli = resolveZingoCli();
  if (!cli.exists) {
    return {
      ok: false,
      error: 'Zingo CLI executable not found. Install zingo-cli on your PATH or set ZINGO_CLI_PATH in your environment or .env file.',
      internalDetail: `Executable not found at "${cli.path}"`,
    };
  }

  const walletDataFile = path.join(dataDir.path, 'zingo-wallet.dat');
  const hasWalletFile = dataDir.exists && fs.existsSync(walletDataFile);

  if (!hasWalletFile) {
    if (ufvk) {
      return {
        ok: false,
        error: 'Watch-only wallet file (zingo-wallet.dat) is not initialized. Zingo CLI does not support non-argv UFVK input; initialize zingo-wallet.dat offline in MERCHANT_DATA_DIR instead of passing UFVK via process arguments.',
      };
    }

    if (!dataDir.exists) {
      return {
        ok: false,
        error: 'Merchant watch-only wallet directory not found. Set MERCHANT_DATA_DIR in your environment or .env to a directory containing an initialized watch-only zingo-wallet.dat.',
        internalDetail: `Directory not found at "${dataDir.path}"`,
      };
    }

    return {
      ok: false,
      error: 'Merchant wallet data file (zingo-wallet.dat) not found. Initialize the watch-only wallet in MERCHANT_DATA_DIR before starting the scanner.',
      internalDetail: `Data file not found at "${walletDataFile}"`,
    };
  }

  const preload = resolvePreloadLibrary();
  if (preload.configured && !preload.usable) {
    return {
      ok: true,
      warning: 'Configured ZINGO_PRELOAD library does not exist. Running without LD_PRELOAD.',
      internalDetail: `Preload library not found at "${preload.path}"`,
    };
  }

  return {
    ok: true,
    prerequisitesOnly: true,
    liveVerificationAvailable: false,
    walletNetworkVerified: false,
    addressMatchesUfvkVerified: false,
    limitations: [
      'Config, CLI, and wallet-file checks do not establish live scanner readiness.',
      'Live interactive 20-second zingo-cli verification is disabled because it cannot safely await sync completion or recover from mid-write kills.',
      'Installed zingo-cli has no standalone read-only command to prove zingo-wallet.dat network or UFVK-to-address ownership without loading the wallet.',
    ],
  };
}

// In-flight scan promise coalescing and short-lived caching
let inFlightQueryPromise = null;
let lastScanResult = null;
let lastScanTimestamp = 0;
let lastScanNetwork = null;
let lastScanError = null;
const CACHE_TTL_MS = 2500; // Reuse scan result if younger than 2.5s to prevent wallet lock contention
export const SCANNER_READINESS_MAX_AGE_MS = 30000; // Maximum age (30s) before a cached scan is considered stale

/**
 * Test-only state helper for unit testing readiness transitions without touching real wallets.
 * @private
 */
export function _setScannerStateForTests(patch = {}) {
  if ('inFlightQueryPromise' in patch) inFlightQueryPromise = patch.inFlightQueryPromise;
  if ('lastScanResult' in patch) lastScanResult = patch.lastScanResult;
  if ('lastScanTimestamp' in patch) lastScanTimestamp = patch.lastScanTimestamp;
  if ('lastScanNetwork' in patch) lastScanNetwork = patch.lastScanNetwork;
  if ('lastScanError' in patch) lastScanError = patch.lastScanError;
}

/**
 * Resets scanner singleton state for unit tests.
 * @private
 */
export function _resetScannerStateForTests() {
  inFlightQueryPromise = null;
  lastScanResult = null;
  lastScanTimestamp = 0;
  lastScanNetwork = null;
  lastScanError = null;
}

/**
 * Returns current sanitized readiness status of the watch-only scanner.
 *
 * Readiness contract:
 * - ready is true ONLY when static prerequisites pass, no refresh is in flight,
 *   no refresh error is active, and the last successful scan matches the explicitly
 *   selected network within freshnessLimitMs (default SCANNER_READINESS_MAX_AGE_MS = 30s).
 * - Reports ready: false before the first scan, during a refresh, after a refresh error,
 *   when the cached scan is stale, or when the last scan was for a different network.
 * - Strictly read-only (does not mutate wallet files or spawn background scans) and
 *   conceals local filesystem paths, host usernames, and viewing keys.
 */
export function getScannerStatus(networkOverride, options = {}) {
  let network = 'invalid';
  let networkError = null;
  try {
    network = resolveNetwork(networkOverride);
  } catch (err) {
    networkError = sanitizeErrorMessage(err.message) || 'Invalid Zcash network configuration.';
  }

  const maxAgeMs = Number.isInteger(options.maxAgeMs) && options.maxAgeMs > 0
    ? options.maxAgeMs
    : SCANNER_READINESS_MAX_AGE_MS;
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const sidecarUrl = (options.scannerUrl ?? process.env.ZCASH_SCANNER_URL ?? '').trim();
  const sidecarStatus = options.sidecarStatus && typeof options.sidecarStatus === 'object'
    ? options.sidecarStatus
    : null;
  const liveVerificationEnabled = options.liveVerificationEnabled === true;

  const prereq = verifyScannerPrerequisites(networkOverride, options);

  if (sidecarStatus || sidecarUrl) {
    const expectedAddress = (
      options.merchantAddress ??
      process.env.ZCASH_MERCHANT_ADDRESS ??
      process.env.MERCHANT_ADDRESS ??
      ''
    ).trim();

    let expectedOrigin = null;
    if (sidecarUrl) {
      try {
        expectedOrigin = validateSidecarUrlOrigin(sidecarUrl, {
          tokenEnvVar: options.tokenEnvVar || 'ZCASH_SCANNER_TOKEN',
        });
      } catch {
        expectedOrigin = null;
      }
    }

    const verifiedMeta = sidecarStatus ? readVerifiedSidecarHealth(sidecarStatus) : null;

    let sidecarValidationError = null;
    let computedAgeMs = null;
    let isStale = null;

    if (!sidecarStatus) {
      sidecarValidationError = 'Scanner sidecar configured via ZCASH_SCANNER_URL, awaiting live /v1/health check.';
    } else if (!verifiedMeta) {
      sidecarValidationError = sidecarStatus.lastError
        ? sanitizeErrorMessage(String(sidecarStatus.lastError))
        : 'Sidecar health object was not issued by SidecarScannerClient.getStatus() (unverified or copied snapshot rejected).';
    } else if (expectedOrigin && verifiedMeta.scannerUrl !== expectedOrigin) {
      sidecarValidationError = 'Sidecar health snapshot originated from a different scanner endpoint than configured.';
    } else if (verifiedMeta.syncError) {
      sidecarValidationError = sanitizeErrorMessage(String(verifiedMeta.syncError));
    } else if (verifiedMeta.ready !== true) {
      sidecarValidationError = 'Scanner sidecar reported not ready.';
    } else if (verifiedMeta.watchOnly !== true) {
      sidecarValidationError = 'Sidecar wallet must strictly report watchOnly=true.';
    } else if (typeof verifiedMeta.network !== 'string' || verifiedMeta.network.trim().toLowerCase() !== network) {
      sidecarValidationError = `Sidecar network mismatch: expected "${network}", got "${String(verifiedMeta.network)}".`;
    } else if (!Number.isInteger(verifiedMeta.currentHeight) || verifiedMeta.currentHeight <= 0) {
      sidecarValidationError = 'Sidecar health invalid: currentHeight must be a positive integer.';
    } else if (typeof verifiedMeta.merchantAddress !== 'string' || !verifiedMeta.merchantAddress.trim()) {
      sidecarValidationError = 'Sidecar health invalid: missing merchantAddress.';
    } else if (
      (network === 'mainnet' && !verifiedMeta.merchantAddress.trim().startsWith('u1')) ||
      (network === 'testnet' && !verifiedMeta.merchantAddress.trim().startsWith('utest1'))
    ) {
      sidecarValidationError = `Sidecar merchantAddress does not match Zcash ${network} format.`;
    } else if (expectedAddress && verifiedMeta.merchantAddress.trim() !== expectedAddress) {
      sidecarValidationError = 'Sidecar health merchantAddress does not match configured merchant address.';
    } else if (!Number.isInteger(verifiedMeta.lastSyncedAtMs) || verifiedMeta.lastSyncedAtMs <= 0) {
      sidecarValidationError = 'Sidecar health invalid: missing positive lastSyncedAtMs timestamp.';
    } else if (verifiedMeta.lastSyncedAtMs > now + MAX_SIDECAR_CLOCK_SKEW_MS) {
      sidecarValidationError = 'Sidecar health invalid: lastSyncedAt timestamp exceeds clock skew tolerance.';
    } else {
      computedAgeMs = Math.max(0, now - verifiedMeta.lastSyncedAtMs);
      if (computedAgeMs > maxAgeMs) {
        isStale = true;
        sidecarValidationError = `Sidecar health is stale (${computedAgeMs}ms old; freshness limit is ${maxAgeMs}ms).`;
      } else {
        isStale = false;
      }
    }

    const sidecarReady = Boolean(
      !networkError &&
      prereq.ok &&
      verifiedMeta &&
      !sidecarValidationError
    );

    const activeSidecarError = networkError
      || (!prereq.ok ? sanitizeErrorMessage(prereq.error) : null)
      || sidecarValidationError;

    return {
      ready: sidecarReady,
      mode: 'sidecar',
      sidecarConfigured: Boolean(sidecarUrl || sidecarStatus?.sidecarConfigured),
      liveVerificationEnabled: sidecarReady,
      prerequisitesOk: prereq.ok,
      currentHeight: sidecarReady ? verifiedMeta.currentHeight : 0,
      transfersCount: 0,
      lastScanAgeMs: computedAgeMs,
      lastScanNetwork: verifiedMeta ? verifiedMeta.network : null,
      freshnessLimitMs: maxAgeMs,
      stale: isStale,
      inFlight: false,
      lastError: sidecarReady ? null : activeSidecarError,
      verificationNotes: {
        sidecarHealthChecked: sidecarReady,
        walletNetworkVerified: false,
        addressMatchesUfvkVerified: false,
        watchOnlyReported: Boolean(sidecarReady && verifiedMeta?.watchOnly === true),
        liveCliScannerDisabled: true,
        note: sidecarReady
          ? 'Readiness backed by unforgeable, fresh SidecarScannerClient /v1/health snapshot (does not independently verify local zingo-wallet.dat UFVK derivation).'
          : 'Sidecar client is awaiting an unforgeable, healthy, fresh, watchOnly /v1/health response matching the configured sidecar endpoint, network, and merchant address.',
      },
      config: {
        network,
        server: null,
        sidecarConfigured: Boolean(sidecarUrl || sidecarStatus?.sidecarConfigured),
        cliAvailable: false,
        walletInitialized: false,
        ufvkConfigured: false,
        hasPreload: false,
      },
    };
  }

  const inFlight = inFlightQueryPromise !== null;
  const hasScan = lastScanResult !== null && lastScanTimestamp > 0;
  const lastScanAgeMs = hasScan ? Math.max(0, now - lastScanTimestamp) : null;
  const isFresh = hasScan && lastScanAgeMs <= maxAgeMs;
  const matchesNetwork =
    network !== 'invalid' &&
    lastScanNetwork === network &&
    lastScanResult?.network === network;

  const isHealthy = Boolean(
    liveVerificationEnabled &&
    prereq.ok &&
    hasScan &&
    isFresh &&
    matchesNetwork &&
    !lastScanError &&
    !inFlight
  );

  let activeError = null;
  if (networkError) {
    activeError = networkError;
  } else if (!prereq.ok) {
    activeError = sanitizeErrorMessage(prereq.error);
  } else if (lastScanError) {
    activeError = sanitizeErrorMessage(lastScanError.message);
  } else if (!liveVerificationEnabled) {
    activeError = 'Live interactive zingo-cli payment verification is disabled: 20-second interactive scans cannot safely await sync completion or recover from mid-write termination.';
  } else if (hasScan && !matchesNetwork) {
    activeError = `Last successful scan was for "${lastScanNetwork || 'unknown'}", not "${network}".`;
  } else if (hasScan && !isFresh) {
    activeError = `Last successful scan is stale (${lastScanAgeMs}ms old; freshness limit is ${maxAgeMs}ms).`;
  }

  const cli = resolveZingoCli();
  const dataDir = network === 'invalid' ? { path: '', exists: false } : resolveMerchantDataDir(network);
  const preload = resolvePreloadLibrary();
  const walletFile = dataDir.path ? path.join(dataDir.path, 'zingo-wallet.dat') : '';
  const ufvk = resolveUfvk();

  return {
    ready: isHealthy,
    liveVerificationEnabled,
    prerequisitesOk: prereq.ok,
    currentHeight: isHealthy && lastScanResult ? lastScanResult.currentHeight : 0,
    transfersCount: isHealthy && lastScanResult ? lastScanResult.valueTransfers.length : 0,
    lastScanAgeMs,
    lastScanNetwork,
    freshnessLimitMs: maxAgeMs,
    stale: hasScan ? !isFresh : null,
    inFlight,
    lastError: activeError,
    verificationNotes: {
      walletNetworkVerified: false,
      addressMatchesUfvkVerified: false,
      liveCliScannerDisabled: !liveVerificationEnabled,
      note: 'zingo-cli provides no standalone read-only command to verify wallet file network or UFVK-to-address match without loading the wallet; unsafe 20s interactive SIGKILL scanning is disabled.',
    },
    config: {
      network,
      server: network === 'invalid' ? null : resolveZingoServer(network),
      cliAvailable: cli.exists,
      walletInitialized: walletFile ? fs.existsSync(walletFile) : false,
      ufvkConfigured: Boolean(ufvk),
      hasPreload: preload.usable,
    },
  };
}

/**
 * Builds the exact Zingo CLI process arguments.
 * Never includes viewing keys (--viewkey), seeds (--seed), or secret key material in argv.
 */
export function buildScanArgs({ network, serverUrl, dataDirPath }) {
  const validNetwork = resolveNetwork(network);
  return [
    '--chain', validNetwork,
    '--server', serverUrl,
    '--data-dir', dataDirPath,
  ];
}

/**
 * Parses Zingo CLI stdout strictly and fails closed on missing, truncated, or malformed output.
 * Never falls back to an empty transfer list or zero height on parse failure.
 */
export function parseScannerOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    throw new Error('Malformed scanner output: empty stdout.');
  }

  const transfersMatch = stdout.match(/\{[\s\S]*?"value_transfers"\s*:\s*\[[\s\S]*?\n\}/);
  if (!transfersMatch) {
    throw new Error('Malformed scanner output: missing value_transfers JSON block.');
  }

  let parsedTransfers;
  try {
    parsedTransfers = JSON.parse(transfersMatch[0]);
  } catch (err) {
    throw new Error(`Malformed scanner output: invalid value_transfers JSON (${sanitizeErrorMessage(err.message)}).`);
  }

  if (!parsedTransfers || !Array.isArray(parsedTransfers.value_transfers)) {
    throw new Error('Malformed scanner output: value_transfers must be an array.');
  }

  const heightMatch = stdout.match(/\{\s*"height"\s*:\s*(\d+)\s*\}/);
  if (!heightMatch) {
    throw new Error('Malformed scanner output: missing chain height JSON block.');
  }

  const currentHeight = Number.parseInt(heightMatch[1], 10);
  if (!Number.isInteger(currentHeight) || currentHeight <= 0) {
    throw new Error('Malformed scanner output: invalid chain height.');
  }

  return {
    valueTransfers: parsedTransfers.value_transfers,
    currentHeight,
  };
}

/**
 * Disabled unsafe interactive Zingo CLI session runner.
 * Fails closed without spawning interactive processes or killing active wallet writes via SIGKILL.
 */
function executeScanSession(networkOverride, options = {}) {
  const prereq = verifyScannerPrerequisites(networkOverride, options);
  if (!prereq.ok) {
    if (prereq.internalDetail) {
      console.warn(`[Scanner Prerequisite Warning] ${prereq.internalDetail}`);
    }
    return Promise.reject(new Error(sanitizeErrorMessage(prereq.error) || 'Scanner prerequisites not met'));
  }

  return Promise.reject(
    new Error(
      'Live interactive zingo-cli payment verification is disabled: 20-second interactive scans cannot reliably await sync completion or safely recover from mid-write termination.'
    )
  );
}

/**
 * Queries the merchant watch-only wallet on Zcash Testnet or Mainnet with single-flight deduplication.
 * If a scan is already running, subsequent callers await the same in-flight Promise.
 * If a result was obtained within CACHE_TTL_MS for the same network, it is returned immediately.
 */
export async function queryMerchantWallet({ force = false, network, merchantAddress } = {}) {
  const activeNetwork = resolveNetwork(network);
  const now = Date.now();

  if (!force && !lastScanError && lastScanResult && lastScanNetwork === activeNetwork && (now - lastScanTimestamp) < CACHE_TTL_MS) {
    return lastScanResult;
  }

  if (inFlightQueryPromise) {
    return inFlightQueryPromise;
  }

  inFlightQueryPromise = executeScanSession(activeNetwork, { merchantAddress })
    .then((result) => {
      lastScanResult = result;
      lastScanTimestamp = Date.now();
      lastScanNetwork = activeNetwork;
      lastScanError = null;
      return result;
    })
    .catch((err) => {
      lastScanError = err;
      throw err;
    })
    .finally(() => {
      inFlightQueryPromise = null;
    });

  return inFlightQueryPromise;
}

/**
 * Explicit check for scanner readiness used by health endpoints and server startup.
 */
export async function checkScannerReadiness(networkOverride) {
  const prereq = verifyScannerPrerequisites(networkOverride);
  if (!prereq.ok) {
    return {
      ready: false,
      currentHeight: 0,
      transfersCount: 0,
      lastError: sanitizeErrorMessage(prereq.error),
    };
  }

  try {
    const res = await queryMerchantWallet({ force: true, network: networkOverride });
    return {
      ready: true,
      currentHeight: res.currentHeight,
      transfersCount: res.valueTransfers.length,
      lastError: null,
    };
  } catch (err) {
    return {
      ready: false,
      currentHeight: 0,
      transfersCount: 0,
      lastError: sanitizeErrorMessage(err.message),
    };
  }
}

/**
 * Matches a single wallet transfer against strict CloakPay shielded payment rules.
 * Enforces:
 * - received transfer with exact expectedZatoshis
 * - ALL pools_received belong to permitted shielded pools (Ironwood / Orchard) — rejects mixed transparent/sapling totals
 * - exact expectedMemo match
 * - for confirmed transfers, strictly requires valid positive blockheight <= currentHeight (never treats missing/0 height as confirmed)
 */
export function matchShieldedTransfer(transfer, { expectedMemo, expectedZatoshis, currentHeight }) {
  if (!transfer || transfer.kind !== 'received') return null;

  if (transfer.value !== expectedZatoshis) return null;

  const pools = Array.isArray(transfer.pools_received) ? transfer.pools_received : [];
  if (pools.length === 0 || !pools.every((pool) => PERMITTED_SHIELDED_POOLS.includes(pool))) {
    return null;
  }

  const memos = Array.isArray(transfer.memos) ? transfer.memos : [];
  if (!memos.some((m) => m === expectedMemo)) {
    return null;
  }

  if (transfer.status === 'mempool') {
    return {
      txid: transfer.txid,
      amountZatoshis: transfer.value,
      status: 'mempool',
      confirmations: 0,
      blockHeight: 0,
      currentHeight,
      pool: 'Shielded Orchard (Ironwood)',
      memo: expectedMemo,
      memoMatched: true,
      datetime: transfer.datetime,
    };
  }

  if (transfer.status === 'confirmed') {
    const blockHeight = transfer.blockheight;
    if (!Number.isInteger(blockHeight) || blockHeight <= 0) {
      return null;
    }
    if (!Number.isInteger(currentHeight) || currentHeight < blockHeight) {
      return null;
    }

    const confirmations = currentHeight - blockHeight + 1;
    return {
      txid: transfer.txid,
      amountZatoshis: transfer.value,
      status: 'confirmed',
      confirmations,
      blockHeight,
      currentHeight,
      pool: 'Shielded Orchard (Ironwood)',
      memo: expectedMemo,
      memoMatched: true,
      datetime: transfer.datetime,
    };
  }

  return null;
}

/**
 * Searches the merchant watch-only wallet for a specific payment note using matchShieldedTransfer().
 */
export async function scanForPayment({ expectedMemo, expectedZatoshis, network, merchantAddress }) {
  const { valueTransfers, currentHeight } = await queryMerchantWallet({ network, merchantAddress });

  for (const transfer of valueTransfers) {
    const match = matchShieldedTransfer(transfer, {
      expectedMemo,
      expectedZatoshis,
      currentHeight,
    });
    if (match) {
      return match;
    }
  }

  return null;
}
