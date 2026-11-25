import http from 'node:http';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { createClient } from '@libsql/client';
import {
  DEFAULT_CACHE_RETENTION_MS,
  DEFAULT_EXECUTION_LEASE_MS,
  DEFAULT_MAINNET_LIGHTWALLETD_URL,
  DEFAULT_MAINNET_MIN_CONFIRMATIONS,
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_TESTNET_LIGHTWALLETD_URL,
  DEFAULT_TESTNET_MIN_CONFIRMATIONS,
  DEFAULT_TESTNET_MERCHANT_ADDRESS,
  MemorySessionStore,
  SCANNER_READINESS_MAX_AGE_MS,
  TursoSessionStore,
  buildScanArgs,
  buildSpawnEnvironment,
  buildZip321Uri,
  checkScannerReadiness,
  cloakPayGate,
  computeRequestHash,
  encodeZip321Memo,
  getScannerStatus,
  matchShieldedTransfer,
  parseScannerOutput,
  resolveMerchantDataDir,
  resolveMinConfirmations,
  resolveNetwork,
  resolveZingoServer,
  sanitizeErrorMessage,
  validateMerchantAddress,
  validateUfvk,
  verifyScannerPrerequisites,
  zatoshisToZEC,
  createSidecarClient,
  DEFAULT_SIDECAR_TOKEN_ENV_VAR,
} from '../src/index.mjs';
import {
  _resetScannerStateForTests,
  _setScannerStateForTests,
} from '../src/scanner.mjs';

function createTestApp(options = {}) {
  const app = express();
  app.use(express.json());

  const activeNetwork = resolveNetwork(options.network);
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
  const amountZatoshis = rawAmount;
  const amountZEC = zatoshisToZEC(amountZatoshis);

  app.locals.handlerCalls = {
    publicQuote: 0,
    sampleAnalysis: 0,
  };

  app.get('/api/v1/public-quote', (req, res) => {
    app.locals.handlerCalls.publicQuote += 1;
    res.json({
      status: 'ok',
      service: 'CloakPay Sample Analysis API',
      network: activeNetwork === 'mainnet' ? 'Zcash Mainnet (ZEC)' : 'Zcash Testnet (TAZ)',
      pricing: {
        amountZatoshis,
        amountZEC,
        token: activeNetwork === 'mainnet' ? 'ZEC' : 'TAZ',
      },
    });
  });

  const gateMiddleware = cloakPayGate({
    store: options.store || new MemorySessionStore(),
    verifier: options.verifier,
    merchantAddress,
    amountZatoshis,
    network: activeNetwork,
  });

  app.post('/api/v1/sample-analysis', gateMiddleware, (req, res) => {
    app.locals.handlerCalls.sampleAnalysis += 1;

    const simError = req.headers['x-simulate-error'] || (req.body && req.body.simulateError);
    if (simError === '500') {
      return res.status(500).json({
        error: 'Simulated downstream server error',
        note: 'Payment remains confirmed on-chain; client may retry.',
      });
    }
    if (simError === 'throw') {
      throw new Error('Simulated unhandled exception in developer route');
    }

    const { text = '' } = req.body || {};
    const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;

    res.json({
      status: 'success',
      protected: true,
      data: {
        analysis: 'summary',
        wordCount,
        charCount: text.length,
      },
      paymentContext: {
        sessionId: req.cloakPay.sessionId,
        network: req.cloakPay.network,
        txid: req.cloakPay.txid,
        amountZatoshis: req.cloakPay.amountZatoshis,
        amountZEC: req.cloakPay.amountZEC,
      },
    });
  });

  app.use((err, req, res, next) => {
    if (!res.headersSent) {
      res.status(500).json({
        error: 'Protected handler execution failed',
        message: err.message || 'Internal server error',
      });
    }
  });

  return app;
}

async function makeRequest({ port, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const serializedBody = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = { ...headers };
    if (serializedBody && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (serializedBody && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = Buffer.byteLength(serializedBody);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            // non-json
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: raw,
            json,
          });
        });
      }
    );

    req.on('error', reject);
    if (serializedBody) {
      req.write(serializedBody);
    }
    req.end();
  });
}

async function runTests() {
  console.log('--- @cloakpay/express Middleware & Mainnet UFVK Verification Suite ---');

  let passed = 0;
  let failed = 0;

  async function check(name, fn) {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed += 1;
    } catch (err) {
      console.error(`  ✗ ${name}:`, err.message);
      failed += 1;
    }
  }

  // ─── PART 1: EXACT DECIMAL ARITHMETIC, NETWORKS & UFVK VALIDATION ──────────
  console.log('\n[Part 1] Exact Decimal Arithmetic, Network Switching & UFVK Validation');

  await check('zatoshisToZEC: exact decimal conversion for all zatoshis amounts', () => {
    assert.equal(zatoshisToZEC(100000), '0.001');
    assert.equal(zatoshisToZEC(100000000), '1.0');
    assert.equal(zatoshisToZEC(1), '0.00000001');
    assert.equal(zatoshisToZEC(250000000), '2.5');
    assert.equal(zatoshisToZEC(123456789), '1.23456789');
    assert.equal(zatoshisToZEC(BigInt(100000)), '0.001');
  });

  await check('zatoshisToZEC: strictly rejects non-positive or non-integer amounts', () => {
    assert.throws(() => zatoshisToZEC(0), /must be a positive integer/);
    assert.throws(() => zatoshisToZEC(-100), /must be a positive integer/);
    assert.throws(() => zatoshisToZEC(0.5), /must be a positive integer/);
    assert.throws(() => zatoshisToZEC('100000'), /must be a positive integer/);
    assert.throws(() => zatoshisToZEC(null), /must be a positive integer/);
    assert.throws(() => zatoshisToZEC(NaN), /must be a positive integer/);
  });

  await check('ZIP-321 helpers: encodeZip321Memo & buildZip321Uri & computeRequestHash', () => {
    const memo = 'cp_mainnet_0123456789abcdef';
    const encoded = encodeZip321Memo(memo);
    assert.ok(!encoded.includes('='));
    const uri = buildZip321Uri({
      address: 'u1examplemainnetaddress',
      amount: '0.001',
      memo,
    });
    assert.equal(uri, `zcash:u1examplemainnetaddress?amount=0.001&memo=${encoded}`);
    const hash = computeRequestHash({ method: 'POST', path: '/api/v1/test', body: { a: 1 }, query: {} });
    assert.equal(hash.length, 64);
  });

  await check('validateMerchantAddress: enforces Testnet utest1 prefix and rejects mainnet or invalid', () => {
    assert.throws(
      () => validateMerchantAddress('u1invalidmainnetaddress12345', { network: 'testnet' }),
      /must be a Zcash Testnet unified address starting with "utest1"/
    );
    assert.throws(
      () => validateMerchantAddress('tm1invalidtransparentaddress', { network: 'testnet' }),
      /must be a Zcash Testnet unified address starting with "utest1"/
    );
    assert.throws(
      () => validateMerchantAddress('', { network: 'testnet' }),
      /must be a non-empty string/
    );
  });

  await check('validateMerchantAddress: enforces Mainnet u1 prefix and rejects testnet utest1', () => {
    const sampleMainnetAddr = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
    const validated = validateMerchantAddress(sampleMainnetAddr, { network: 'mainnet', isCustomVerifier: true });
    assert.equal(validated, sampleMainnetAddr);

    assert.throws(
      () => validateMerchantAddress(DEFAULT_TESTNET_MERCHANT_ADDRESS, { network: 'mainnet', isCustomVerifier: true }),
      /must be a Zcash Mainnet unified address starting with "u1"/
    );
    assert.throws(
      () => validateMerchantAddress('t1transparentmainnetaddress', { network: 'mainnet', isCustomVerifier: true }),
      /must be a Zcash Mainnet unified address starting with "u1"/
    );
  });

  await check('validateMerchantAddress: rejects conflicting address when using live scanner', () => {
    assert.throws(
      () => validateMerchantAddress('utest1differentaddress1234567890abcdef', false),
      /Conflicting merchant address/
    );
    const allowed = validateMerchantAddress('utest1differentaddress1234567890abcdef', true);
    assert.equal(allowed, 'utest1differentaddress1234567890abcdef');
  });

  await check('[Unit] Mainnet ZCASH_NETWORK=mainnet selects https://zec.rocks:443 & validates uview1 UFVK', () => {
    const origNet = process.env.ZCASH_NETWORK;
    const origNodeEnv = process.env.NODE_ENV;
    const origServer = process.env.ZCASH_LIGHTWALLETD_URL;
    const origZingo = process.env.ZINGO_SERVER;
    const origUfvk = process.env.ZCASH_UFVK;
    const origDir = process.env.MERCHANT_DATA_DIR;
    const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;

    try {
      delete process.env.ZCASH_LIGHTWALLETD_URL;
      delete process.env.ZINGO_SERVER;
      delete process.env.MERCHANT_DATA_DIR;
      delete process.env.ZCASH_MERCHANT_ADDRESS;

      process.env.ZCASH_NETWORK = 'testnet';
      assert.equal(resolveZingoServer(), DEFAULT_TESTNET_LIGHTWALLETD_URL);

      process.env.ZCASH_NETWORK = 'mainnet';
      assert.equal(resolveZingoServer(), DEFAULT_MAINNET_LIGHTWALLETD_URL);
      assert.equal(resolveZingoServer(), 'https://zec.rocks:443');
      assert.ok(resolveMerchantDataDir().path.endsWith('cp_merchant_watch_mainnet'));

      // Validate Mainnet UFVK (uview1...) vs Testnet UFVK (uviewtest1...)
      const fakeMainnetUfvk = 'uview1dummyexamplekeymaterialforvalidationtestonly000000';
      const fakeTestnetUfvk = 'uviewtest1dummyexamplekeymaterialforvalidationtestonly00';
      const fakeMainnetAddr = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';

      assert.equal(validateUfvk(fakeMainnetUfvk, 'mainnet').ok, true);
      assert.equal(validateUfvk(fakeTestnetUfvk, 'mainnet').ok, false);
      assert.equal(validateUfvk(fakeTestnetUfvk, 'testnet').ok, true);
      assert.equal(validateUfvk(fakeMainnetUfvk, 'testnet').ok, false);

      // Verify UFVK is never exposed in error messages or scanner status
      process.env.ZCASH_UFVK = fakeMainnetUfvk;
      process.env.ZCASH_MERCHANT_ADDRESS = fakeMainnetAddr;
      const status = getScannerStatus('mainnet');
      const statusStr = JSON.stringify(status);
      assert.equal(status.config.network, 'mainnet');
      assert.equal(status.config.server, 'https://zec.rocks:443');
      assert.equal(status.config.ufvkConfigured, true);
      assert.ok(!statusStr.includes(fakeMainnetUfvk), 'getScannerStatus must never expose UFVK');

      const mismatchedPrereq = verifyScannerPrerequisites('testnet');
      assert.equal(mismatchedPrereq.ok, false);
      assert.ok(!mismatchedPrereq.error.includes(fakeMainnetUfvk), 'Error must never expose UFVK');

      const leakedErr = sanitizeErrorMessage(
        `Scan failed for key ${fakeMainnetUfvk} or ${fakeTestnetUfvk} at ${os.homedir()}/secret`
      );
      assert.ok(!leakedErr.includes(fakeMainnetUfvk), 'sanitizeErrorMessage must strip mainnet UFVK');
      assert.ok(!leakedErr.includes(fakeTestnetUfvk), 'sanitizeErrorMessage must strip testnet UFVK');
      assert.ok(!leakedErr.includes(os.homedir()), 'sanitizeErrorMessage must strip home dir');
    } finally {
      if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
      else delete process.env.ZCASH_NETWORK;
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      else delete process.env.NODE_ENV;
      if (origServer !== undefined) process.env.ZCASH_LIGHTWALLETD_URL = origServer;
      else delete process.env.ZCASH_LIGHTWALLETD_URL;
      if (origZingo !== undefined) process.env.ZINGO_SERVER = origZingo;
      else delete process.env.ZINGO_SERVER;
      if (origUfvk !== undefined) process.env.ZCASH_UFVK = origUfvk;
      else delete process.env.ZCASH_UFVK;
      if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
      else delete process.env.MERCHANT_DATA_DIR;
      if (origAddr !== undefined) process.env.ZCASH_MERCHANT_ADDRESS = origAddr;
      else delete process.env.ZCASH_MERCHANT_ADDRESS;
    }
  });

  await check('[Unit] Unset production network and invalid ZCASH_NETWORK throw (no fallback to Testnet)', async () => {
    const origNet = process.env.ZCASH_NETWORK;
    const origNodeEnv = process.env.NODE_ENV;

    try {
      // Production with unset ZCASH_NETWORK must fail closed
      delete process.env.ZCASH_NETWORK;
      process.env.NODE_ENV = 'production';
      assert.throws(() => resolveNetwork(), /ZCASH_NETWORK must be explicitly set/);
      await assert.rejects(() => {
        const s = new MemorySessionStore();
        return s.createSession({ merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS, route: '/test', method: 'GET', requestHash: 'abc' });
      }, /ZCASH_NETWORK must be explicitly set/);

      // Development default is restricted to development/test
      process.env.NODE_ENV = 'development';
      assert.equal(resolveNetwork(), 'testnet');

      // Invalid ZCASH_NETWORK always throws even in development
      for (const bad of ['', 'regtest', 'devnet', 'main', 'invalid_net']) {
        process.env.ZCASH_NETWORK = bad;
        assert.throws(() => resolveNetwork(), /Invalid ZCASH_NETWORK/);
        assert.throws(() => resolveNetwork(bad), /Invalid Zcash network/);
        await assert.rejects(() => {
          const s = new MemorySessionStore();
          return s.createSession({ merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS, route: '/test', method: 'GET', requestHash: 'abc', network: bad });
        }, /Invalid Zcash network/);
      }
    } finally {
      if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
      else delete process.env.ZCASH_NETWORK;
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });

  await check('[Unit/Mock] Mainnet fails closed on inconsistent config and never exposes UFVK in spawned args/logs', async () => {
    const origNet = process.env.ZCASH_NETWORK;
    const origServer = process.env.ZCASH_LIGHTWALLETD_URL;
    const origUfvk = process.env.ZCASH_UFVK;
    const origDir = process.env.MERCHANT_DATA_DIR;
    const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;
    const origCli = process.env.ZINGO_CLI_PATH;
    const fakeMainnetUfvk = 'uview1secretunittestkeythatmustneverappearanywhere0000';
    const fakeMainnetAddr = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
    const tempEmptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_mainnet_unit_'));

    try {
      process.env.ZCASH_NETWORK = 'mainnet';
      process.env.ZCASH_UFVK = fakeMainnetUfvk;
      process.env.ZINGO_CLI_PATH = process.execPath; // dummy existing executable path for unit check

      // 1. Missing merchant address fails closed (never falls back to Testnet address)
      delete process.env.ZCASH_MERCHANT_ADDRESS;
      assert.throws(() => cloakPayGate({ network: 'mainnet' }), /Merchant address is required for Zcash Mainnet/);
      assert.equal(verifyScannerPrerequisites('mainnet').ok, false);

      // 2. Testnet merchant address on Mainnet fails closed
      process.env.ZCASH_MERCHANT_ADDRESS = DEFAULT_TESTNET_MERCHANT_ADDRESS;
      assert.equal(verifyScannerPrerequisites('mainnet').ok, false);

      // 3. Testnet lightwalletd URL on Mainnet fails closed
      process.env.ZCASH_MERCHANT_ADDRESS = fakeMainnetAddr;
      process.env.ZCASH_LIGHTWALLETD_URL = DEFAULT_TESTNET_LIGHTWALLETD_URL;
      const badServerPrereq = verifyScannerPrerequisites('mainnet');
      assert.equal(badServerPrereq.ok, false);
      assert.match(badServerPrereq.error, /lightwalletd endpoint/);
      delete process.env.ZCASH_LIGHTWALLETD_URL;

      // 4. Testnet data directory on Mainnet fails closed
      process.env.MERCHANT_DATA_DIR = path.join(os.tmpdir(), 'cp_merchant_watch');
      const badDirPrereq = verifyScannerPrerequisites('mainnet');
      assert.equal(badDirPrereq.ok, false);
      assert.match(badDirPrereq.error, /non-Mainnet wallet/);

      // 5. Missing zingo-wallet.dat refuses Mainnet scanner startup rather than passing UFVK via argv
      process.env.MERCHANT_DATA_DIR = tempEmptyDir;
      const missingWalletPrereq = verifyScannerPrerequisites('mainnet');
      assert.equal(missingWalletPrereq.ok, false);
      assert.match(missingWalletPrereq.error, /does not support non-argv UFVK input/);
      assert.ok(!missingWalletPrereq.error.includes(fakeMainnetUfvk), 'Error must never expose UFVK');

      assert.throws(
        () => cloakPayGate({ network: 'mainnet', merchantAddress: fakeMainnetAddr }),
        /does not support non-argv UFVK input/
      );

      const readiness = await checkScannerReadiness('mainnet');
      assert.equal(readiness.ready, false);
      assert.ok(!readiness.lastError.includes(fakeMainnetUfvk), 'Readiness error must never expose UFVK');

      // 6. Spawn arguments & environment strictly exclude UFVK / --viewkey / --seed
      const args = buildScanArgs({
        network: 'mainnet',
        serverUrl: DEFAULT_MAINNET_LIGHTWALLETD_URL,
        dataDirPath: tempEmptyDir,
      });
      assert.deepEqual(args, [
        '--chain', 'mainnet',
        '--server', DEFAULT_MAINNET_LIGHTWALLETD_URL,
        '--data-dir', tempEmptyDir,
      ]);
      assert.ok(!args.includes('--viewkey'));
      assert.ok(!args.includes('--seed'));
      assert.ok(!args.join(' ').includes(fakeMainnetUfvk));

      const spawnEnv = buildSpawnEnvironment();
      assert.equal(spawnEnv.ZCASH_UFVK, undefined);
      assert.equal(spawnEnv.MERCHANT_UFVK, undefined);
      assert.equal(spawnEnv.ZINGO_SEED, undefined);
    } finally {
      fs.rmSync(tempEmptyDir, { recursive: true, force: true });
      if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
      else delete process.env.ZCASH_NETWORK;
      if (origServer !== undefined) process.env.ZCASH_LIGHTWALLETD_URL = origServer;
      else delete process.env.ZCASH_LIGHTWALLETD_URL;
      if (origUfvk !== undefined) process.env.ZCASH_UFVK = origUfvk;
      else delete process.env.ZCASH_UFVK;
      if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
      else delete process.env.MERCHANT_DATA_DIR;
      if (origAddr !== undefined) process.env.ZCASH_MERCHANT_ADDRESS = origAddr;
      else delete process.env.ZCASH_MERCHANT_ADDRESS;
      if (origCli !== undefined) process.env.ZINGO_CLI_PATH = origCli;
      else delete process.env.ZINGO_CLI_PATH;
    }
  });

  await check('[Unit] getScannerStatus separates prerequisites from live readiness (stale, inFlight, error, wrong-network)', () => {
    const origNet = process.env.ZCASH_NETWORK;
    const origDir = process.env.MERCHANT_DATA_DIR;
    const origCli = process.env.ZINGO_CLI_PATH;
    const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;
    const origServer = process.env.ZCASH_LIGHTWALLETD_URL;
    const tempWalletDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_pkg_readiness_'));

    try {
      fs.writeFileSync(path.join(tempWalletDir, 'zingo-wallet.dat'), 'dummy-test-placeholder');
      process.env.ZINGO_CLI_PATH = process.execPath;
      process.env.MERCHANT_DATA_DIR = tempWalletDir;
      delete process.env.ZCASH_LIGHTWALLETD_URL;
      process.env.ZCASH_NETWORK = 'testnet';

      _resetScannerStateForTests();
      const prereq = verifyScannerPrerequisites('testnet');
      assert.equal(prereq.ok, true);
      assert.equal(prereq.prerequisitesOnly, true);
      assert.equal(prereq.walletNetworkVerified, false);
      assert.equal(prereq.addressMatchesUfvkVerified, false);

      // No scan yet => not ready
      const uninitializedScan = getScannerStatus('testnet');
      assert.equal(uninitializedScan.prerequisitesOk, true);
      assert.equal(uninitializedScan.ready, false);

      const now = 1_700_000_000_000;
      _setScannerStateForTests({
        lastScanResult: { currentHeight: 5000000, valueTransfers: [], network: 'testnet' },
        lastScanTimestamp: now - 1000,
        lastScanNetwork: 'testnet',
        lastScanError: null,
        inFlightQueryPromise: null,
      });

      // Fresh matching scan with liveVerificationEnabled=false (default) => ready: false
      const disabledDefault = getScannerStatus('testnet', { now });
      assert.equal(disabledDefault.liveVerificationEnabled, false);
      assert.equal(disabledDefault.ready, false);

      // Fresh matching scan with liveVerificationEnabled=true (unit/mock readiness simulation) => ready: true
      const freshStatus = getScannerStatus('testnet', { now, liveVerificationEnabled: true });
      assert.equal(freshStatus.ready, true);
      assert.equal(freshStatus.stale, false);

      // Stale cached result => ready: false
      const staleStatus = getScannerStatus('testnet', { now: now + SCANNER_READINESS_MAX_AGE_MS, liveVerificationEnabled: true });
      assert.equal(staleStatus.ready, false);
      assert.equal(staleStatus.stale, true);

      // Refresh in progress => ready: false
      _setScannerStateForTests({ inFlightQueryPromise: new Promise(() => { }) });
      const inFlightStatus = getScannerStatus('testnet', { now, liveVerificationEnabled: true });
      assert.equal(inFlightStatus.inFlight, true);
      assert.equal(inFlightStatus.ready, false);

      // After refresh error => ready: false
      _setScannerStateForTests({ inFlightQueryPromise: null, lastScanError: new Error('network failed') });
      const errorStatus = getScannerStatus('testnet', { now, liveVerificationEnabled: true });
      assert.equal(errorStatus.ready, false);
      assert.match(errorStatus.lastError, /network failed/);

      // Wrong-network cached scan result => ready: false
      _setScannerStateForTests({
        lastScanError: null,
        inFlightQueryPromise: null,
        lastScanResult: { currentHeight: 5000000, valueTransfers: [], network: 'testnet' },
        lastScanTimestamp: now - 500,
        lastScanNetwork: 'testnet',
      });
      process.env.ZCASH_NETWORK = 'mainnet';
      process.env.ZCASH_MERCHANT_ADDRESS = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const wrongNetStatus = getScannerStatus('mainnet', { now, liveVerificationEnabled: true });
      assert.equal(wrongNetStatus.prerequisitesOk, true);
      assert.equal(wrongNetStatus.ready, false);
      assert.match(wrongNetStatus.lastError, /not "mainnet"/);
    } finally {
      _resetScannerStateForTests();
      fs.rmSync(tempWalletDir, { recursive: true, force: true });
      if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
      else delete process.env.ZCASH_NETWORK;
      if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
      else delete process.env.MERCHANT_DATA_DIR;
      if (origCli !== undefined) process.env.ZINGO_CLI_PATH = origCli;
      else delete process.env.ZINGO_CLI_PATH;
      if (origAddr !== undefined) process.env.ZCASH_MERCHANT_ADDRESS = origAddr;
      else delete process.env.ZCASH_MERCHANT_ADDRESS;
      if (origServer !== undefined) process.env.ZCASH_LIGHTWALLETD_URL = origServer;
      else delete process.env.ZCASH_LIGHTWALLETD_URL;
    }
  });

  // ─── PART 2: ISOLATED APP & MOCK VERIFIER SUITE ────────────────────────────
  console.log('\n[Part 2] Challenge Issuance, Binding, and Scanner Rejection Cases');

  const store = new MemorySessionStore();
  let mockWalletNotes = [];
  let mockScanError = null;
  let verifierCallCount = 0;
  let verifierDelayMs = 0;

  const mockVerifier = async ({ expectedMemo, expectedZatoshis }) => {
    verifierCallCount += 1;
    if (verifierDelayMs > 0) {
      await new Promise((r) => setTimeout(r, verifierDelayMs));
    }
    if (mockScanError) {
      throw mockScanError;
    }

    for (const note of mockWalletNotes) {
      if (note.memo !== expectedMemo) continue;
      if (note.amountZatoshis !== expectedZatoshis) continue;
      if (note.pool !== 'orchard') continue;

      if (note.confirmations < 1) {
        return {
          status: 'mempool',
          confirmations: 0,
          txid: note.txid,
          amountZatoshis: note.amountZatoshis,
        };
      }

      return {
        status: 'confirmed',
        confirmations: note.confirmations,
        txid: note.txid,
        amountZatoshis: note.amountZatoshis,
        amountZEC: zatoshisToZEC(note.amountZatoshis),
      };
    }

    return null;
  };

  const app = createTestApp({
    store,
    verifier: mockVerifier,
    merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
    amountZatoshis: 100000,
    network: 'testnet',
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log(`[Test Server] Bound to ephemeral port ${port} (zero host/port collision)`);

  try {
    await check('Unprotected public route pricing matches derived ZEC and challenge amount', async () => {
      const res = await makeRequest({ port, path: '/api/v1/public-quote' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json?.status, 'ok');
      assert.equal(res.json?.pricing?.amountZatoshis, 100000);
      assert.equal(res.json?.pricing?.amountZEC, '0.001');
      assert.equal(res.json?.pricing?.token, 'TAZ');
      assert.equal(app.locals.handlerCalls.publicQuote, 1);
    });

    let issuedSession = null;
    await check('Unpaid request returns HTTP 402 with ZIP-321 challenge and does NOT call handler', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
      assert.ok(res.headers['www-authenticate']);
      assert.match(
        res.headers['www-authenticate'],
        /^Zcash-ZIP321 address="utest1.*", amount="0\.001", memo="[A-Za-z0-9_-]+"/
      );

      assert.equal(res.json?.status, 402);
      assert.equal(res.json?.network, 'Zcash Testnet');
      assert.equal(res.json?.pricing?.token, 'TAZ');
      assert.equal(res.json?.pricing?.amountZEC, '0.001');
      assert.ok(res.json?.session?.sessionId);
      assert.ok(res.json?.session?.zip321Uri.startsWith('zcash:utest1'));
      assert.ok(res.json?.session?.zip321Uri.includes('amount=0.001'));

      issuedSession = res.json.session;
    });

    await check('Disallows session credentials in URL query parameters with HTTP 400', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: `/api/v1/sample-analysis?session=${issuedSession.sessionId}`,
        method: 'POST',
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 400);
      assert.equal(res.json?.error, 'Disallowed Credentials Location');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Unknown session ID returns HTTP 404 and does NOT call handler', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': 'sess_nonexistent_unknown123' },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 404);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Expired session returns HTTP 410 and fails closed', async () => {
      const expiredSession = await store.createSession({
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
        route: '/api/v1/sample-analysis',
        method: 'POST',
        requestHash: issuedSession.requestHash,
        ttlMinutes: -1,
      });

      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': expiredSession.id },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 410);
      assert.equal(res.json?.expired, true);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Session binding: Route or method mismatch rejected with HTTP 403', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const otherSession = await store.createSession({
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
        route: '/api/v1/other-endpoint',
        method: 'POST',
        requestHash: issuedSession.requestHash,
      });

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': otherSession.id },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 403);
      assert.equal(res.json?.error, 'Session Binding Violation');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Session binding: Request payload tampering rejected with HTTP 403', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Tampered payload: Different text than challenged' },
      });

      assert.equal(res.statusCode, 403);
      assert.equal(res.json?.error, 'Session Binding Violation');
      assert.match(res.json?.message, /payload or query does not match/);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Payment verifier: Note with wrong memo returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: 'cp_testnet_wrong_memo_123',
          amountZatoshis: 100000,
          pool: 'orchard',
          confirmations: 2,
          txid: 'tx_wrong_memo_111',
        },
      ];

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.unlocked, false);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Payment verifier: Underpayment (50,000 zatoshis) returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 50000,
          pool: 'orchard',
          confirmations: 2,
          txid: 'tx_underpaid_222',
        },
      ];

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.unlocked, false);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Payment verifier: Overpayment (200,000 zatoshis) returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 200000,
          pool: 'orchard',
          confirmations: 2,
          txid: 'tx_overpaid_333',
        },
      ];

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.unlocked, false);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Payment verifier: Transparent / non-shielded note returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 100000,
          pool: 'transparent',
          confirmations: 2,
          txid: 'tx_transparent_444',
        },
      ];

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.unlocked, false);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Payment verifier: Mempool note (0 confirmations) returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 100000,
          pool: 'orchard',
          confirmations: 0,
          txid: 'tx_mempool_555',
        },
      ];

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.status, 'mempool');
      assert.equal(res.json?.unlocked, false);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Scanner error fails closed with HTTP 503 and sanitized message', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockScanError = new Error('Failed to run /home/miracle-alajemba/.local/bin/zingo-cli: uview1secretkeyleak');

      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 503);
      assert.equal(res.json?.unlocked, false);
      assert.equal(res.json?.error, 'Payment Scanner Error');
      assert.ok(!res.body.includes('/home/miracle-alajemba'));
      assert.ok(!res.body.includes('uview1secretkeyleak'));
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);

      mockScanError = null;
    });

    // ─── PART 3: CONCURRENCY LOCK & REPLAY PROTECTION ────────────────────────
    console.log('\n[Part 3] Concurrency Safety & Execution Lifecycle');

    const validTxid = 'f5a438841a13346d04fb8525b4408103328ebcb274028bc0bbd5f99238ebec25';
    mockWalletNotes = [
      {
        memo: issuedSession.memo,
        amountZatoshis: 100000,
        pool: 'orchard',
        confirmations: 1,
        txid: validTxid,
      },
    ];

    await check('Delayed verifier with 5 simultaneous requests: Verifier & Handler run EXACTLY ONCE', async () => {
      verifierDelayMs = 40;
      const initialVerifierCalls = verifierCallCount;
      const initialHandlerCalls = app.locals.handlerCalls.sampleAnalysis;

      const promises = Array.from({ length: 5 }, () =>
        makeRequest({
          port,
          path: '/api/v1/sample-analysis',
          method: 'POST',
          headers: { 'X-CloakPay-Session': issuedSession.sessionId },
          body: { text: 'Privacy is necessary for an open society in the electronic age.' },
        })
      );

      const responses = await Promise.all(promises);
      verifierDelayMs = 0;

      assert.equal(verifierCallCount, initialVerifierCalls + 1);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialHandlerCalls + 1);

      for (const r of responses) {
        assert.equal(r.statusCode, 200);
        assert.equal(r.json?.status, 'success');
        assert.equal(r.json?.data?.wordCount, 11);
      }
    });

    await check('Subsequent call on completed session returns cached result without running handler', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': issuedSession.sessionId },
        body: { text: 'Privacy is necessary for an open society in the electronic age.' },
      });

      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-cloakpay-replay'], 'idempotent-cached');
      assert.equal(res.json?.status, 'success');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    await check('Replaying the same transaction ID on a different session is rejected with HTTP 409', async () => {
      const newReq = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        body: { text: 'Second session attempting to steal the previous TXID' },
      });
      const secondSession = newReq.json.session;

      mockWalletNotes = [
        {
          memo: secondSession.memo,
          amountZatoshis: 100000,
          pool: 'orchard',
          confirmations: 2,
          txid: validTxid,
        },
      ];

      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const replayRes = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': secondSession.sessionId },
        body: { text: 'Second session attempting to steal the previous TXID' },
      });

      assert.equal(replayRes.statusCode, 409);
      assert.match(replayRes.json?.error, /Transaction replay detected/);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls);
    });

    // ─── PART 4: DOWNSTREAM HANDLER ERROR & SAFE RETRY ────────────────────────
    console.log('\n[Part 4] Downstream Error Handling & Retry Safety');

    const errorReq = await makeRequest({
      port,
      path: '/api/v1/sample-analysis',
      method: 'POST',
      body: { text: 'Payload for testing handler failure and safe retry' },
    });
    const errorSession = errorReq.json.session;

    mockWalletNotes = [
      {
        memo: errorSession.memo,
        amountZatoshis: 100000,
        pool: 'orchard',
        confirmations: 1,
        txid: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
      },
    ];

    await check('Handler returning HTTP 500 preserves confirmed payment and marks execution failed', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          'X-CloakPay-Session': errorSession.sessionId,
          'X-Simulate-Error': '500',
        },
        body: { text: 'Payload for testing handler failure and safe retry' },
      });

      assert.equal(res.statusCode, 500);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1);
      const s = await store.getSession(errorSession.sessionId);
      assert.equal(s.paymentStatus, 'confirmed');
      assert.equal(s.executionState, 'failed');
    });

    await check('Client can safely retry after handler error; successful retry transitions to completed', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const retryRes = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': errorSession.sessionId },
        body: { text: 'Payload for testing handler failure and safe retry' },
      });

      assert.equal(retryRes.statusCode, 200);
      assert.equal(retryRes.json?.status, 'success');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1);

      const s = await store.getSession(errorSession.sessionId);
      assert.equal(s.executionState, 'completed');

      const cachedRes = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: { 'X-CloakPay-Session': errorSession.sessionId },
        body: { text: 'Payload for testing handler failure and safe retry' },
      });

      assert.equal(cachedRes.statusCode, 200);
      assert.equal(cachedRes.headers['x-cloakpay-replay'], 'idempotent-cached');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1);
    });

    const throwReq = await makeRequest({
      port,
      path: '/api/v1/sample-analysis',
      method: 'POST',
      body: { text: 'Payload for testing thrown exception handling' },
    });
    const throwSession = throwReq.json.session;

    mockWalletNotes = [
      {
        memo: throwSession.memo,
        amountZatoshis: 100000,
        pool: 'orchard',
        confirmations: 1,
        txid: '99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa',
      },
    ];

    await check('Handler throwing unhandled exception returns HTTP 500 without crashing process', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      const res = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          'X-CloakPay-Session': throwSession.sessionId,
          'X-Simulate-Error': 'throw',
        },
        body: { text: 'Payload for testing thrown exception handling' },
      });

      assert.equal(res.statusCode, 500);
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1);
      const s = await store.getSession(throwSession.sessionId);
      assert.equal(s.paymentStatus, 'confirmed');
      assert.equal(s.executionState, 'failed');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    console.log('[Test Server] Stopped successfully.');
  }

  // ─── PART 5: END-TO-END MAINNET FLOW (DURABLE LIBSQL + HTTP 402 + ZEC + u1...) ─
  console.log('\n[Part 5] Mainnet Challenge & Unlock Flow (Local libSQL file durable store)');

  const mainnetAddress = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
  const mainnetDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_mainnet_part5_'));
  const mainnetDbPath = path.join(mainnetDbDir, 'mainnet.db');
  const mainnetStore = new TursoSessionStore({
    client: createClient({ url: `file:${mainnetDbPath}` }),
  });
  let mainnetVerifiedNetwork = null;

  let mainnetConfirmationsReturned = 2;
  const mainnetApp = createTestApp({
    network: 'mainnet',
    merchantAddress: mainnetAddress,
    amountZatoshis: 250000, // 0.0025 ZEC
    store: mainnetStore,
    verifier: async ({ expectedMemo, expectedZatoshis, network }) => {
      mainnetVerifiedNetwork = network;
      if (expectedMemo.startsWith('cp_mainnet_') && expectedZatoshis === 250000) {
        return {
          status: 'confirmed',
          confirmations: mainnetConfirmationsReturned,
          txid: 'mainnet_txid_abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123',
          amountZatoshis: 250000,
          amountZEC: '0.0025',
        };
      }
      return null;
    },
  });

  const mainnetServer = http.createServer(mainnetApp);
  await new Promise((resolve) => mainnetServer.listen(0, '127.0.0.1', resolve));
  const mainnetPort = mainnetServer.address().port;

  try {
    await check('[Unit/Mock] Mainnet enforces conservative minConfirmations (6), issues 402 ZEC/u1.../cp_mainnet_, then unlocks', async () => {
      assert.equal(DEFAULT_MAINNET_MIN_CONFIRMATIONS, 6);
      assert.equal(DEFAULT_TESTNET_MIN_CONFIRMATIONS, 1);
      assert.equal(resolveMinConfirmations('mainnet'), 6);

      const challenge = await makeRequest({
        port: mainnetPort,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        body: { text: 'Mainnet private payment test' },
      });

      assert.equal(challenge.statusCode, 402);
      assert.equal(challenge.json?.network, 'Zcash Mainnet');
      assert.equal(challenge.json?.pricing?.token, 'ZEC');
      assert.equal(challenge.json?.pricing?.amountZEC, '0.0025');
      assert.equal(challenge.json?.pricing?.notice, undefined);
      assert.ok(challenge.json?.session?.memo.startsWith('cp_mainnet_'));
      assert.ok(challenge.json?.session?.zip321Uri.startsWith(`zcash:${mainnetAddress}?amount=0.0025&memo=`));

      // With only 2 confirmations on Mainnet, default minConfirmations=6 keeps session locked
      mainnetConfirmationsReturned = 2;
      const pendingConf = await makeRequest({
        port: mainnetPort,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          Authorization: `CloakPay ${challenge.json.session.sessionId}`,
        },
        body: { text: 'Mainnet private payment test' },
      });
      assert.equal(pendingConf.statusCode, 402);
      assert.equal(pendingConf.json?.status, 'confirming');
      assert.equal(pendingConf.json?.requiredConfirmations, 6);

      // Once 6 confirmations are reached, session unlocks
      mainnetConfirmationsReturned = 6;
      const unlocked = await makeRequest({
        port: mainnetPort,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          Authorization: `CloakPay ${challenge.json.session.sessionId}`,
        },
        body: { text: 'Mainnet private payment test' },
      });

      assert.equal(unlocked.statusCode, 200);
      assert.equal(mainnetVerifiedNetwork, 'mainnet');
      assert.equal(unlocked.json?.paymentContext?.network, 'mainnet');
      assert.equal(unlocked.json?.paymentContext?.amountZEC, '0.0025');
    });
  } finally {
    await new Promise((resolve) => mainnetServer.close(resolve));
    await mainnetStore.close();
    fs.rmSync(mainnetDbDir, { recursive: true, force: true });
  }

  // ─── PART 6: CONFIGURABLE maxCacheBytes & NON-REPLAYABLE OVERSIZED STREAMING ───
  console.log('\n[Part 6] maxCacheBytes Replay Cap & Multibyte Byte Counting');

  await check('cloakPayGate validates maxCacheBytes option strictly', () => {
    assert.equal(typeof DEFAULT_MAX_CACHE_BYTES, 'number');
    assert.throws(() => cloakPayGate({ maxCacheBytes: 0, verifier: mockVerifier }), /positive integer/);
    assert.throws(() => cloakPayGate({ maxCacheBytes: -1, verifier: mockVerifier }), /positive integer/);
    assert.throws(() => cloakPayGate({ maxCacheBytes: 12.5, verifier: mockVerifier }), /positive integer/);
    assert.throws(() => cloakPayGate({ maxCacheBytes: '100', verifier: mockVerifier }), /positive integer/);
  });

  const cacheStore = new MemorySessionStore();
  let cacheHandlerCalls = 0;
  let concurrentStreamHandlerCalls = 0;

  const cacheApp = express();
  cacheApp.use(express.json());

  const smallGate = cloakPayGate({
    store: cacheStore,
    merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
    amountZatoshis: 100000,
    maxCacheBytes: 10,
    verifier: async ({ expectedMemo }) => ({
      status: 'confirmed',
      confirmations: 1,
      txid: `tx_cache_${expectedMemo}`,
      amountZatoshis: 100000,
      amountZEC: '0.001',
    }),
  });

  cacheApp.post('/api/v1/cache-test', smallGate, async (req, res) => {
    const mode = req.body?.mode;

    if (mode === 'within-limit') {
      cacheHandlerCalls += 1;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('1234567890'); // Exactly 10 bytes == maxCacheBytes
    }

    if (mode === 'multibyte-exceed') {
      cacheHandlerCalls += 1;
      res.status(200);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      // 5 JS code units ('🚀🌟✨'.length === 5 < 10), but 11 UTF-8 bytes (> 10)
      res.write('🚀🌟'); // 8 bytes
      res.write('✨');  // +3 bytes = 11 bytes (exceeds 10)
      return res.end();
    }

    if (mode === 'concurrent-exceed') {
      concurrentStreamHandlerCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      res.status(200);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.write('chunk-one-'); // 10 bytes
      res.write('chunk-two-overflow'); // exceeds 10 bytes
      return res.end();
    }

    return res.status(400).end('unknown');
  });

  const cacheServer = http.createServer(cacheApp);
  await new Promise((resolve) => cacheServer.listen(0, '127.0.0.1', resolve));
  const cachePort = cacheServer.address().port;

  try {
    await check('Response <= maxCacheBytes streams normally and supports idempotent cached replay', async () => {
      const challenge = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        body: { mode: 'within-limit' },
      });
      assert.equal(challenge.statusCode, 402);
      const sid = challenge.json.session.sessionId;

      const beforeCalls = cacheHandlerCalls;
      const first = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: { mode: 'within-limit' },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.body, '1234567890');
      assert.equal(cacheHandlerCalls, beforeCalls + 1);

      const stored = await cacheStore.getSession(sid);
      assert.equal(stored.executionState, 'completed');
      assert.equal(stored.replayable, true);
      assert.equal(stored.cacheExceeded, false);
      assert.equal(stored.cachedResult?.body, '1234567890');

      const replay = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: { mode: 'within-limit' },
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.headers['x-cloakpay-replay'], 'idempotent-cached');
      assert.equal(replay.body, '1234567890');
      assert.equal(cacheHandlerCalls, beforeCalls + 1, 'Replay must not rerun handler');
    });

    await check('Multibyte UTF-8 stream exceeding maxCacheBytes streams full body, clears cache, and conflicts (409) on retry', async () => {
      const challenge = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        body: { mode: 'multibyte-exceed' },
      });
      assert.equal(challenge.statusCode, 402);
      const sid = challenge.json.session.sessionId;

      const beforeCalls = cacheHandlerCalls;
      const first = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: { mode: 'multibyte-exceed' },
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.body, '🚀🌟✨', 'First paid caller must receive full multibyte streamed body');
      assert.equal(cacheHandlerCalls, beforeCalls + 1);

      const stored = await cacheStore.getSession(sid);
      assert.equal(stored.executionState, 'completed');
      assert.equal(stored.replayable, false);
      assert.equal(stored.cacheExceeded, true);
      assert.equal(stored.cachedResult, null, 'Partial cache must be cleared');

      const retry = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: { mode: 'multibyte-exceed' },
      });
      assert.equal(retry.statusCode, 409);
      assert.equal(retry.json?.error, 'Session Response Not Replayable');
      assert.equal(retry.json?.replayable, false);
      assert.equal(retry.json?.maxCacheBytes, 10);
      assert.equal(cacheHandlerCalls, beforeCalls + 1, 'Retry must NOT rerun handler');
    });

    await check('Concurrent same-session requests when streaming response exceeds maxCacheBytes: handler runs once, waiter gets 409', async () => {
      const challenge = await makeRequest({
        port: cachePort,
        path: '/api/v1/cache-test',
        method: 'POST',
        body: { mode: 'concurrent-exceed' },
      });
      const sid = challenge.json.session.sessionId;

      const beforeCalls = concurrentStreamHandlerCalls;
      const [r1, r2] = await Promise.all([
        makeRequest({
          port: cachePort,
          path: '/api/v1/cache-test',
          method: 'POST',
          headers: { 'X-CloakPay-Session': sid },
          body: { mode: 'concurrent-exceed' },
        }),
        makeRequest({
          port: cachePort,
          path: '/api/v1/cache-test',
          method: 'POST',
          headers: { 'X-CloakPay-Session': sid },
          body: { mode: 'concurrent-exceed' },
        }),
      ]);

      assert.equal(concurrentStreamHandlerCalls, beforeCalls + 1, 'Handler must execute exactly once');
      const okRes = [r1, r2].find((r) => r.statusCode === 200);
      const conflictRes = [r1, r2].find((r) => r.statusCode === 409);
      assert.ok(okRes, 'Primary caller must receive 200');
      assert.equal(okRes.body, 'chunk-one-chunk-two-overflow');
      assert.ok(conflictRes, 'Concurrent waiter must receive 409');
      assert.equal(conflictRes.json?.replayable, false);
    });
  } finally {
    await new Promise((resolve) => cacheServer.close(resolve));
  }

  // ─── PART 7: DURABLE TURSO/LIBSQL STORE, ATOMIC REPLAY & RETENTION ───────────
  console.log('\n[Part 7] Turso/libSQL Durable Store, Atomic Replay, Retention & Mainnet Fail-Closed');

  await check('[Unit] Mainnet rejects missing Turso credentials and rejects MemorySessionStore (never falls back)', () => {
    const origUrl = process.env.TURSO_DATABASE_URL;
    const origToken = process.env.TURSO_AUTH_TOKEN;

    try {
      delete process.env.TURSO_DATABASE_URL;
      delete process.env.TURSO_AUTH_TOKEN;

      // Missing TURSO_DATABASE_URL on Mainnet throws
      assert.throws(
        () => cloakPayGate({ network: 'mainnet', merchantAddress: mainnetAddress, verifier: mockVerifier }),
        /TURSO_DATABASE_URL is required/
      );

      // Remote libsql:// URL without TURSO_AUTH_TOKEN throws
      assert.throws(
        () => new TursoSessionStore({ url: 'libsql://example-db.turso.io' }),
        /TURSO_AUTH_TOKEN is required/
      );

      // Explicit MemorySessionStore rejected on Mainnet
      assert.throws(
        () => cloakPayGate({ network: 'mainnet', merchantAddress: mainnetAddress, store: new MemorySessionStore(), verifier: mockVerifier }),
        /Mainnet mode requires a durable session store/
      );
    } finally {
      if (origUrl !== undefined) process.env.TURSO_DATABASE_URL = origUrl;
      else delete process.env.TURSO_DATABASE_URL;
      if (origToken !== undefined) process.env.TURSO_AUTH_TOKEN = origToken;
      else delete process.env.TURSO_AUTH_TOKEN;
    }
  });

  await check('[Unit / Local libSQL file] Session/cache persistence across recreated store instances & duplicate-txid rejection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_turso_persist_'));
    const dbFile = path.join(tmpDir, 'sessions.db');

    const sharedTxid = 'durable_txid_1111222233334444555566667777888899990000aaaabbbbccccdddd';
    let handlerCount = 0;

    const storeInstance1 = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}` }),
      cacheRetentionMs: 60000,
    });

    const app1 = express();
    app1.use(express.json());
    app1.post(
      '/api/v1/durable',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store: storeInstance1,
        maxCacheBytes: 64,
        cacheRetentionMs: 60000,
        verifier: async () => ({
          status: 'confirmed',
          confirmations: 6,
          txid: sharedTxid,
          amountZatoshis: 100000,
          amountZEC: '0.001',
        }),
      }),
      (req, res) => {
        handlerCount += 1;
        res.json({ ok: true, count: handlerCount });
      }
    );

    const s1 = http.createServer(app1);
    await new Promise((r) => s1.listen(0, '127.0.0.1', r));
    const p1 = s1.address().port;

    let sessionId1;
    try {
      const ch = await makeRequest({ port: p1, path: '/api/v1/durable', method: 'POST', body: { q: 'hi' } });
      assert.equal(ch.statusCode, 402);
      sessionId1 = ch.json.session.sessionId;

      const paid = await makeRequest({
        port: p1,
        path: '/api/v1/durable',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sessionId1 },
        body: { q: 'hi' },
      });
      assert.equal(paid.statusCode, 200);
      assert.equal(paid.json?.count, 1);
    } finally {
      await new Promise((r) => s1.close(r));
      await storeInstance1.close();
    }

    // Recreate brand new TursoSessionStore + Express app pointing to the same database (simulated restart)
    const storeInstance2 = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}` }),
      cacheRetentionMs: 60000,
    });

    const app2 = express();
    app2.use(express.json());
    app2.post(
      '/api/v1/durable',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store: storeInstance2,
        maxCacheBytes: 64,
        cacheRetentionMs: 60000,
        verifier: async () => ({
          status: 'confirmed',
          confirmations: 6,
          txid: sharedTxid,
          amountZatoshis: 100000,
          amountZEC: '0.001',
        }),
      }),
      (req, res) => {
        handlerCount += 1;
        res.json({ ok: true, count: handlerCount });
      }
    );

    const s2 = http.createServer(app2);
    await new Promise((r) => s2.listen(0, '127.0.0.1', r));
    const p2 = s2.address().port;

    try {
      // Cached replay works seamlessly across restart without rerunning handler
      const replay = await makeRequest({
        port: p2,
        path: '/api/v1/durable',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sessionId1 },
        body: { q: 'hi' },
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.headers['x-cloakpay-replay'], 'idempotent-cached');
      assert.equal(replay.json?.count, 1);
      assert.equal(handlerCount, 1, 'Restart replay must not rerun handler');

      // New session attempting to reuse sharedTxid after restart is rejected with HTTP 409
      const ch2 = await makeRequest({ port: p2, path: '/api/v1/durable', method: 'POST', body: { q: 'steal' } });
      assert.equal(ch2.statusCode, 402);
      const replayAttack = await makeRequest({
        port: p2,
        path: '/api/v1/durable',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch2.json.session.sessionId },
        body: { q: 'steal' },
      });
      assert.equal(replayAttack.statusCode, 409);
      assert.match(replayAttack.json?.error, /Transaction replay detected/);
      assert.equal(handlerCount, 1);
      assert.equal(await storeInstance2.isTxidConsumed(sharedTxid), true);
    } finally {
      await new Promise((r) => s2.close(r));
      await storeInstance2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Unit / Local libSQL file] Concurrent txid redemption and multi-worker atomic execution lease', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_turso_race_'));
    const dbFile = path.join(tmpDir, 'race.db');

    const workerStore1 = new TursoSessionStore({ client: createClient({ url: `file:${dbFile}`, timeout: 5000 }) });
    const workerStore2 = new TursoSessionStore({ client: createClient({ url: `file:${dbFile}`, timeout: 5000 }) });

    try {
      await workerStore1.init();
      const sA = await workerStore1.createSession({ merchantAddress: mainnetAddress, network: 'mainnet' });
      const sB = await workerStore2.createSession({ merchantAddress: mainnetAddress, network: 'mainnet' });

      const raceTxid = 'race_txid_aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff666677778888';

      // Two workers concurrently racing to consume the exact same txid across two different sessions
      const results = await Promise.allSettled([
        workerStore1.confirmSessionPayment({ sessionId: sA.id, txid: raceTxid, paymentDetails: { amountZatoshis: 100000 } }),
        workerStore2.confirmSessionPayment({ sessionId: sB.id, txid: raceTxid, paymentDetails: { amountZatoshis: 100000 } }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Exactly one concurrent txid redemption may succeed');
      assert.equal(rejected.length, 1, 'Conflicting concurrent txid redemption must reject');

      // Atomic execution lease across separate workers for the winning session
      const winningSessionId = fulfilled[0].value.id;
      const leases = await Promise.all([
        workerStore1.beginExecution(winningSessionId),
        workerStore2.beginExecution(winningSessionId),
      ]);
      assert.equal(leases.filter((l) => l.acquired).length, 1, 'Exactly one worker may acquire execution lease');
    } finally {
      await workerStore1.close();
      await workerStore2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Unit / Local libSQL file] Bounded maxCacheBytes & cacheRetentionMs scrub sensitive bodies while keeping txid replay lock', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_turso_retention_'));
    const dbFile = path.join(tmpDir, 'retention.db');

    const retStore = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}` }),
      cacheRetentionMs: 5000,
    });

    try {
      const s = await retStore.createSession({ merchantAddress: mainnetAddress, network: 'mainnet' });
      const txid = 'retention_txid_1234567890abcdef';
      await retStore.confirmSessionPayment({ sessionId: s.id, txid, paymentDetails: { amountZatoshis: 100000 } });
      await retStore.beginExecution(s.id);
      await retStore.completeSessionExecution({
        sessionId: s.id,
        replayable: true,
        cacheExceeded: false,
        cachedResult: { status: 200, contentType: 'application/json', body: '{"secret":"sensitive"}' },
        now: 1_000_000,
      });

      // Before retention expires: cached body is available
      const within = await retStore.getSession(s.id, { now: 1_002_000 });
      assert.equal(within.cachedResult?.body, '{"secret":"sensitive"}');

      // After retention expires: cached body is scrubbed, cacheExpired=true, txid still consumed permanently
      const expired = await retStore.getSession(s.id, { now: 1_006_000 });
      assert.equal(expired.cachedResult, null);
      assert.equal(expired.cacheExpired, true);
      assert.equal(await retStore.isTxidConsumed(txid), true);

      // Re-reading confirms DB column itself was scrubbed to NULL
      const afterScrub = await retStore.getSession(s.id, { now: 1_006_500 });
      assert.equal(afterScrub.cachedResult, null);
    } finally {
      await retStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Mocked Turso DB] Database failure fails closed with HTTP 503 and never leaks credentials or runs handler', async () => {
    const origUrl = process.env.TURSO_DATABASE_URL;
    const origToken = process.env.TURSO_AUTH_TOKEN;
    process.env.TURSO_DATABASE_URL = 'libsql://secret-db.turso.io';
    process.env.TURSO_AUTH_TOKEN = 'super-secret-turso-token-12345';

    let dbErrorCalls = 0;
    const failingMockClient = {
      execute: async () => {
        throw new Error(`Connection to ${process.env.TURSO_DATABASE_URL} failed with Bearer ${process.env.TURSO_AUTH_TOKEN}`);
      },
      transaction: async () => {
        throw new Error('Transaction failed');
      },
    };

    const failingStore = new TursoSessionStore({ client: failingMockClient });
    const failingApp = express();
    failingApp.use(express.json());
    failingApp.post(
      '/api/v1/db-fail',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store: failingStore,
        verifier: async () => null,
      }),
      (req, res) => {
        dbErrorCalls += 1;
        res.json({ ok: true });
      }
    );

    const sFail = http.createServer(failingApp);
    await new Promise((r) => sFail.listen(0, '127.0.0.1', r));
    const pFail = sFail.address().port;

    try {
      const res = await makeRequest({ port: pFail, path: '/api/v1/db-fail', method: 'POST', body: {} });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json?.error, 'Session Store Unavailable');
      assert.equal(dbErrorCalls, 0, 'Handler must never execute when Turso DB errors');
      assert.ok(!res.body.includes('secret-db.turso.io'), 'Must never leak TURSO_DATABASE_URL');
      assert.ok(!res.body.includes('super-secret-turso-token-12345'), 'Must never leak TURSO_AUTH_TOKEN');
    } finally {
      await new Promise((r) => sFail.close(r));
      if (origUrl !== undefined) process.env.TURSO_DATABASE_URL = origUrl;
      else delete process.env.TURSO_DATABASE_URL;
      if (origToken !== undefined) process.env.TURSO_AUTH_TOKEN = origToken;
      else delete process.env.TURSO_AUTH_TOKEN;
    }
  });

  await check('[Unit / Local libSQL file] Recoverable execution leases: concurrent reclaim + stale worker fencing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_lease_reclaim_'));
    const dbFile = path.join(tmpDir, 'lease.db');

    const w1Store = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}`, timeout: 5000 }),
      executionLeaseMs: 1000,
    });
    const w2Store = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}`, timeout: 5000 }),
      executionLeaseMs: 1000,
    });

    try {
      const s = await w1Store.createSession({ merchantAddress: mainnetAddress, network: 'mainnet', now: 10_000 });
      await w1Store.confirmSessionPayment({
        sessionId: s.id,
        txid: 'lease_txid_1111222233334444',
        paymentDetails: { amountZatoshis: 100000 },
        now: 10_000,
      });

      // Worker 1 acquires initial lease at t = 10_000 (expires at 11_000)
      const lease1 = await w1Store.beginExecution(s.id, { now: 10_000, leaseMs: 1000 });
      assert.equal(lease1.acquired, true);
      assert.ok(lease1.leaseToken);

      // Before lease expiry (t = 10_500): Worker 2 cannot acquire
      const blocked = await w2Store.beginExecution(s.id, { now: 10_500, leaseMs: 1000 });
      assert.equal(blocked.acquired, false);

      // After lease expiry (t = 11_500): two concurrent workers race to reclaim -> ONLY ONE wins
      const reclaimRace = await Promise.all([
        w1Store.beginExecution(s.id, { now: 11_500, leaseMs: 1000 }),
        w2Store.beginExecution(s.id, { now: 11_500, leaseMs: 1000 }),
      ]);
      const winners = reclaimRace.filter((r) => r.acquired);
      const losers = reclaimRace.filter((r) => !r.acquired);
      assert.equal(winners.length, 1, 'Exactly one worker may reclaim an expired lease');
      assert.equal(losers.length, 1);

      // Stale Worker 1 cannot complete with its old leaseToken
      await assert.rejects(
        () =>
          w1Store.completeSessionExecution({
            sessionId: s.id,
            leaseToken: lease1.leaseToken,
            cachedResult: { status: 200, body: 'stale-write' },
          }),
        /STALE_EXECUTION_LEASE/
      );

      // Winning worker completes cleanly with the new leaseToken
      await w2Store.completeSessionExecution({
        sessionId: s.id,
        leaseToken: winners[0].leaseToken,
        cachedResult: { status: 200, contentType: 'application/json', body: '{"winner":true}' },
        now: 11_600,
      });
      const finalSession = await w2Store.getSession(s.id, { now: 11_600 });
      assert.equal(finalSession.executionState, 'completed');
      assert.equal(finalSession.cachedResult?.body, '{"winner":true}');
    } finally {
      await w1Store.close();
      await w2Store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Unit / Local libSQL file] Throttled purge removes expired cached bodies automatically and keeps txids; cacheRetentionMs: 0 gives clear reason', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_autopurge_'));
    const dbFile = path.join(tmpDir, 'autopurge.db');

    const storeZero = new TursoSessionStore({
      client: createClient({ url: `file:${dbFile}` }),
      cacheRetentionMs: 0,
      purgeIntervalMs: 0,
    });

    let zeroHandlerCalls = 0;
    const zeroApp = express();
    zeroApp.use(express.json());
    zeroApp.post(
      '/api/v1/no-cache',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store: storeZero,
        cacheRetentionMs: 0,
        minConfirmations: 6,
        verifier: async () => ({
          status: 'confirmed',
          confirmations: 6,
          txid: 'zero_ret_txid_1234',
          amountZatoshis: 100000,
          amountZEC: '0.001',
        }),
      }),
      (req, res) => {
        zeroHandlerCalls += 1;
        res.json({ secret: 'ephemeral-only' });
      }
    );

    const zSrv = http.createServer(zeroApp);
    await new Promise((r) => zSrv.listen(0, '127.0.0.1', r));
    const zPort = zSrv.address().port;

    try {
      const ch = await makeRequest({ port: zPort, path: '/api/v1/no-cache', method: 'POST', body: {} });
      const first = await makeRequest({
        port: zPort,
        path: '/api/v1/no-cache',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch.json.session.sessionId },
        body: {},
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json?.secret, 'ephemeral-only');

      // Retry with cacheRetentionMs: 0 must report response_caching_disabled (NOT response_exceeded_max_cache_bytes)
      const retry = await makeRequest({
        port: zPort,
        path: '/api/v1/no-cache',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch.json.session.sessionId },
        body: {},
      });
      assert.equal(retry.statusCode, 409);
      assert.equal(retry.json?.reason, 'response_caching_disabled');
      assert.equal(zeroHandlerCalls, 1);

      // Verify automatic throttled purge on subsequent session creation scrubs old cached bodies
      const sOther = await storeZero.createSession({ merchantAddress: mainnetAddress, network: 'mainnet', now: 1_000_000 });
      await storeZero.confirmSessionPayment({ sessionId: sOther.id, txid: 'keep_txid_forever', paymentDetails: { amountZatoshis: 100000 }, now: 1_000_000 });
      await storeZero.beginExecution(sOther.id, { now: 1_000_000 });
      await storeZero.completeSessionExecution({
        sessionId: sOther.id,
        cacheRetentionMs: 5000,
        cachedResult: { status: 200, body: 'sensitive-data' },
        now: 1_000_000,
      });

      // Trigger automatic purge via createSession at now = 1_010_000 without calling getSession(sOther.id)
      await storeZero.createSession({ merchantAddress: mainnetAddress, network: 'mainnet', now: 1_010_000 });
      const rawCheck = await storeZero.client.execute({
        sql: 'SELECT cached_body FROM cloakpay_sessions WHERE session_id = ?',
        args: [sOther.id],
      });
      assert.equal(rawCheck.rows[0].cached_body, null, 'Expired cached_body must be automatically scrubbed');
      assert.equal(await storeZero.isTxidConsumed('keep_txid_forever'), true, 'Consumed txids must never be purged');
    } finally {
      await new Promise((r) => zSrv.close(r));
      await storeZero.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Unit / Local libSQL file] Schema validation rejects incompatible tables and migrates v1 schemas cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_schema_check_'));
    const badDbFile = path.join(tmpDir, 'bad-schema.db');
    const v1DbFile = path.join(tmpDir, 'v1-schema.db');

    const badClient = createClient({ url: `file:${badDbFile}` });
    await badClient.execute('CREATE TABLE cloakpay_sessions (session_id TEXT)'); // missing PK and required columns
    const badStore = new TursoSessionStore({ client: badClient });
    await assert.rejects(() => badStore.init(), /Incompatible Turso schema/);
    await badStore.close();

    // v1 table missing execution_lease_expires_at / execution_lease_token migrates cleanly to v2
    const v1Client = createClient({ url: `file:${v1DbFile}` });
    await v1Client.execute(`CREATE TABLE cloakpay_schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
    await v1Client.execute(`CREATE TABLE cloakpay_sessions (
      session_id TEXT PRIMARY KEY, network TEXT NOT NULL, memo TEXT NOT NULL,
      amount_zatoshis INTEGER NOT NULL, amount_zec TEXT NOT NULL, merchant_address TEXT NOT NULL,
      route TEXT, method TEXT, request_hash TEXT, preset_id TEXT, locked_content TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'unpaid', execution_state TEXT NOT NULL DEFAULT 'unpaid',
      replayable INTEGER NOT NULL DEFAULT 1, cache_exceeded INTEGER NOT NULL DEFAULT 0,
      consumed_txid TEXT, consumed_at INTEGER, payment_details_json TEXT,
      cached_status INTEGER, cached_content_type TEXT, cached_body TEXT, cached_expires_at INTEGER,
      last_error_json TEXT
    )`);
    await v1Client.execute(`CREATE TABLE cloakpay_consumed_txids (
      txid TEXT PRIMARY KEY, session_id TEXT NOT NULL, consumed_at INTEGER NOT NULL, amount_zatoshis INTEGER NOT NULL
    )`);
    await v1Client.execute({
      sql: 'INSERT INTO cloakpay_schema_migrations (version, description, applied_at) VALUES (1, ?, ?)',
      args: ['v1', Date.now()],
    });

    const v2Store = new TursoSessionStore({ client: v1Client });
    await v2Store.init();
    const s = await v2Store.createSession({ merchantAddress: mainnetAddress, network: 'mainnet' });
    assert.ok(s.id.startsWith('sess_'));
    await v2Store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await check('[Unit] Scanner parseScannerOutput & matchShieldedTransfer fail closed on malformed output, mixed pools, and missing/zero blockheight', () => {
    // Missing/malformed output throws (never silently returns [])
    assert.throws(() => parseScannerOutput(''), /empty stdout/);
    assert.throws(() => parseScannerOutput('>> exit\n'), /missing value_transfers/);
    assert.throws(() => parseScannerOutput('{"value_transfers": [broken\n}\n{"height": 10}'), /invalid value_transfers JSON/);
    assert.throws(() => parseScannerOutput('{"value_transfers": []\n}\nno height here'), /missing chain height/);
    assert.throws(() => parseScannerOutput('{"value_transfers": []\n}\n{"height": 0}'), /invalid chain height/);

    const validParsed = parseScannerOutput('>> messages\n{\n  "value_transfers": []\n}\n{"height": 12345}\n>> quit');
    assert.deepEqual(validParsed, { valueTransfers: [], currentHeight: 12345 });

    // Mixed transparent + Orchard pool total is rejected
    assert.equal(
      matchShieldedTransfer(
        {
          kind: 'received',
          value: 100000,
          pools_received: ['Transparent', 'Orchard'],
          memos: ['cp_mainnet_abc'],
          status: 'confirmed',
          blockheight: 100,
          txid: 'tx1',
        },
        { expectedMemo: 'cp_mainnet_abc', expectedZatoshis: 100000, currentHeight: 110 }
      ),
      null
    );

    // Missing or zero blockheight on confirmed transfer is rejected
    assert.equal(
      matchShieldedTransfer(
        {
          kind: 'received',
          value: 100000,
          pools_received: ['Orchard'],
          memos: ['cp_mainnet_abc'],
          status: 'confirmed',
          blockheight: 0,
          txid: 'tx2',
        },
        { expectedMemo: 'cp_mainnet_abc', expectedZatoshis: 100000, currentHeight: 110 }
      ),
      null
    );

    // Valid Orchard-only transfer with positive blockheight succeeds
    const validMatch = matchShieldedTransfer(
      {
        kind: 'received',
        value: 100000,
        pools_received: ['Orchard'],
        memos: ['cp_mainnet_abc'],
        status: 'confirmed',
        blockheight: 105,
        txid: 'tx3',
      },
      { expectedMemo: 'cp_mainnet_abc', expectedZatoshis: 100000, currentHeight: 110 }
    );
    assert.equal(validMatch?.confirmations, 6);
  });

  console.log('\n[Part 8] Sidecar HTTP Client, Typed Validation & Verifier Contract (Mocked Only — Not Real Sidecar or Mainnet)');

  await check('[Mock HTTP] Verifier receives merchantAddress & minConfirmations; Mainnet mempool omits 1-confirmation claim', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_verifier_args_'));
    const dbFile = path.join(tmpDir, 'args.db');
    const store = new TursoSessionStore({ client: createClient({ url: `file:${dbFile}` }) });
    let capturedArgs = null;
    let handlerCalls = 0;

    const app = express();
    app.use(express.json());
    app.post(
      '/api/v1/args-check',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store,
        minConfirmations: 6,
        verifier: async (args) => {
          capturedArgs = args;
          return {
            status: 'mempool',
            txid: 'a'.repeat(64),
            amountZatoshis: 100000,
          };
        },
      }),
      (req, res) => {
        handlerCalls += 1;
        res.json({ ok: true });
      }
    );

    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const ch = await makeRequest({ port, path: '/api/v1/args-check', method: 'POST', body: {} });
      const res = await makeRequest({
        port,
        path: '/api/v1/args-check',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch.json.session.sessionId },
        body: {},
      });
      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.status, 'mempool');
      assert.equal(res.json?.requiredConfirmations, 6);
      assert.ok(res.json?.message?.includes('6 on-chain block confirmations'));
      assert.ok(!res.json?.message?.includes('Awaiting 1 '));
      assert.equal(handlerCalls, 0);
      assert.deepEqual(capturedArgs, {
        expectedMemo: ch.json.session.memo,
        expectedZatoshis: 100000,
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        minConfirmations: 6,
      });
    } finally {
      await new Promise((r) => srv.close(r));
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Mock HTTP] Sidecar client enforces env-only bearer auth, typed health/transfer validation, and fail-closed errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp_mock_sidecar_'));
    const dbFile = path.join(tmpDir, 'sidecar.db');
    const store = new TursoSessionStore({ client: createClient({ url: `file:${dbFile}` }) });

    // Refuses literal token options
    assert.throws(
      () => createSidecarClient({ scannerUrl: 'http://127.0.0.1:4100', merchantAddress: mainnetAddress, network: 'mainnet', token: 'inline-secret' }),
      /must not be passed as literal options/
    );

    const origUrl = process.env.ZCASH_SCANNER_URL;
    const origTok = process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR];
    const secretToken = 'mock_sidecar_secret_token_987654';
    process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR] = secretToken;

    let healthMode = 'ok';
    let transferMode = 'confirmed';
    let seenAuth = null;

    const mockSidecar = http.createServer(async (req, res) => {
      seenAuth = req.headers.authorization || null;
      if (req.url === '/v1/health') {
        if (healthMode === 'invalid_json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end('{not valid json');
        }
        if (healthMode === '500') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          return res.end(`Internal error with Bearer ${secretToken}`);
        }
        if (healthMode === 'timeout') {
          await new Promise((r) => setTimeout(r, 250));
          res.writeHead(200);
          return res.end('{}');
        }
        const base = {
          ready: true,
          ok: true,
          network: 'mainnet',
          merchantAddress: mainnetAddress,
          watchOnly: true,
          currentHeight: 2800010,
          lastSyncedAt: Date.now(),
          syncError: null,
        };
        if (healthMode === 'wrong_network') base.network = 'testnet';
        if (healthMode === 'wrong_address') base.merchantAddress = DEFAULT_TESTNET_MERCHANT_ADDRESS;
        if (healthMode === 'not_watch_only') base.watchOnly = false;
        if (healthMode === 'sync_error') base.syncError = 'lightwalletd connection reset';
        if (healthMode === 'stale') base.lastSyncedAt = Date.now() - 120_000;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(base));
      }

      if (req.url === '/v1/verify-transfer' && req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

        if (transferMode === 'invalid_json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end('<<<broken');
        }
        if (transferMode === '503') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          return res.end(`Backend failure Bearer ${secretToken}`);
        }
        if (transferMode === 'timeout') {
          await new Promise((r) => setTimeout(r, 250));
          res.writeHead(200);
          return res.end('{}');
        }

        const baseTx = {
          network: 'mainnet',
          merchantAddress: mainnetAddress,
          watchOnly: true,
          syncError: null,
          status: 'confirmed',
          txid: 'b'.repeat(64),
          memo: body.expectedMemo,
          amountZatoshis: body.expectedZatoshis,
          pools: ['Orchard'],
          blockHeight: 2800005,
          blockHash: 'c'.repeat(64),
          currentHeight: 2800010,
          confirmations: 6,
        };

        if (transferMode === 'wrong_network') baseTx.network = 'testnet';
        if (transferMode === 'wrong_address') baseTx.merchantAddress = 'u1wrongaddress000000000000000000000000000000000000000000000';
        if (transferMode === 'wrong_memo') baseTx.memo = 'cp_mainnet_tampered';
        if (transferMode === 'wrong_amount') baseTx.amountZatoshis = 99999;
        if (transferMode === 'bad_txid') baseTx.txid = 'not-hex';
        if (transferMode === 'mixed_pool') baseTx.pools = ['Transparent', 'Orchard'];
        if (transferMode === 'zero_height') {
          baseTx.blockHeight = 0;
          baseTx.confirmations = 6;
        }
        if (transferMode === 'bad_hash') baseTx.blockHash = 'xyz';
        if (transferMode === 'under_confirmed_claim') {
          baseTx.blockHeight = 2800008;
          baseTx.currentHeight = 2800010;
          baseTx.confirmations = 3;
        }
        if (transferMode === 'confirming_3') {
          baseTx.status = 'confirming';
          baseTx.blockHeight = 2800008;
          baseTx.currentHeight = 2800010;
          baseTx.confirmations = 3;
        }
        if (transferMode === 'sync_error') baseTx.syncError = 'sync stalled';

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(baseTx));
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => mockSidecar.listen(0, '127.0.0.1', r));
    const sidecarPort = mockSidecar.address().port;
    const sidecarUrl = `http://127.0.0.1:${sidecarPort}`;
    process.env.ZCASH_SCANNER_URL = sidecarUrl;

    const client = createSidecarClient({
      scannerUrl: sidecarUrl,
      network: 'mainnet',
      merchantAddress: mainnetAddress,
      minConfirmations: 6,
      timeoutMs: 80,
      maxAgeMs: 30_000,
    });

    let appHandlerCalls = 0;
    const app = express();
    app.use(express.json());
    app.post(
      '/api/v1/sidecar-gate',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        store,
        minConfirmations: 6,
        scannerUrl: sidecarUrl,
        sidecarTimeoutMs: 80,
      }),
      (req, res) => {
        appHandlerCalls += 1;
        res.json({ ok: true, txid: req.cloakPay.txid });
      }
    );
    const appSrv = http.createServer(app);
    await new Promise((r) => appSrv.listen(0, '127.0.0.1', r));
    const appPort = appSrv.address().port;

    try {
      // 1. Healthy sidecar -> getScannerStatus reports ready: true and sends env Bearer token
      const healthy = await client.getStatus();
      assert.equal(seenAuth, `Bearer ${secretToken}`);
      const statusOk = getScannerStatus('mainnet', { merchantAddress: mainnetAddress, sidecarStatus: healthy });
      assert.equal(statusOk.ready, true);
      assert.equal(statusOk.currentHeight, 2800010);
      assert.ok(!JSON.stringify(statusOk).includes(secretToken), 'Never leak bearer token');

      // 2. Failing /v1/health cases -> ready: false and no token leaks
      for (const badHealth of ['invalid_json', '500', 'timeout', 'wrong_network', 'wrong_address', 'not_watch_only', 'sync_error', 'stale']) {
        healthMode = badHealth;
        const h = await client.getStatus();
        assert.equal(h.ready, false, `Health mode "${badHealth}" must fail readiness`);
        assert.ok(!String(h.lastError).includes(secretToken), 'Error must redact bearer token');
        const st = getScannerStatus('mainnet', { merchantAddress: mainnetAddress, sidecarStatus: h });
        assert.equal(st.ready, false, `getScannerStatus must stay ready: false for "${badHealth}"`);
      }

      // Missing sidecarStatus even when ZCASH_SCANNER_URL is set -> ready: false
      const awaitingStatus = getScannerStatus('mainnet', { merchantAddress: mainnetAddress });
      assert.equal(awaitingStatus.ready, false);

      // 3. Challenge + failing /v1/verify-transfer cases -> middleware fails closed (503) & handler never runs
      const ch = await makeRequest({ port: appPort, path: '/api/v1/sidecar-gate', method: 'POST', body: {} });
      assert.equal(ch.statusCode, 402);
      const sid = ch.json.session.sessionId;

      for (const badTx of [
        'invalid_json',
        '503',
        'timeout',
        'wrong_network',
        'wrong_address',
        'wrong_memo',
        'wrong_amount',
        'bad_txid',
        'mixed_pool',
        'zero_height',
        'bad_hash',
        'under_confirmed_claim',
        'sync_error',
      ]) {
        transferMode = badTx;
        const r = await makeRequest({
          port: appPort,
          path: '/api/v1/sidecar-gate',
          method: 'POST',
          headers: { 'X-CloakPay-Session': sid },
          body: {},
        });
        assert.equal(r.statusCode, 503, `Transfer mode "${badTx}" must fail closed with 503`);
        assert.ok(!r.body.includes(secretToken), `503 response for "${badTx}" must never expose bearer token`);
        assert.equal(appHandlerCalls, 0);
      }

      // 4. Explicit 'confirming' at 3/6 Mainnet confirmations -> 402 (unlocked: false)
      transferMode = 'confirming_3';
      const confirmingRes = await makeRequest({
        port: appPort,
        path: '/api/v1/sidecar-gate',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: {},
      });
      assert.equal(confirmingRes.statusCode, 402);
      assert.equal(confirmingRes.json?.status, 'confirming');
      assert.equal(confirmingRes.json?.unlocked, false);
      assert.equal(appHandlerCalls, 0);

      // 5. Valid 6-confirmation Orchard transfer -> unlocks once and consumes txid
      transferMode = 'confirmed';
      const unlockedRes = await makeRequest({
        port: appPort,
        path: '/api/v1/sidecar-gate',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: {},
      });
      assert.equal(unlockedRes.statusCode, 200);
      assert.equal(unlockedRes.json?.txid, 'b'.repeat(64));
      assert.equal(appHandlerCalls, 1);

      // 6. Confirm duplicate-txid replay on a second session returns HTTP 409
      const ch2 = await makeRequest({ port: appPort, path: '/api/v1/sidecar-gate', method: 'POST', body: {} });
      assert.equal(ch2.statusCode, 402);
      const replayRes = await makeRequest({
        port: appPort,
        path: '/api/v1/sidecar-gate',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch2.json.session.sessionId },
        body: {},
      });
      assert.equal(replayRes.statusCode, 409);
      assert.equal(appHandlerCalls, 1);
    } finally {
      if (origUrl !== undefined) process.env.ZCASH_SCANNER_URL = origUrl;
      else delete process.env.ZCASH_SCANNER_URL;
      if (origTok !== undefined) process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR] = origTok;
      else delete process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR];
      await new Promise((r) => appSrv.close(r));
      await new Promise((r) => mockSidecar.close(r));
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await check('[Mock HTTP] Sidecar URL/transport rules, redirect rejection, maxResponseBytes cap, clock skew, confirming non-promotion & readiness integrity', async () => {
    const origUrl = process.env.ZCASH_SCANNER_URL;
    const origTok = process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR];
    const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;

    try {
      delete process.env.ZCASH_SCANNER_URL;
      delete process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR];
      delete process.env.ZCASH_MERCHANT_ADDRESS;

      // 1. Standalone client requires merchantAddress on ANY network (including testnet)
      assert.throws(
        () => createSidecarClient({ scannerUrl: 'http://127.0.0.1:4100', network: 'testnet' }),
        /Missing merchantAddress/
      );

      // 2. URL validation: rejects credentials, queries, fragments, dot-segments, non-root paths
      for (const badUrl of [
        'http://user:pass@127.0.0.1:4100',
        'http://127.0.0.1:4100?leak=1',
        'http://127.0.0.1:4100#frag',
        'http://127.0.0.1:4100/v1',
        'http://127.0.0.1:4100/..',
        'http://127.0.0.1:4100/.',
        'http://127.0.0.1:4100/%2e',
        'http://127.0.0.1:4100/%2e%2e',
        'http://127.0.0.1:4100//',
        'http://scanner.internal:4100', // non-loopback plain http forbidden
      ]) {
        assert.throws(
          () => createSidecarClient({ scannerUrl: badUrl, network: 'mainnet', merchantAddress: mainnetAddress }),
          /Invalid ZCASH_SCANNER_URL|Insecure ZCASH_SCANNER_URL/,
          `Must reject bad sidecar URL: ${badUrl}`
        );
      }

      // Non-loopback https:// requires bearer token in ZCASH_SCANNER_TOKEN
      assert.throws(
        () => createSidecarClient({ scannerUrl: 'https://scanner.internal', network: 'mainnet', merchantAddress: mainnetAddress }),
        /requires a configured bearer token/
      );
      process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR] = 'remote_tok_123';
      const remoteClient = createSidecarClient({
        scannerUrl: 'https://scanner.internal',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        fetchImpl: async () => new Response(JSON.stringify({ status: 'waiting', network: 'mainnet', merchantAddress: mainnetAddress, watchOnly: true }), { status: 200 }),
      });
      assert.equal(remoteClient.config.scannerUrl, 'https://scanner.internal');

      // Substring hostname/path doesn't false-reject valid URL (no hostname regex guessing)
      const customNameClient = createSidecarClient({
        scannerUrl: 'https://testnet-named-gateway.internal',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        fetchImpl: async () => new Response(JSON.stringify({ status: 'waiting', network: 'mainnet', merchantAddress: mainnetAddress, watchOnly: true }), { status: 200 }),
      });
      assert.equal(customNameClient.config.scannerUrl, 'https://testnet-named-gateway.internal');

      // 3. Rejects redirects (302) and oversized response bodies safely before JSON.parse
      let redirectFetchOpt = null;
      const redirectClient = createSidecarClient({
        scannerUrl: 'http://127.0.0.1:4100',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        fetchImpl: async (_url, init) => {
          redirectFetchOpt = init.redirect;
          return { ok: false, status: 302, redirected: true, body: { cancel: async () => { } } };
        },
      });
      await assert.rejects(
        () => redirectClient.verifyTransfer({ expectedMemo: 'm', expectedZatoshis: 100000 }),
        /redirect rejected/
      );
      assert.equal(redirectFetchOpt, 'error');

      let streamCancelled = false;
      const oversizedClient = createSidecarClient({
        scannerUrl: 'http://127.0.0.1:4100',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        maxResponseBytes: 64,
        fetchImpl: async () => {
          let readCount = 0;
          return {
            ok: true,
            status: 200,
            redirected: false,
            headers: new Headers(),
            body: {
              getReader() {
                return {
                  async read() {
                    readCount += 1;
                    if (readCount === 1) return { done: false, value: new Uint8Array(100).fill(65) };
                    return { done: true };
                  },
                  async cancel() {
                    streamCancelled = true;
                  },
                  releaseLock() { },
                };
              },
            },
          };
        },
      });
      await assert.rejects(
        () => oversizedClient.verifyTransfer({ expectedMemo: 'm', expectedZatoshis: 100000 }),
        /maxResponseBytes/
      );
      assert.equal(streamCancelled, true, 'Oversized response stream must be cancelled cleanly');

      // 4. Timestamp, calendar date & clock skew rejection + confirming non-promotion + blockHash preservation
      const nowMs = 1_700_000_000_000;
      for (const invalidDateStr of ['2026-11-25', '2026-02-30T00:00:00Z', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00Z']) {
        const badTimestampClient = createSidecarClient({
          scannerUrl: 'http://127.0.0.1:4100',
          network: 'mainnet',
          merchantAddress: mainnetAddress,
          fetchImpl: async () => new Response(JSON.stringify({
            ready: true,
            ok: true,
            network: 'mainnet',
            merchantAddress: mainnetAddress,
            watchOnly: true,
            currentHeight: 2800000,
            lastSyncedAt: invalidDateStr,
          }), { status: 200 }),
        });
        const badTsStatus = await badTimestampClient.getStatus({ now: nowMs });
        assert.equal(badTsStatus.ready, false, `Invalid timestamp "${invalidDateStr}" must be rejected`);
      }

      const futureSkewClient = createSidecarClient({
        scannerUrl: 'http://127.0.0.1:4100',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        fetchImpl: async () => new Response(JSON.stringify({
          ready: true,
          ok: true,
          network: 'mainnet',
          merchantAddress: mainnetAddress,
          watchOnly: true,
          currentHeight: 2800000,
          lastSyncedAt: nowMs + 10_000, // > 5000ms future skew
        }), { status: 200 }),
      });
      const skewStatus = await futureSkewClient.getStatus({ now: nowMs });
      assert.equal(skewStatus.ready, false);

      // Valid ISO-8601 timestamp succeeds & validates blockHash + confirming non-promotion
      const explicitConfirmingClient = createSidecarClient({
        scannerUrl: 'http://127.0.0.1:4100',
        network: 'mainnet',
        merchantAddress: mainnetAddress,
        minConfirmations: 6,
        fetchImpl: async (url) => {
          if (url.endsWith('/v1/health')) {
            return new Response(JSON.stringify({
              ready: true,
              ok: true,
              network: 'mainnet',
              merchantAddress: mainnetAddress,
              watchOnly: true,
              currentHeight: 2800010,
              lastSyncedAt: new Date(nowMs - 2000).toISOString(),
              syncError: null,
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            network: 'mainnet',
            merchantAddress: mainnetAddress,
            watchOnly: true,
            syncError: null,
            status: 'confirming', // explicit confirming even with 8 confirmations MUST NOT promote to confirmed
            txid: 'e'.repeat(64),
            memo: 'cp_mainnet_exact',
            amountZatoshis: 100000,
            pools: ['Orchard'],
            blockHeight: 2800003,
            blockHash: 'f'.repeat(64),
            currentHeight: 2800010,
            confirmations: 8,
          }), { status: 200 });
        },
      });
      const isoStatus = await explicitConfirmingClient.getStatus({ now: nowMs });
      assert.equal(isoStatus.ready, true);
      const confirmingResult = await explicitConfirmingClient.verifyTransfer({
        expectedMemo: 'cp_mainnet_exact',
        expectedZatoshis: 100000,
      });
      assert.equal(confirmingResult.status, 'confirming');
      assert.equal(confirmingResult.unlocked, false);
      assert.equal(confirmingResult.blockHash, 'f'.repeat(64));

      // 5. getScannerStatus rejects plain objects, symbol-forged objects, copied snapshots, mismatched endpoint snapshots, stale & invalid objects
      const pkgExports = await import('../src/index.mjs');
      assert.equal('SIDECAR_HEALTH_VERIFIED_TAG' in pkgExports, false, 'SIDECAR_HEALTH_VERIFIED_TAG must NOT be exported');

      process.env.ZCASH_MERCHANT_ADDRESS = mainnetAddress;
      assert.equal(
        getScannerStatus('mainnet', {
          merchantAddress: mainnetAddress,
          scannerUrl: 'http://127.0.0.1:4100',
          now: nowMs,
          maxAgeMs: 30_000,
          sidecarStatus: isoStatus,
        }).ready,
        true,
        'Authentic fresh snapshot from matching endpoint must be ready'
      );

      // Copied snapshot ({ ...isoStatus }) must fail closed
      const copiedStatus = getScannerStatus('mainnet', {
        merchantAddress: mainnetAddress,
        scannerUrl: 'http://127.0.0.1:4100',
        now: nowMs,
        maxAgeMs: 30_000,
        sidecarStatus: { ...isoStatus },
      });
      assert.equal(copiedStatus.ready, false, 'Copied snapshot must not verify');
      assert.equal(copiedStatus.verificationNotes.sidecarHealthChecked, false);

      // Snapshot from a different sidecar endpoint (:4101 vs :4100) must fail closed
      const wrongEndpointStatus = getScannerStatus('mainnet', {
        merchantAddress: mainnetAddress,
        scannerUrl: 'http://127.0.0.1:4101',
        now: nowMs,
        maxAgeMs: 30_000,
        sidecarStatus: isoStatus,
      });
      assert.equal(wrongEndpointStatus.ready, false, 'Snapshot from different scanner endpoint must fail closed');

      // Stale authentic snapshot -> ready: false
      assert.equal(
        getScannerStatus('mainnet', {
          merchantAddress: mainnetAddress,
          scannerUrl: 'http://127.0.0.1:4100',
          now: nowMs + 60_000,
          maxAgeMs: 30_000,
          sidecarStatus: isoStatus, // captured at nowMs - 2000 -> now 62s old -> stale!
        }).ready,
        false
      );

      // Forged plain object + legacy Symbol.for tag -> ready: false AND sidecarHealthChecked: false
      const fabricated = getScannerStatus('mainnet', {
        merchantAddress: mainnetAddress,
        scannerUrl: 'http://127.0.0.1:4100',
        now: nowMs,
        maxAgeMs: 30_000,
        sidecarStatus: {
          ready: true,
          watchOnly: true,
          network: 'mainnet',
          merchantAddress: mainnetAddress,
          currentHeight: 2800010,
          lastSyncedAtMs: nowMs - 1000,
          [Symbol.for('@cloakpay/sidecar-health-verified')]: true,
        },
      });
      assert.equal(fabricated.ready, false, 'Manually forged / Symbol.for-tagged status must NEVER report ready');
      assert.equal(fabricated.verificationNotes.walletNetworkVerified, false);
      assert.equal(fabricated.verificationNotes.addressMatchesUfvkVerified, false);
      assert.equal(fabricated.verificationNotes.sidecarHealthChecked, false);

      assert.equal(
        getScannerStatus('mainnet', {
          merchantAddress: mainnetAddress,
          scannerUrl: 'http://127.0.0.1:4100',
          now: nowMs,
          sidecarStatus: {
            ready: true,
            watchOnly: true,
            network: 'mainnet',
            merchantAddress: 'u1otheraddress0000000000000000000000000000000000000000000000000000000000000',
            currentHeight: 2800010,
            lastSyncedAtMs: nowMs - 1000,
          },
        }).ready,
        false
      );
      assert.equal(
        getScannerStatus('mainnet', {
          merchantAddress: mainnetAddress,
          scannerUrl: 'http://127.0.0.1:4100',
          now: nowMs,
          sidecarStatus: {
            ready: true,
            watchOnly: true,
            network: 'mainnet',
            merchantAddress: mainnetAddress,
            currentHeight: 0,
            lastSyncedAtMs: nowMs - 1000,
          },
        }).ready,
        false
      );
    } finally {
      if (origUrl !== undefined) process.env.ZCASH_SCANNER_URL = origUrl;
      else delete process.env.ZCASH_SCANNER_URL;
      if (origTok !== undefined) process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR] = origTok;
      else delete process.env[DEFAULT_SIDECAR_TOKEN_ENV_VAR];
      if (origAddr !== undefined) process.env.ZCASH_MERCHANT_ADDRESS = origAddr;
      else delete process.env.ZCASH_MERCHANT_ADDRESS;
    }
  });

  console.log(`\nTest Results: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test runner failure:', err);
  process.exit(1);
});
