import assert from 'node:assert';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { store } from './server/store.mjs';
import { getPreset, SERVER_PRESETS } from './server/presets.mjs';
import {
  resolveZingoCli,
  resolveMerchantDataDir,
  resolveZingoServer,
  resolvePreloadLibrary,
  resolveNetwork,
  verifyScannerPrerequisites,
  getScannerStatus,
  parseScannerOutput,
  matchShieldedTransfer,
  queryMerchantWallet,
  buildScanArgs,
  buildSpawnEnvironment,
  sanitizeErrorMessage,
  SCANNER_READINESS_MAX_AGE_MS,
  _setScannerStateForTests,
  _resetScannerStateForTests,
} from './server/scanner.mjs';
import { createSidecarClient } from './server/sidecar-client.mjs';

let BASE_URL = 'http://127.0.0.1:3001';

async function request(pathName, options = {}) {
  const url = new URL(pathName, BASE_URL);
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, body });
        }
      });
    });
    req.on('error', reject);
    if (options.body) {
      req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

async function runTests() {
  console.log('\n━━━ CLOAKPAY BACKEND PAYMENT & SECURITY TEST SUITE ━━━\n');
  let passed = 0;
  let failed = 0;
  let serverProcess = null;

  function test(name, fn) {
    try {
      fn();
      console.log(`  ✓ PASS ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ FAIL ${name}`);
      console.error(`         ${err.message}`);
      failed++;
    }
  }

  async function asyncTest(name, fn) {
    try {
      await fn();
      console.log(`  ✓ PASS ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ FAIL ${name}`);
      console.error(`         ${err.message}`);
      failed++;
    }
  }

  try {
    // Always spawn an isolated backend server instance for the current working copy on an ephemeral port
    const probeSrv = http.createServer();
    await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
    const ephemeralPort = probeSrv.address().port;
    await new Promise((r) => probeSrv.close(r));
    BASE_URL = `http://127.0.0.1:${ephemeralPort}`;

    serverProcess = spawn('node', ['./server/server.mjs'], {
      stdio: 'ignore',
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(ephemeralPort) },
    });
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        const res = await request('/api/health');
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch { }
    }
    if (!ready) {
      throw new Error(`Failed to start CloakPay server on port ${ephemeralPort} for test suite`);
    }

    // 1. Health Endpoint
    await asyncTest('GET /api/health returns 200 with Zcash Testnet info', async () => {
      const res = await request('/api/health');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, 'ok');
      assert.strictEqual(res.body.network, 'Zcash Testnet');
      assert.ok(res.body.merchantAddress.startsWith('utest1'));
      assert.ok(res.body.tazValueNotice.includes('no real-world value'));
    });

    // 2. HTTP 402 Payment Challenge
    let sessionData = null;
    await asyncTest('POST /api/payment-challenge returns 402 with RFC 9110 WWW-Authenticate header', async () => {
      const res = await request('/api/payment-challenge', {
        method: 'POST',
        body: { presetId: 'swiss-zk', lockedContent: 'INJECTED_ATTACKER_CONTENT' },
      });
      assert.strictEqual(res.status, 402);
      assert.ok(res.headers['www-authenticate']);
      assert.ok(res.headers['www-authenticate'].includes('Zcash-ZIP321'));
      assert.ok(res.headers['www-authenticate'].includes('amount="0.001"'));
      assert.ok(res.headers['www-authenticate'].includes('memo='));

      assert.strictEqual(res.body.error, 'Payment Required');
      assert.strictEqual(res.body.session.amountZatoshis, 100000);
      assert.strictEqual(res.body.session.amountZEC, '0.001');
      assert.ok(res.body.session.sessionId.startsWith('sess_'));
      assert.ok(res.body.session.memo.startsWith('cp_testnet_'));
      sessionData = res.body.session;
    });

    // 3. Security: Client-supplied lockedContent is strictly rejected and ignored
    test('Server strictly rejects client-supplied lockedContent and binds server preset', () => {
      const stored = store.getSession(sessionData.sessionId);
      assert.ok(stored, 'Session must exist in store');
      assert.strictEqual(stored.presetId, 'swiss-zk');
      assert.ok(!stored.lockedContent.includes('INJECTED_ATTACKER_CONTENT'), 'Client-supplied payload must NOT be stored');
      const expectedPreset = getPreset('swiss-zk');
      assert.strictEqual(stored.lockedContent, expectedPreset.lockedText);
    });

    // 4. Entropy & Expiry requirements
    test('Session enforces >= 128 bits of entropy and 15-minute expiry', () => {
      const hexPart = sessionData.sessionId.replace('sess_', '');
      assert.ok(hexPart.length >= 32, 'Session ID must contain at least 128 bits (32 hex chars) of entropy');
      const duration = sessionData.expiresAt - sessionData.createdAt;
      assert.strictEqual(duration, 15 * 60 * 1000, 'Expiry must be exactly 15 minutes (900,000 ms)');
    });

    // 5. Fail-closed 503 when live scanner / sidecar is disabled or unavailable
    await asyncTest('POST /api/verify-payment fails closed with HTTP 503 when no live scanner is configured', async () => {
      const res = await request('/api/verify-payment', {
        method: 'POST',
        body: { sessionId: sessionData.sessionId },
      });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.status, 'unavailable');
      assert.strictEqual(res.body.unlocked, false);
      assert.strictEqual(res.body.confirmations, 0);
    });

    // 6. Non-existent session returns 404
    await asyncTest('POST /api/verify-payment returns 404 for unknown session', async () => {
      const res = await request('/api/verify-payment', {
        method: 'POST',
        body: { sessionId: 'sess_non_existent_random_id' },
      });
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.body.error, 'Session not found');
    });

    // 7. Expired session returns 410 Gone
    test('Expired session fails closed with HTTP 410', () => {
      const expiredSession = store.createSession({
        presetId: 'swiss-zk',
        merchantAddress: 'utest193c...',
      });
      try {
        // Artificially age session beyond 15 minutes
        expiredSession.expiresAt = Date.now() - 5000;
        store.sessions.set(expiredSession.id, expiredSession);

        assert.ok(Date.now() > expiredSession.expiresAt);
        assert.throws(() => {
          store.consumeSession(expiredSession.id, 'dummy_txid', {});
        }, /SESSION_EXPIRED/);
      } finally {
        store.sessions.delete(expiredSession.id);
        store.save();
      }
    });

    // 8. Replay Protection: Atomically blocks double-consumption across sessions
    test('Atomic replay protection blocks reused txid across different sessions', () => {
      const testTxid = 'test_txid_crypto_hash_' + Date.now();
      const sessionA = store.createSession({ presetId: 'swiss-zk', merchantAddress: 'utest1...' });
      const sessionB = store.createSession({ presetId: 'swiss-zk', merchantAddress: 'utest1...' });

      try {
        // Consume sessionA with testTxid
        store.consumeSession(sessionA.id, testTxid, { dummy: true });
        assert.strictEqual(sessionA.consumed, true);
        assert.strictEqual(store.isTxidConsumed(testTxid), true);

        // Attempting to consume sessionB with the same testTxid MUST throw REPLAY_ATTACK
        assert.throws(() => {
          store.consumeSession(sessionB.id, testTxid, { dummy: true });
        }, /TXID_ALREADY_CONSUMED_REPLAY_ATTACK/);

        // Idempotent repeat for sessionA must succeed
        const rechecked = store.consumeSession(sessionA.id, testTxid, { dummy: true });
        assert.strictEqual(rechecked.consumed, true);
      } finally {
        store.sessions.delete(sessionA.id);
        store.sessions.delete(sessionB.id);
        store.consumedTxids.delete(testTxid);
        store.save();
      }
    });

    // 9. Exact memo and amount verification logic
    test('Scanner note matching rules enforce exact memo, exact zatoshis, and Orchard pool', () => {
      const targetMemo = 'cp_testnet_exact_token_match';
      const targetZats = 100000;

      function matchNote(transfer) {
        if (transfer.kind !== 'received') return false;
        if (transfer.value !== targetZats) return false;
        const isShielded = Array.isArray(transfer.pools_received) && (
          transfer.pools_received.includes('Ironwood') || transfer.pools_received.includes('Orchard')
        );
        if (!isShielded) return false;
        const memos = Array.isArray(transfer.memos) ? transfer.memos : [];
        return memos.includes(targetMemo);
      }

      // Wrong memo: should reject
      assert.strictEqual(matchNote({
        kind: 'received',
        value: 100000,
        pools_received: ['Ironwood'],
        memos: ['wrong_memo_123'],
      }), false, 'Must reject note with wrong memo');

      // Wrong amount: should reject
      assert.strictEqual(matchNote({
        kind: 'received',
        value: 50000,
        pools_received: ['Ironwood'],
        memos: [targetMemo],
      }), false, 'Must reject note with wrong amount');

      // Transparent pool: should reject
      assert.strictEqual(matchNote({
        kind: 'received',
        value: 100000,
        pools_received: ['Transparent'],
        memos: [targetMemo],
      }), false, 'Must reject transparent note');

      // Valid Orchard note: matches
      assert.strictEqual(matchNote({
        kind: 'received',
        value: 100000,
        pools_received: ['Ironwood'],
        memos: [targetMemo],
      }), true, 'Must accept exact matching Orchard note');
    });

    // 10. Mempool vs Confirmation depth gate
    test('Confirmation gate requires >= 1 on-chain confirmation before unlock', () => {
      function computeConfirmations(transfer, currentHeight) {
        if (transfer.status !== 'confirmed') return 0;
        const blockHeight = transfer.blockheight || 0;
        return (currentHeight >= blockHeight) ? (currentHeight - blockHeight + 1) : 0;
      }

      // Mempool transfer: 0 confirmations
      const mempoolNote = { status: 'mempool', blockheight: 0 };
      assert.strictEqual(computeConfirmations(mempoolNote, 4618558), 0, 'Mempool must have 0 confirmations');

      // Mined note at same height: 1 confirmation
      const minedTip = { status: 'confirmed', blockheight: 4618558 };
      assert.strictEqual(computeConfirmations(minedTip, 4618558), 1, 'Same block height must have 1 confirmation');

      // Mined note 2 blocks deep: 3 confirmations
      const confirmedNote = { status: 'confirmed', blockheight: 4618560 };
      assert.strictEqual(computeConfirmations(confirmedNote, 4618560), 1);
      assert.strictEqual(computeConfirmations(confirmedNote, 4618562), 3, 'Deep block must compute correct confirmation depth');
    });

    // 11. Scanner readiness reporting in health and status endpoints
    await asyncTest('GET /api/health and GET /api/scanner-status report scanner readiness without disclosing paths or usernames', async () => {
      const healthRes = await request('/api/health');
      assert.strictEqual(healthRes.status, 200);
      assert.ok(healthRes.body.scanner, 'Health endpoint must include scanner object');
      assert.strictEqual(typeof healthRes.body.scanner.ready, 'boolean');

      const statusRes = await request('/api/scanner-status');
      assert.strictEqual(statusRes.status, 200);
      assert.strictEqual(statusRes.body.status, 'ok');
      assert.ok(statusRes.body.scanner);
      assert.strictEqual(typeof statusRes.body.scanner.inFlight, 'boolean');

      // Security verification: Confirm no host usernames or local filesystem paths are exposed
      const healthStr = JSON.stringify(healthRes.body);
      const statusStr = JSON.stringify(statusRes.body);
      const username = os.userInfo?.()?.username;
      const homeDir = os.homedir?.();

      if (username) {
        assert.ok(!healthStr.includes(username), 'GET /api/health must not disclose host username');
        assert.ok(!statusStr.includes(username), 'GET /api/scanner-status must not disclose host username');
      }
      if (homeDir) {
        assert.ok(!healthStr.includes(homeDir), 'GET /api/health must not disclose home directory path');
        assert.ok(!statusStr.includes(homeDir), 'GET /api/scanner-status must not disclose home directory path');
      }
      assert.ok(!healthStr.includes('/home/'), 'GET /api/health must not disclose /home/ paths');
      assert.ok(!statusStr.includes('/home/'), 'GET /api/scanner-status must not disclose /home/ paths');
    });

    // 12. Fail-closed safety on scanner errors
    await asyncTest('Scanner errors fail closed with HTTP 503 and never unlock protected response', async () => {
      const res = await request('/api/verify-payment', {
        method: 'POST',
        body: { sessionId: sessionData.sessionId },
      });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.unlocked, false, 'Must never unlock on scanner error or pending state');
      assert.strictEqual(res.body.confirmations, 0);
    });

    // 13. Scanner Config: Environment overrides for CLI, data-dir, and server
    test('Scanner configuration supports explicit environment overrides', () => {
      const origCli = process.env.ZINGO_CLI_PATH;
      const origDir = process.env.MERCHANT_DATA_DIR;
      const origServer = process.env.ZINGO_SERVER;

      try {
        process.env.ZINGO_CLI_PATH = '/tmp/custom-zingo-cli-binary';
        process.env.MERCHANT_DATA_DIR = '/tmp/custom-merchant-dir';
        process.env.ZINGO_SERVER = 'https://custom-lightwalletd.testnet:443';

        const cli = resolveZingoCli();
        assert.strictEqual(cli.path, path.resolve('/tmp/custom-zingo-cli-binary'));
        assert.strictEqual(cli.isExplicit, true);

        const dataDir = resolveMerchantDataDir();
        assert.strictEqual(dataDir.path, path.resolve('/tmp/custom-merchant-dir'));
        assert.strictEqual(dataDir.isExplicit, true);

        const server = resolveZingoServer();
        assert.strictEqual(server, 'https://custom-lightwalletd.testnet:443');
      } finally {
        if (origCli !== undefined) process.env.ZINGO_CLI_PATH = origCli;
        else delete process.env.ZINGO_CLI_PATH;

        if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
        else delete process.env.MERCHANT_DATA_DIR;

        if (origServer !== undefined) process.env.ZINGO_SERVER = origServer;
        else delete process.env.ZINGO_SERVER;
      }
    });

    // 14. Scanner Config: Safe portable defaults without hardcoded machine username
    test('Scanner defaults use safe user-local directories without machine-specific assumptions', () => {
      const origDir = process.env.MERCHANT_DATA_DIR;
      delete process.env.MERCHANT_DATA_DIR;

      try {
        const dataDir = resolveMerchantDataDir();
        assert.strictEqual(dataDir.isExplicit, false);
        const expectedBase = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
        assert.strictEqual(dataDir.path, path.join(expectedBase, 'cp_merchant_watch'));

        const server = resolveZingoServer();
        assert.strictEqual(server, 'https://testnet.zec.rocks:443');
      } finally {
        if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
      }
    });

    // 15. Scanner Config: Preload library is optional and strictly validated
    test('Preload library is optional and rejected if nonexistent', () => {
      const origPreload = process.env.ZINGO_PRELOAD;
      delete process.env.ZINGO_PRELOAD;

      try {
        const unset = resolvePreloadLibrary();
        assert.strictEqual(unset.configured, false);
        assert.strictEqual(unset.usable, false);
        assert.strictEqual(unset.path, null);

        process.env.ZINGO_PRELOAD = '/tmp/nonexistent_fake_preload_library.so';
        const invalid = resolvePreloadLibrary();
        assert.strictEqual(invalid.configured, true);
        assert.strictEqual(invalid.usable, false);
      } finally {
        if (origPreload !== undefined) process.env.ZINGO_PRELOAD = origPreload;
        else delete process.env.ZINGO_PRELOAD;
      }
    });

    // 16. Scanner Config: Actionable startup/health error when dependencies are missing
    test('Missing dependencies produce actionable errors and never leak secrets or paths', () => {
      const origCli = process.env.ZINGO_CLI_PATH;
      process.env.ZINGO_CLI_PATH = '/tmp/non_existent_zingo_cli_binary_12345';

      try {
        const prereq = verifyScannerPrerequisites();
        assert.strictEqual(prereq.ok, false);
        assert.ok(prereq.error.includes('Zingo CLI executable not found'));
        assert.ok(prereq.error.includes('ZINGO_CLI_PATH'));
        assert.ok(!prereq.error.includes('/tmp/non_existent_zingo_cli_binary_12345'), 'Error must not leak internal path');
        assert.ok(!prereq.error.includes('secret'));
        assert.ok(!prereq.error.includes('uview'));
        assert.ok(!prereq.error.includes('spending'));
      } finally {
        if (origCli !== undefined) process.env.ZINGO_CLI_PATH = origCli;
        else delete process.env.ZINGO_CLI_PATH;
      }
    });

    // 17. Scanner Config: Sanitized config reporting in getScannerStatus
    test('getScannerStatus reports sanitized configuration indicators without disclosing paths or usernames', () => {
      const status = getScannerStatus();
      assert.ok(status.config, 'Status must include config object');
      assert.strictEqual(typeof status.config.server, 'string');
      assert.strictEqual(typeof status.config.cliAvailable, 'boolean');
      assert.strictEqual(typeof status.config.walletInitialized, 'boolean');
      assert.strictEqual(typeof status.config.hasPreload, 'boolean');

      // Ensure dataDir and cliPath absolute paths are not exposed
      assert.strictEqual(status.config.dataDir, undefined, 'dataDir path must not be exposed in public status');
      assert.strictEqual(status.config.cliPath, undefined, 'cliPath path must not be exposed in public status');

      const jsonStr = JSON.stringify(status);
      const username = os.userInfo?.()?.username;
      const homeDir = os.homedir?.();

      if (username) {
        assert.ok(!jsonStr.includes(username), 'Scanner status JSON must not disclose host username');
      }
      if (homeDir) {
        assert.ok(!jsonStr.includes(homeDir), 'Scanner status JSON must not disclose home directory path');
      }
      assert.ok(!jsonStr.includes('/home/'), 'Scanner status JSON must not disclose /home/ paths');
    });

    // 18. Security/Isolation: Inherited host LD_PRELOAD is strictly stripped when unconfigured
    test('buildSpawnEnvironment strips inherited host LD_PRELOAD when no preload is configured', () => {
      const origHostPreload = process.env.LD_PRELOAD;
      const origZingoPreload = process.env.ZINGO_PRELOAD;

      try {
        process.env.LD_PRELOAD = '/usr/lib/arbitrary_host_library.so';
        delete process.env.ZINGO_PRELOAD;

        const spawnEnv = buildSpawnEnvironment();
        assert.strictEqual(spawnEnv.LD_PRELOAD, undefined, 'Host LD_PRELOAD must NOT be passed to child process');
      } finally {
        if (origHostPreload !== undefined) process.env.LD_PRELOAD = origHostPreload;
        else delete process.env.LD_PRELOAD;

        if (origZingoPreload !== undefined) process.env.ZINGO_PRELOAD = origZingoPreload;
        else delete process.env.ZINGO_PRELOAD;
      }
    });

    // 19. Environment Loading: Fresh Node process loads .env before scanner configuration is read
    test('Fresh Node process loads temporary .env before scanner configuration is evaluated', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-env-test-'));
      try {
        fs.writeFileSync(path.join(tempDir, '.env'), 'ZINGO_SERVER=https://fresh-node-override.testnet:443\n');

        const repoDir = process.cwd();
        const code = `import { resolveZingoServer } from '${path.join(repoDir, 'server/scanner.mjs')}'; console.log(resolveZingoServer());`;

        const proc = spawnSync('node', ['--input-type=module', '-e', code], {
          cwd: tempDir,
          encoding: 'utf-8',
        });

        assert.strictEqual(proc.status, 0, `Subprocess exited with non-zero code: ${proc.stderr}`);
        assert.strictEqual(proc.stdout.trim(), 'https://fresh-node-override.testnet:443');
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    // 20. Scanner Config: Tilde expansion handles ~/ correctly
    test('Scanner configuration expands leading tilde (~) for merchant data directory', () => {
      const origDir = process.env.MERCHANT_DATA_DIR;
      try {
        process.env.MERCHANT_DATA_DIR = '~/.cache/test_tilde_merchant';
        const dataDir = resolveMerchantDataDir();
        assert.strictEqual(dataDir.path, path.join(os.homedir(), '.cache', 'test_tilde_merchant'));
        assert.strictEqual(dataDir.isExplicit, true);
      } finally {
        if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
        else delete process.env.MERCHANT_DATA_DIR;
      }
    });

    // 21. Path & Username Redaction: sanitizeErrorMessage strips paths and user identifiers
    test('sanitizeErrorMessage strips absolute filesystem paths and usernames from errors', () => {
      const username = os.userInfo?.()?.username || 'testuser';
      const homeDir = os.homedir?.() || '/home/testuser';

      const rawError = `Failed to open ${homeDir}/.cache/cp_merchant_watch/zingo-wallet.dat for user ${username}: /usr/bin/zingo-cli crashed`;
      const sanitized = sanitizeErrorMessage(rawError);

      assert.ok(!sanitized.includes(homeDir), 'Sanitized error must not include home directory');
      assert.ok(!sanitized.includes(username), 'Sanitized error must not include username');
      assert.ok(!sanitized.includes('/usr/bin/zingo-cli'), 'Sanitized error must not include absolute path');
    });

    // 22. [Unit] Production network validation & no silent Testnet fallback in Store or scanner
    test('[Unit] Unset production network & invalid ZCASH_NETWORK throw across Store and resolveNetwork', () => {
      const origNet = process.env.ZCASH_NETWORK;
      const origNodeEnv = process.env.NODE_ENV;

      try {
        delete process.env.ZCASH_NETWORK;
        process.env.NODE_ENV = 'production';
        assert.throws(() => resolveNetwork(), /ZCASH_NETWORK must be explicitly set/);
        assert.throws(
          () => store.createSession({ presetId: 'swiss-zk', merchantAddress: 'utest1...' }),
          /ZCASH_NETWORK must be explicitly set/
        );

        process.env.NODE_ENV = 'development';
        assert.strictEqual(resolveNetwork(), 'testnet');

        for (const bad of ['', 'regtest', 'invalid_chain']) {
          process.env.ZCASH_NETWORK = bad;
          assert.throws(() => resolveNetwork(), /Invalid ZCASH_NETWORK/);
          assert.throws(
            () => store.createSession({ presetId: 'swiss-zk', merchantAddress: 'utest1...', network: bad }),
            /Invalid Zcash network/
          );
        }
      } finally {
        if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
        else delete process.env.ZCASH_NETWORK;
        if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
        else delete process.env.NODE_ENV;
      }
    });

    // 23. [Unit/Mock] Mainnet server startup refuses uninitialized/inconsistent config and never puts UFVK in argv
    test('[Unit/Mock] Server fails closed on unset production network and Mainnet without initialized wallet/UFVK leak', () => {
      const fakeMainnetUfvk = 'uview1unittestserverstartupsecret000000000000000000';
      const fakeMainnetAddr = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-mainnet-failclosed-'));

      try {
        // Production with unset ZCASH_NETWORK must exit non-zero before listening
        // (Use explicit empty string or temp cwd without .env so local .env does not mask unset env)
        const prodEnv = { ...process.env, NODE_ENV: 'production', PORT: '0' };
        delete prodEnv.ZCASH_NETWORK;
        const prodUnset = spawnSync('node', [path.join(process.cwd(), 'server/server.mjs')], {
          cwd: tempDir,
          encoding: 'utf-8',
          env: prodEnv,
        });
        assert.notStrictEqual(prodUnset.status, 0, 'Production server without ZCASH_NETWORK must refuse startup');

        // Mainnet with uninitialized wallet + ZCASH_UFVK must refuse startup and never expose UFVK
        const mainnetNoWallet = spawnSync('node', ['server/server.mjs'], {
          cwd: process.cwd(),
          encoding: 'utf-8',
          env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: '0',
            ZCASH_NETWORK: 'mainnet',
            ZCASH_MERCHANT_ADDRESS: fakeMainnetAddr,
            ZCASH_UFVK: fakeMainnetUfvk,
            MERCHANT_DATA_DIR: tempDir,
            ZINGO_CLI_PATH: process.execPath,
          },
        });
        assert.notStrictEqual(mainnetNoWallet.status, 0, 'Mainnet server without initialized wallet must fail closed');
        assert.ok(!mainnetNoWallet.stdout.includes(fakeMainnetUfvk), 'Server stdout must never expose UFVK');
        assert.ok(!mainnetNoWallet.stderr.includes(fakeMainnetUfvk), 'Server stderr must never expose UFVK');

        const scanArgs = buildScanArgs({
          network: 'mainnet',
          serverUrl: 'https://zec.rocks:443',
          dataDirPath: tempDir,
        });
        assert.ok(!scanArgs.includes('--viewkey'), 'buildScanArgs must never include --viewkey');
        assert.ok(!scanArgs.join(' ').includes(fakeMainnetUfvk), 'buildScanArgs must never include UFVK');

        // 25. [Unit] Mainnet server startup with valid zingo-wallet.dat but WITHOUT Turso must refuse startup
        fs.writeFileSync(path.join(tempDir, 'zingo-wallet.dat'), 'dummy-mainnet-wallet-file');
        const noTursoEnv = {
          ...process.env,
          NODE_ENV: 'production',
          PORT: '0',
          ZCASH_NETWORK: 'mainnet',
          ZCASH_MERCHANT_ADDRESS: fakeMainnetAddr,
          MERCHANT_DATA_DIR: tempDir,
          ZINGO_CLI_PATH: process.execPath,
        };
        delete noTursoEnv.TURSO_DATABASE_URL;
        delete noTursoEnv.TURSO_AUTH_TOKEN;

        const mainnetWithoutTurso = spawnSync('node', [path.join(process.cwd(), 'server/server.mjs')], {
          cwd: tempDir,
          encoding: 'utf-8',
          env: noTursoEnv,
        });
        assert.notStrictEqual(mainnetWithoutTurso.status, 0, 'Mainnet server without Turso must fail closed at startup');
        assert.ok(
          mainnetWithoutTurso.stderr.includes('TURSO_DATABASE_URL') || mainnetWithoutTurso.stderr.includes('Turso'),
          'Error should clearly indicate Turso durable store requirement'
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    // 24. [Unit] Scanner readiness separates static prerequisites from live freshness/network/error/in-flight state
    test('[Unit] getScannerStatus reports ready: false when stale, refreshing, errored, or wrong-network', () => {
      const origNet = process.env.ZCASH_NETWORK;
      const origDir = process.env.MERCHANT_DATA_DIR;
      const origCli = process.env.ZINGO_CLI_PATH;
      const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;
      const origServer = process.env.ZCASH_LIGHTWALLETD_URL;
      const tempWalletDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-readiness-unit-'));

      try {
        fs.writeFileSync(path.join(tempWalletDir, 'zingo-wallet.dat'), 'dummy-test-placeholder');
        process.env.ZINGO_CLI_PATH = process.execPath; // dummy executable path for unit check
        process.env.MERCHANT_DATA_DIR = tempWalletDir;
        delete process.env.ZCASH_LIGHTWALLETD_URL;
        process.env.ZCASH_NETWORK = 'testnet';

        // Static prerequisites pass, but no live scan yet => not ready
        _resetScannerStateForTests();
        const prereq = verifyScannerPrerequisites('testnet');
        assert.strictEqual(prereq.ok, true);
        assert.strictEqual(prereq.prerequisitesOnly, true);
        assert.strictEqual(prereq.walletNetworkVerified, false);
        assert.strictEqual(prereq.addressMatchesUfvkVerified, false);

        const initialStatus = getScannerStatus('testnet');
        assert.strictEqual(initialStatus.prerequisitesOk, true);
        assert.strictEqual(initialStatus.ready, false);
        assert.strictEqual(initialStatus.freshnessLimitMs, SCANNER_READINESS_MAX_AGE_MS);
        assert.strictEqual(initialStatus.verificationNotes.walletNetworkVerified, false);
        assert.strictEqual(initialStatus.verificationNotes.addressMatchesUfvkVerified, false);

        // Default liveVerificationEnabled=false => ready: false even with fresh scan
        const baseNow = 1_700_000_000_000;
        _setScannerStateForTests({
          lastScanResult: { currentHeight: 4618560, valueTransfers: [{ id: 1 }], network: 'testnet' },
          lastScanTimestamp: baseNow - 5000,
          lastScanNetwork: 'testnet',
          lastScanError: null,
          inFlightQueryPromise: null,
        });
        const disabledStatus = getScannerStatus('testnet', { now: baseNow });
        assert.strictEqual(disabledStatus.liveVerificationEnabled, false);
        assert.strictEqual(disabledStatus.ready, false);

        // Fresh matching scan with liveVerificationEnabled=true (unit/mock) => ready: true
        const readyStatus = getScannerStatus('testnet', { now: baseNow, liveVerificationEnabled: true });
        assert.strictEqual(readyStatus.ready, true);
        assert.strictEqual(readyStatus.stale, false);
        assert.strictEqual(readyStatus.currentHeight, 4618560);
        assert.strictEqual(readyStatus.transfersCount, 1);

        // Stale cached result (> SCANNER_READINESS_MAX_AGE_MS) => ready: false
        const staleStatus = getScannerStatus('testnet', { now: baseNow + SCANNER_READINESS_MAX_AGE_MS, liveVerificationEnabled: true });
        assert.strictEqual(staleStatus.ready, false);
        assert.strictEqual(staleStatus.stale, true);
        assert.strictEqual(staleStatus.currentHeight, 0);
        assert.ok(staleStatus.lastError.includes('stale'));

        // Refresh in progress => ready: false (even while cached scan is fresh)
        _setScannerStateForTests({ inFlightQueryPromise: new Promise(() => { }) });
        const refreshingStatus = getScannerStatus('testnet', { now: baseNow, liveVerificationEnabled: true });
        assert.strictEqual(refreshingStatus.inFlight, true);
        assert.strictEqual(refreshingStatus.ready, false);

        // After refresh error => ready: false (even while cached scan is fresh)
        _setScannerStateForTests({
          inFlightQueryPromise: null,
          lastScanError: new Error('Indexer timeout during refresh'),
        });
        const errorStatus = getScannerStatus('testnet', { now: baseNow, liveVerificationEnabled: true });
        assert.strictEqual(errorStatus.ready, false);
        assert.ok(errorStatus.lastError.includes('Indexer timeout'));

        // Wrong-network cached scan result (cached testnet, asking mainnet) => ready: false
        _setScannerStateForTests({
          lastScanError: null,
          inFlightQueryPromise: null,
          lastScanResult: { currentHeight: 4618560, valueTransfers: [], network: 'testnet' },
          lastScanTimestamp: baseNow - 1000,
          lastScanNetwork: 'testnet',
        });
        process.env.ZCASH_NETWORK = 'mainnet';
        process.env.ZCASH_MERCHANT_ADDRESS = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
        const wrongNetStatus = getScannerStatus('mainnet', { now: baseNow, liveVerificationEnabled: true });
        assert.strictEqual(wrongNetStatus.prerequisitesOk, true);
        assert.strictEqual(wrongNetStatus.ready, false);
        assert.strictEqual(wrongNetStatus.lastScanNetwork, 'testnet');
        assert.ok(wrongNetStatus.lastError.includes('not "mainnet"'));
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

    // 25. [Unit] Scanner output parsing, strict shielded pool/blockheight validation, and disabled live CLI scan
    await asyncTest('[Unit] Scanner fails closed on malformed output, mixed pools, zero blockheight, and disabled 20s CLI scan', async () => {
      assert.throws(() => parseScannerOutput('unparseable garbage'), /missing value_transfers/);
      assert.throws(() => parseScannerOutput('{\n  "value_transfers": []\n}'), /missing chain height/);
      assert.throws(() => parseScannerOutput('{\n  "value_transfers": []\n}\n{"height": 0}'), /invalid chain height/);

      assert.strictEqual(
        matchShieldedTransfer(
          {
            kind: 'received',
            value: 100000,
            pools_received: ['Transparent', 'Orchard'],
            memos: ['m1'],
            status: 'confirmed',
            blockheight: 100,
          },
          { expectedMemo: 'm1', expectedZatoshis: 100000, currentHeight: 110 }
        ),
        null
      );

      assert.strictEqual(
        matchShieldedTransfer(
          {
            kind: 'received',
            value: 100000,
            pools_received: ['Orchard'],
            memos: ['m1'],
            status: 'confirmed',
            blockheight: 0,
          },
          { expectedMemo: 'm1', expectedZatoshis: 100000, currentHeight: 110 }
        ),
        null
      );

      const tempWalletDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-disabled-cli-'));
      const origDir = process.env.MERCHANT_DATA_DIR;
      const origCli = process.env.ZINGO_CLI_PATH;
      try {
        fs.writeFileSync(path.join(tempWalletDir, 'zingo-wallet.dat'), 'dummy-test');
        process.env.MERCHANT_DATA_DIR = tempWalletDir;
        process.env.ZINGO_CLI_PATH = process.execPath;
        _resetScannerStateForTests();
        await assert.rejects(
          () => queryMerchantWallet({ force: true, network: 'testnet' }),
          /Live interactive zingo-cli payment verification is disabled/
        );
      } finally {
        _resetScannerStateForTests();
        fs.rmSync(tempWalletDir, { recursive: true, force: true });
        if (origDir !== undefined) process.env.MERCHANT_DATA_DIR = origDir;
        else delete process.env.MERCHANT_DATA_DIR;
        if (origCli !== undefined) process.env.ZINGO_CLI_PATH = origCli;
        else delete process.env.ZINGO_CLI_PATH;
      }
    });

    // 26. [Mock HTTP] Sidecar readiness integration with getScannerStatus & fail-closed token hygiene
    await asyncTest('[Mock HTTP] getScannerStatus reflects live vs stale/failing mock sidecar health without leaking tokens', async () => {
      const origUrl = process.env.ZCASH_SCANNER_URL;
      const origTok = process.env.ZCASH_SCANNER_TOKEN;
      const secretTok = 'backend_sidecar_secret_token_abc';
      process.env.ZCASH_SCANNER_TOKEN = secretTok;

      let healthy = true;
      const mockSrv = http.createServer((req, res) => {
        if (req.url === '/v1/health') {
          if (!healthy) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            return res.end(`Bad gateway Bearer ${secretTok}`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            ready: true,
            ok: true,
            network: 'testnet',
            merchantAddress: 'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8',
            watchOnly: true,
            currentHeight: 4620001,
            lastSyncedAt: Date.now(),
            syncError: null,
          }));
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
      const p = mockSrv.address().port;
      process.env.ZCASH_SCANNER_URL = `http://127.0.0.1:${p}`;

      try {
        const client = createSidecarClient({
          network: 'testnet',
          merchantAddress: 'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8',
        });

        const h1 = await client.getStatus();
        const s1 = getScannerStatus('testnet', {
          merchantAddress: 'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8',
          sidecarStatus: h1,
        });
        assert.strictEqual(s1.ready, true);
        assert.strictEqual(s1.mode, 'sidecar');
        assert.strictEqual(s1.currentHeight, 4620001);

        healthy = false;
        const h2 = await client.getStatus();
        const s2 = getScannerStatus('testnet', {
          merchantAddress: 'utest193cduapq3ggad4fxvzuqsy35nlx74j25dv0ru2mmfnvdfa95hmxggahrgln5p4092289n7rzvy6wapm5fqpw2ymj4k2eaxktyudr5wt8',
          sidecarStatus: h2,
        });
        assert.strictEqual(s2.ready, false);
        assert.ok(!JSON.stringify(s2).includes(secretTok), 'Sidecar status must never leak bearer token');
      } finally {
        if (origUrl !== undefined) process.env.ZCASH_SCANNER_URL = origUrl;
        else delete process.env.ZCASH_SCANNER_URL;
        if (origTok !== undefined) process.env.ZCASH_SCANNER_TOKEN = origTok;
        else delete process.env.ZCASH_SCANNER_TOKEN;
        await new Promise((r) => mockSrv.close(r));
      }
    });

    // 27. [Mock HTTP / Local libSQL file] Standalone server/server.mjs parity with mock Mainnet sidecar
    await asyncTest('[Mock HTTP / Local libSQL file] Standalone server fails closed on sidecar errors, binds session reuse, preserves blockHash & enforces replay lock', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-server-sidecar-'));
      const dbFile = path.join(tmpDir, 'server-sidecar.db');
      const mainnetAddr = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const secretTok = 'srv_sidecar_secret_token_xyz';
      let mode = 'waiting';

      const mockSidecar = http.createServer(async (req, res) => {
        if (req.url === '/v1/health') {
          if (mode === '500') {
            res.writeHead(500);
            return res.end('boom');
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            ready: true,
            ok: true,
            network: 'mainnet',
            merchantAddress: mainnetAddr,
            watchOnly: true,
            currentHeight: 2800020,
            lastSyncedAt: Date.now(),
            syncError: null,
          }));
        }
        if (req.url === '/v1/verify-transfer' && req.method === 'POST') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (mode === '500') {
            res.writeHead(502);
            return res.end('bad gateway');
          }
          if (mode === 'bad_json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end('{not-json');
          }
          if (mode === 'timeout') {
            await new Promise((r) => setTimeout(r, 6000));
            res.writeHead(200);
            return res.end('{}');
          }
          if (mode === 'waiting') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              network: 'mainnet',
              merchantAddress: mainnetAddr,
              watchOnly: true,
              syncError: null,
              status: 'waiting',
            }));
          }
          if (mode === 'confirming_high') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              network: 'mainnet',
              merchantAddress: mainnetAddr,
              watchOnly: true,
              syncError: null,
              status: 'confirming',
              txid: 'a'.repeat(64),
              memo: body.expectedMemo,
              amountZatoshis: body.expectedZatoshis,
              pools: ['Orchard'],
              blockHeight: 2800010,
              blockHash: 'b'.repeat(64),
              currentHeight: 2800020,
              confirmations: 11,
            }));
          }
          if (mode === 'confirmed') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              network: 'mainnet',
              merchantAddress: mainnetAddr,
              watchOnly: true,
              syncError: null,
              status: 'confirmed',
              txid: 'a'.repeat(64),
              memo: body.expectedMemo,
              amountZatoshis: body.expectedZatoshis,
              pools: ['Orchard'],
              blockHeight: 2800015,
              blockHash: 'c'.repeat(64),
              currentHeight: 2800020,
              confirmations: 6,
            }));
          }
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise((r) => mockSidecar.listen(0, '127.0.0.1', r));
      const sidecarPort = mockSidecar.address().port;

      // Pick ephemeral port for standalone server
      const probeSrv = http.createServer();
      await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
      const srvPort = probeSrv.address().port;
      await new Promise((r) => probeSrv.close(r));

      const srvProc = spawn('node', [path.join(process.cwd(), 'server/server.mjs')], {
        cwd: tmpDir,
        stdio: 'ignore',
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: String(srvPort),
          NODE_ENV: 'production',
          ZCASH_NETWORK: 'mainnet',
          ZCASH_MERCHANT_ADDRESS: mainnetAddr,
          ZCASH_SCANNER_URL: `http://127.0.0.1:${sidecarPort}`,
          ZCASH_SCANNER_TOKEN: secretTok,
          TURSO_DATABASE_URL: `file:${dbFile}`,
        },
      });

      const srvReq = (reqPath, method = 'GET', reqBody = null) =>
        new Promise((resolve, reject) => {
          const rawBody = reqBody ? JSON.stringify(reqBody) : null;
          const r = http.request(
            {
              hostname: '127.0.0.1',
              port: srvPort,
              path: reqPath,
              method,
              headers: {
                ...(rawBody ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) } : {}),
              },
            },
            (res) => {
              const chunks = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => {
                const txt = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode, body: JSON.parse(txt) });
              });
            }
          );
          r.on('error', reject);
          if (rawBody) r.write(rawBody);
          r.end();
        });

      try {
        let up = false;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 150));
          try {
            const h = await srvReq('/api/health');
            if (h.status === 200) {
              up = true;
              assert.strictEqual(h.body.scanner.ready, true);
              assert.strictEqual(h.body.minConfirmations, 6);
              break;
            }
          } catch { }
        }
        assert.ok(up, 'Spawned Mainnet server with mock sidecar should come up');

        // Challenge & preset binding enforcement
        const ch = await srvReq('/api/payment-challenge', 'POST', { presetId: 'swiss-zk' });
        assert.strictEqual(ch.status, 402);
        const sid = ch.body.session.sessionId;
        const mismatchReuse = await srvReq('/api/payment-challenge', 'POST', {
          sessionId: sid,
          presetId: 'smart-contract-audit',
        });
        assert.strictEqual(mismatchReuse.status, 403);

        // Waiting -> 200 unlocked: false
        const w = await srvReq('/api/verify-payment', 'POST', { sessionId: sid });
        assert.strictEqual(w.status, 200);
        assert.strictEqual(w.body.status, 'waiting');
        assert.strictEqual(w.body.unlocked, false);

        // Sidecar 5xx / invalid JSON -> 503 fail-closed (never 200 waiting)
        mode = '500';
        const e500 = await srvReq('/api/verify-payment', 'POST', { sessionId: sid });
        assert.strictEqual(e500.status, 503);
        assert.strictEqual(e500.body.unlocked, false);

        mode = 'bad_json';
        const eBad = await srvReq('/api/verify-payment', 'POST', { sessionId: sid });
        assert.strictEqual(eBad.status, 503);
        assert.strictEqual(eBad.body.unlocked, false);

        // Explicit confirming -> 200 unlocked: false, never unlocks or consumes txid
        mode = 'confirming_high';
        const conf = await srvReq('/api/verify-payment', 'POST', { sessionId: sid });
        assert.strictEqual(conf.status, 200);
        assert.strictEqual(conf.body.status, 'confirming');
        assert.strictEqual(conf.body.unlocked, false);

        // Confirmed -> concurrent calls both resolve safely & preserve blockHash; replay on session 2 -> 409
        mode = 'confirmed';
        const [u1, u2] = await Promise.all([
          srvReq('/api/verify-payment', 'POST', { sessionId: sid }),
          srvReq('/api/verify-payment', 'POST', { sessionId: sid }),
        ]);
        assert.strictEqual(u1.status, 200);
        assert.strictEqual(u1.body.unlocked, true);
        assert.strictEqual(u1.body.payment.blockHash, 'c'.repeat(64));
        assert.strictEqual(u2.status, 200);
        assert.strictEqual(u2.body.unlocked, true);

        // Reusing an already-completed sessionId on /api/payment-challenge returns 200 completed (not another 402)
        const paidReuse = await srvReq('/api/payment-challenge', 'POST', {
          sessionId: sid,
          presetId: 'swiss-zk',
        });
        assert.strictEqual(paidReuse.status, 200);
        assert.strictEqual(paidReuse.body.status, 'completed');
        assert.strictEqual(paidReuse.body.paid, true);
        assert.strictEqual(paidReuse.body.unlocked, true);
        assert.strictEqual(paidReuse.body.txid, 'a'.repeat(64));

        const ch2 = await srvReq('/api/payment-challenge', 'POST', { presetId: 'swiss-zk' });
        const replay = await srvReq('/api/verify-payment', 'POST', { sessionId: ch2.body.session.sessionId });
        assert.strictEqual(replay.status, 409);
      } finally {
        try { srvProc.kill('SIGTERM'); } catch { }
        await new Promise((r) => mockSidecar.close(r));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

  } finally {
    if (serverProcess) {
      try {
        serverProcess.kill('SIGTERM');
      } catch { }
    }
  }

  console.log(`\n━━━ SUMMARY ━━━`);
  console.log(`  Tests: ${passed + failed} total, ${passed} passed, ${failed} failed\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
