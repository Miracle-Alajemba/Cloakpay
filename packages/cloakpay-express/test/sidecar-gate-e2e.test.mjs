import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  TursoSessionStore,
  cloakPayGate,
  createSidecarClient,
} from '../src/index.mjs';

const SYNTHETIC_MAINNET_ADDRESS = `u1${'q'.repeat(70)}`;
const SYNTHETIC_WRONG_MAINNET_ADDRESS = `u1${'p'.repeat(70)}`;
const SYNTHETIC_TOKEN = process.env.CLOAKPAY_TEST_SIDECAR_TOKEN || 'synthetic-test-sidecar-bearer-token';

function listenServer(appOrServer) {
  return new Promise((resolve, reject) => {
    const server = appOrServer instanceof http.Server
      ? appOrServer
      : http.createServer(appOrServer);
    server.listen(0, '127.0.0.1');
    server.once('listening', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
      });
    });
    server.once('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

/**
 * Ephemeral loopback HTTP double used only when running standalone via `npm test`
 * without an external Rust sidecar (`CLOAKPAY_TEST_SIDECAR_URL`).
 */
async function startContractSidecarDouble() {
  const state = {
    expectedToken: SYNTHETIC_TOKEN,
    health: {
      ok: true,
      ready: true,
      network: 'mainnet',
      merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
      watchOnly: true,
      currentHeight: 2_800_010,
      lastSyncedAt: 'NOW',
      syncError: null,
    },
    transfer: {
      mode: 'not_found',
      network: 'mainnet',
      merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
      txid: null,
      blockHeight: 2_800_005,
      blockHash: '2'.repeat(64),
      currentHeight: 2_800_010,
      confirmations: 0,
      errorMessage: null,
    },
  };

  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || '';
    if (authHeader !== `Bearer ${state.expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized', message: 'Missing or invalid Bearer token.' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ...state.health,
        lastSyncedAt: state.health.lastSyncedAt === 'NOW' ? new Date().toISOString() : state.health.lastSyncedAt,
      }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/verify-transfer') {
      const contentType = req.headers['content-type'] || '';
      if (!contentType.toLowerCase().startsWith('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_media_type', message: 'Content-Type must be application/json.' }));
        return;
      }

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (state.transfer.mode === 'scanner_error') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'scanner_not_ready',
            message: state.transfer.errorMessage || 'scanner initial sync or freshness check not ready',
          }));
          return;
        }
        if (state.transfer.mode === 'malformed_json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{not-valid-json');
          return;
        }
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'malformed_json', message: 'Invalid JSON' }));
          return;
        }
        const t = state.transfer;
        if (t.mode === 'not_found') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            network: t.network,
            merchantAddress: t.merchantAddress,
            watchOnly: true,
            syncError: null,
            status: 'not_found',
            currentHeight: t.currentHeight,
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          network: t.network,
          merchantAddress: t.merchantAddress,
          watchOnly: true,
          syncError: null,
          status: t.mode,
          txid: t.txid,
          memo: payload.expectedMemo,
          amountZatoshis: 100_000,
          pools: ['Orchard'],
          ...(t.mode === 'mempool' ? {} : { blockHeight: t.blockHeight, blockHash: t.blockHash }),
          currentHeight: t.currentHeight,
          confirmations: t.confirmations,
        }));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  const { url } = await listenServer(server);
  return { server, url, state };
}

async function run() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  }

  const externalSidecarUrl = process.env.CLOAKPAY_TEST_SIDECAR_URL || '';
  const externalCtrlUrl = process.env.CLOAKPAY_TEST_SIDECAR_CTRL_URL || '';
  const usingExternalRustSidecar = Boolean(externalSidecarUrl && externalCtrlUrl);

  console.log(
    `\n--- @cloakpay/express Mainnet Sidecar + Gate E2E (${usingExternalRustSidecar ? 'Rust Axum HTTP Server' : 'Standalone JS Double'}) ---\n`
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloakpay-sidecar-gate-e2e-'));
  const dbPath = path.join(tmpDir, 'cloakpay-e2e.db');
  const origEnv = {
    ZCASH_NETWORK: process.env.ZCASH_NETWORK,
    ZCASH_MERCHANT_ADDRESS: process.env.ZCASH_MERCHANT_ADDRESS,
    ZCASH_SCANNER_URL: process.env.ZCASH_SCANNER_URL,
    ZCASH_SCANNER_TOKEN: process.env.ZCASH_SCANNER_TOKEN,
    TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  };

  let jsSidecar = null;
  let activeSidecarUrl = externalSidecarUrl;
  let appServer;
  let store;

  async function configureSidecar(patch) {
    if (usingExternalRustSidecar) {
      const res = await fetch(externalCtrlUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      assert.equal(res.status, 200, 'test-only sidecar control update must succeed');
      return;
    }
    if (patch.health) {
      jsSidecar.state.health = { ...jsSidecar.state.health, ...patch.health };
    }
    if (patch.transfer) {
      jsSidecar.state.transfer = { ...jsSidecar.state.transfer, ...patch.transfer };
    }
  }

  try {
    if (!usingExternalRustSidecar) {
      jsSidecar = await startContractSidecarDouble();
      activeSidecarUrl = jsSidecar.url;
    }

    process.env.ZCASH_NETWORK = 'mainnet';
    process.env.ZCASH_MERCHANT_ADDRESS = SYNTHETIC_MAINNET_ADDRESS;
    process.env.ZCASH_SCANNER_URL = activeSidecarUrl;
    process.env.ZCASH_SCANNER_TOKEN = SYNTHETIC_TOKEN;
    process.env.TURSO_DATABASE_URL = `file:${dbPath}`;

    let handlerCalls = 0;
    store = new TursoSessionStore({ url: `file:${dbPath}` });
    const app = express();
    app.use(express.json());
    app.post(
      '/api/v1/inference',
      cloakPayGate({
        network: 'mainnet',
        merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
        amountZatoshis: 100_000,
        minConfirmations: 6,
        scannerUrl: activeSidecarUrl,
        store,
      }),
      (req, res) => {
        handlerCalls += 1;
        res.status(200).json({
          ok: true,
          txid: req.cloakPay.txid,
          confirmations: req.cloakPay.payment?.confirmations,
          handlerCalls,
        });
      }
    );

    const boundApp = await listenServer(app);
    appServer = boundApp.server;
    let currentAppUrl = boundApp.url;

    const requestBody = JSON.stringify({ prompt: 'verify mainnet orchard flow' });

    async function postChallenge() {
      const res = await fetch(`${currentAppUrl}/api/v1/inference`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });
      const json = await res.json();
      return { res, json };
    }

    async function postSession(sessionId) {
      const res = await fetch(`${currentAppUrl}/api/v1/inference`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CloakPay-Session': sessionId,
        },
        body: requestBody,
      });
      const json = await res.json();
      return { res, json };
    }

    // 1. Unpaid request -> HTTP 402 + ZIP-321 Mainnet challenge, handler never called
    let session1;
    await test('Unpaid Mainnet request returns HTTP 402 with cp_mainnet_ memo and does not run handler', async () => {
      await configureSidecar({
        health: {
          ok: true,
          ready: true,
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          lastSyncedAt: 'NOW',
          syncError: null,
        },
        transfer: {
          mode: 'not_found',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
        },
      });
      const { res, json } = await postChallenge();
      assert.equal(res.status, 402);
      assert.equal(handlerCalls, 0);
      assert.ok(json.session?.sessionId);
      assert.ok(json.session?.memo?.startsWith('cp_mainnet_'));
      assert.equal(json.pricing?.amountZatoshis, 100_000);
      assert.equal(json.session?.merchantAddress, SYNTHETIC_MAINNET_ADDRESS);
      assert.match(res.headers.get('www-authenticate') || '', /Zcash-ZIP321/);
      session1 = json.session;
    });

    // 2. Fail-closed checks: wrong network, wrong address, unhealthy/stale sidecar, scanner error, auth failure, malformed input, oversized response/request, unavailable sidecar
    await test('Fail-closed on wrong network, wrong address, unhealthy/stale, auth failure, malformed input, oversized, and scanner errors', async () => {
      // Wrong network in sidecar response
      await configureSidecar({
        health: { network: 'testnet', lastSyncedAt: 'NOW' },
        transfer: {
          mode: 'confirmed',
          network: 'testnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: 'a'.repeat(64),
          confirmations: 10,
        },
      });
      let check = await postSession(session1.sessionId);
      assert.equal(check.res.status, 503);
      assert.equal(handlerCalls, 0);

      // Wrong merchantAddress in sidecar response
      await configureSidecar({
        health: { network: 'mainnet', lastSyncedAt: 'NOW' },
        transfer: {
          mode: 'confirmed',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_WRONG_MAINNET_ADDRESS,
          txid: 'a'.repeat(64),
          confirmations: 10,
        },
      });
      check = await postSession(session1.sessionId);
      assert.equal(check.res.status, 503);
      assert.equal(handlerCalls, 0);

      // Unhealthy sidecar (ready: false) + scanner error
      await configureSidecar({
        health: { ready: false, ok: false, syncError: 'sync stalled', lastSyncedAt: 'NOW' },
        transfer: {
          mode: 'scanner_error',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          errorMessage: 'sync stalled',
        },
      });
      check = await postSession(session1.sessionId);
      assert.equal(check.res.status, 503);
      assert.equal(handlerCalls, 0);

      // Stale sidecar health snapshot checked via SidecarScannerClient
      const staleClient = createSidecarClient({
        scannerUrl: activeSidecarUrl,
        network: 'mainnet',
        merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
      });
      await configureSidecar({
        health: {
          ready: true,
          ok: true,
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          lastSyncedAt: new Date(Date.now() - 120_000).toISOString(),
          syncError: null,
        },
      });
      const staleHealth = await staleClient.getStatus({ maxAgeMs: 30_000 });
      assert.equal(staleHealth.ready, false);

      // Authentication failure (wrong bearer token) -> 401 on sidecar -> fails closed
      await configureSidecar({
        health: { lastSyncedAt: 'NOW' },
        transfer: { mode: 'not_found', network: 'mainnet', merchantAddress: SYNTHETIC_MAINNET_ADDRESS },
      });
      process.env.CLOAKPAY_BAD_TOKEN_TMP = 'wrong-bearer-token';
      const badAuthClient = createSidecarClient({
        scannerUrl: activeSidecarUrl,
        network: 'mainnet',
        merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
        tokenEnvVar: 'CLOAKPAY_BAD_TOKEN_TMP',
      });
      const badAuthHealth = await badAuthClient.getStatus();
      assert.equal(badAuthHealth.ready, false);
      await assert.rejects(
        () => badAuthClient.verifyTransfer({ expectedMemo: session1.memo, expectedZatoshis: 100_000 }),
        /401/
      );
      delete process.env.CLOAKPAY_BAD_TOKEN_TMP;

      // Oversized response cap enforced by SidecarScannerClient against real sidecar JSON
      const tinyLimitClient = createSidecarClient({
        scannerUrl: activeSidecarUrl,
        network: 'mainnet',
        merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
        maxResponseBytes: 64,
      });
      await assert.rejects(
        () => tinyLimitClient.verifyTransfer({ expectedMemo: session1.memo, expectedZatoshis: 100_000 }),
        /maxResponseBytes/
      );

      // Direct HTTP malformed input & oversized request checks against active sidecar server
      const missingCt = await fetch(`${activeSidecarUrl}/v1/verify-transfer`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SYNTHETIC_TOKEN}` },
        body: '{}',
      });
      assert.equal(missingCt.status, 415);

      const badJsonRes = await fetch(`${activeSidecarUrl}/v1/verify-transfer`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SYNTHETIC_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: '{bad-json',
      });
      assert.equal(badJsonRes.status, 400);

      if (usingExternalRustSidecar) {
        const hugeReq = await fetch(`${activeSidecarUrl}/v1/verify-transfer`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${SYNTHETIC_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            expectedMemo: 'x'.repeat(20_000),
            expectedZatoshis: 100_000,
            network: 'mainnet',
            merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          }),
        });
        assert.equal(hugeReq.status, 413);
      } else {
        await configureSidecar({ transfer: { mode: 'malformed_json' } });
        check = await postSession(session1.sessionId);
        assert.equal(check.res.status, 503);
        assert.equal(handlerCalls, 0);
      }

      // Unavailable sidecar (unreachable port) fails closed via cloakPayGate (503)
      const deadServer = http.createServer();
      const { url: deadUrl } = await listenServer(deadServer);
      await closeServer(deadServer);

      const unavailableApp = express();
      unavailableApp.use(express.json());
      unavailableApp.post(
        '/api/v1/inference',
        cloakPayGate({
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          amountZatoshis: 100_000,
          minConfirmations: 6,
          scannerUrl: deadUrl,
          store,
        }),
        (_req, res) => {
          handlerCalls += 1;
          res.status(200).json({ ok: true });
        }
      );
      const boundDead = await listenServer(unavailableApp);
      try {
        const deadRes = await fetch(`${boundDead.url}/api/v1/inference`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CloakPay-Session': session1.sessionId,
          },
          body: requestBody,
        });
        assert.equal(deadRes.status, 503);
        assert.equal(handlerCalls, 0);
      } finally {
        await closeServer(boundDead.server);
      }
    });

    // 3. Mempool and 1-5 confirmations remain locked (HTTP 402) and do NOT consume txid
    const txid1 = '1'.repeat(64);
    await test('Mempool and 1-5 confirmations stay locked (402) and do not consume txid', async () => {
      await configureSidecar({
        health: {
          ok: true,
          ready: true,
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          lastSyncedAt: 'NOW',
          syncError: null,
        },
        transfer: {
          mode: 'mempool',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: txid1,
          confirmations: 0,
        },
      });
      let resObj = await postSession(session1.sessionId);
      assert.equal(resObj.res.status, 402);
      assert.equal(handlerCalls, 0);

      for (let confs = 1; confs <= 5; confs += 1) {
        await configureSidecar({
          transfer: {
            mode: 'confirming',
            network: 'mainnet',
            merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
            txid: txid1,
            blockHeight: 2_800_005,
            blockHash: '2'.repeat(64),
            currentHeight: 2_800_004 + confs,
            confirmations: confs,
          },
        });
        resObj = await postSession(session1.sessionId);
        assert.equal(resObj.res.status, 402, `Expected 402 at ${confs} confirmations`);
        assert.equal(handlerCalls, 0);
      }

      assert.equal(await store.isTxidConsumed(txid1), false);
    });

    // 4. Confirmed at 6 confirmations unlocks protected handler exactly once
    await test('Matching Orchard payment confirms at 6 confirmations and unlocks handler once', async () => {
      await configureSidecar({
        transfer: {
          mode: 'confirmed',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: txid1,
          blockHeight: 2_800_005,
          blockHash: '2'.repeat(64),
          currentHeight: 2_800_010,
          confirmations: 6,
        },
      });
      const resObj = await postSession(session1.sessionId);
      assert.equal(resObj.res.status, 200);
      assert.equal(resObj.json.ok, true);
      assert.equal(resObj.json.txid, txid1);
      assert.equal(resObj.json.confirmations, 6);
      assert.equal(handlerCalls, 1);
      assert.equal(await store.isTxidConsumed(txid1), true);
    });

    // 5. Duplicate txid replay on a second session is rejected with HTTP 409
    await test('Duplicate txid replay on a second session is rejected (409) without running handler', async () => {
      const { res: challRes, json: challJson } = await postChallenge();
      assert.equal(challRes.status, 402);
      const session2 = challJson.session;

      await configureSidecar({
        transfer: {
          mode: 'confirmed',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: txid1,
          blockHeight: 2_800_005,
          blockHash: '2'.repeat(64),
          currentHeight: 2_800_010,
          confirmations: 6,
        },
      });
      const replayRes = await postSession(session2.sessionId);
      assert.equal(replayRes.res.status, 409);
      assert.equal(handlerCalls, 1);
    });

    // 6. Restart/recreate Node store & gate against the same local libSQL file + reorg handling
    await test('Restarted TursoSessionStore + cloakPayGate preserves completed session, txid replay lock, and reorg safety', async () => {
      await closeServer(appServer);
      await store.close();

      let restartedHandlerCalls = 0;
      const restartedStore = new TursoSessionStore({ url: `file:${dbPath}` });
      store = restartedStore;

      const restartedApp = express();
      restartedApp.use(express.json());
      restartedApp.post(
        '/api/v1/inference',
        cloakPayGate({
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          amountZatoshis: 100_000,
          minConfirmations: 6,
          scannerUrl: activeSidecarUrl,
          store: restartedStore,
        }),
        (req, res) => {
          restartedHandlerCalls += 1;
          res.status(200).json({
            ok: true,
            txid: req.cloakPay.txid,
            confirmations: req.cloakPay.payment?.confirmations,
            restartedHandlerCalls,
          });
        }
      );

      const boundRestarted = await listenServer(restartedApp);
      appServer = boundRestarted.server;
      currentAppUrl = boundRestarted.url;

      // Replaying completed session1 returns cached HTTP 200 without re-running handler
      const cachedReplay = await postSession(session1.sessionId);
      assert.equal(cachedReplay.res.status, 200);
      assert.equal(cachedReplay.json.txid, txid1);
      assert.equal(restartedHandlerCalls, 0);

      // New session attempting to reuse txid1 is still rejected with HTTP 409
      const { json: chall3 } = await postChallenge();
      const txidReplay = await postSession(chall3.session.sessionId);
      assert.equal(txidReplay.res.status, 409);
      assert.equal(restartedHandlerCalls, 0);

      // Reorg / orphaned payment before 6 confirmations never unlocks & does not consume txid
      const reorgTxid = '3'.repeat(64);
      const { json: challReorg } = await postChallenge();
      const sessionReorg = challReorg.session;

      await configureSidecar({
        transfer: {
          mode: 'confirming',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: reorgTxid,
          blockHeight: 2_800_012,
          blockHash: '4'.repeat(64),
          currentHeight: 2_800_014,
          confirmations: 3,
        },
      });
      const preReorg = await postSession(sessionReorg.sessionId);
      assert.equal(preReorg.res.status, 402);
      assert.equal(restartedHandlerCalls, 0);

      // Reorg/orphan: sidecar now reports not_found
      await configureSidecar({
        transfer: {
          mode: 'not_found',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          currentHeight: 2_800_016,
        },
      });
      const postReorg = await postSession(sessionReorg.sessionId);
      assert.equal(postReorg.res.status, 402);
      assert.equal(restartedHandlerCalls, 0);
      assert.equal(await restartedStore.isTxidConsumed(reorgTxid), false);

      // Subsequent valid 6-conf payment for sessionReorg succeeds cleanly
      const validReplacementTxid = '5'.repeat(64);
      await configureSidecar({
        transfer: {
          mode: 'confirmed',
          network: 'mainnet',
          merchantAddress: SYNTHETIC_MAINNET_ADDRESS,
          txid: validReplacementTxid,
          blockHeight: 2_800_015,
          blockHash: '6'.repeat(64),
          currentHeight: 2_800_020,
          confirmations: 6,
        },
      });
      const settled = await postSession(sessionReorg.sessionId);
      assert.equal(settled.res.status, 200);
      assert.equal(settled.json.txid, validReplacementTxid);
      assert.equal(restartedHandlerCalls, 1);
    });

    console.log(`\nE2E Sidecar-Gate Results: ${passed} passed, 0 failed.`);
  } finally {
    await closeServer(appServer);
    if (jsSidecar) await closeServer(jsSidecar.server);
    if (store) await store.close().catch(() => { });
    for (const [key, val] of Object.entries(origEnv)) {
      if (val !== undefined) process.env[key] = val;
      else delete process.env[key];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Fatal E2E test error:', err);
  process.exit(1);
});
