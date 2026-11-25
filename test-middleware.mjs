import http from 'node:http';
import assert from 'node:assert/strict';
import express from 'express';
import {
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_TESTNET_MERCHANT_ADDRESS,
  MemorySessionStore,
  cloakPayGate,
  resolveNetwork,
  validateMerchantAddress,
  zatoshisToZEC,
} from './server/middleware.mjs';
import {
  buildScanArgs,
  buildSpawnEnvironment,
  verifyScannerPrerequisites,
} from './server/scanner.mjs';
import { createSidecarClient } from './server/sidecar-client.mjs';
import { createSampleApp } from './server/sample-express-app.mjs';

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
  console.log('--- CloakPay Developer-Integration Middleware & Gateway Test Suite ---');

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

  // ─── PART 1: EXACT DECIMAL ARITHMETIC & TERM CONSISTENCY ───────────────────
  console.log('\n[Part 1] Exact Decimal Arithmetic & Configuration Validation');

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

  await check('validateMerchantAddress: enforces Testnet utest1 prefix and rejects mainnet or invalid', () => {
    assert.throws(
      () => validateMerchantAddress('u1invalidmainnetaddress12345'),
      /must be a Zcash Testnet unified address starting with "utest1"/
    );
    assert.throws(
      () => validateMerchantAddress('tm1invalidtransparentaddress'),
      /must be a Zcash Testnet unified address starting with "utest1"/
    );
    assert.throws(
      () => validateMerchantAddress(''),
      /must be a non-empty string/
    );
  });

  await check('validateMerchantAddress: rejects conflicting address when using live scanner', () => {
    assert.throws(
      () => validateMerchantAddress('utest1differentaddress1234567890abcdef', false),
      /Conflicting merchant address/
    );
    // Custom verifier allows custom utest1 address
    const allowed = validateMerchantAddress('utest1differentaddress1234567890abcdef', true);
    assert.equal(allowed, 'utest1differentaddress1234567890abcdef');
  });

  await check('[Unit/Mock] Unset production network, invalid ZCASH_NETWORK, Mainnet fail-closed, and UFVK-free argv', async () => {
    const origNet = process.env.ZCASH_NETWORK;
    const origNodeEnv = process.env.NODE_ENV;
    const origUfvk = process.env.ZCASH_UFVK;
    const origAddr = process.env.ZCASH_MERCHANT_ADDRESS;
    const fakeUfvk = 'uview1unittestkeythatmustneverappear00000000000000';

    try {
      delete process.env.ZCASH_NETWORK;
      process.env.NODE_ENV = 'production';
      assert.throws(() => resolveNetwork(), /ZCASH_NETWORK must be explicitly set/);
      await assert.rejects(
        () => new MemorySessionStore().createSession({ merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS, route: '/x', method: 'GET', requestHash: 'h' }),
        /ZCASH_NETWORK must be explicitly set/
      );

      process.env.NODE_ENV = 'development';
      assert.equal(resolveNetwork(), 'testnet');

      process.env.ZCASH_NETWORK = 'invalid_net';
      assert.throws(() => resolveNetwork(), /Invalid ZCASH_NETWORK/);

      process.env.ZCASH_NETWORK = 'mainnet';
      delete process.env.ZCASH_MERCHANT_ADDRESS;
      assert.throws(() => cloakPayGate({ network: 'mainnet' }), /Merchant address is required for Zcash Mainnet/);

      process.env.ZCASH_UFVK = fakeUfvk;
      process.env.ZCASH_MERCHANT_ADDRESS = 'u1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const prereq = verifyScannerPrerequisites('mainnet');
      assert.equal(prereq.ok, false);
      assert.ok(!prereq.error.includes(fakeUfvk), 'Error must never expose UFVK');

      const args = buildScanArgs({ network: 'mainnet', serverUrl: 'https://zec.rocks:443', dataDirPath: '/tmp/cp_mainnet' });
      assert.ok(!args.includes('--viewkey'));
      assert.ok(!args.join(' ').includes(fakeUfvk));
      assert.equal(buildSpawnEnvironment().ZCASH_UFVK, undefined);
    } finally {
      if (origNet !== undefined) process.env.ZCASH_NETWORK = origNet;
      else delete process.env.ZCASH_NETWORK;
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      else delete process.env.NODE_ENV;
      if (origUfvk !== undefined) process.env.ZCASH_UFVK = origUfvk;
      else delete process.env.ZCASH_UFVK;
      if (origAddr !== undefined) process.env.ZCASH_MERCHANT_ADDRESS = origAddr;
      else delete process.env.ZCASH_MERCHANT_ADDRESS;
    }
  });

  // ─── PART 2: ISOLATED APP & MOCK VERIFIER SUITE ────────────────────────────
  console.log('\n[Part 2] Challenge Issuance, Binding, and Scanner Rejection Cases');

  const store = new MemorySessionStore();
  let mockWalletNotes = [];
  let mockScanError = null;
  let verifierCallCount = 0;
  let verifierDelayMs = 0;

  // Contract-conforming mock verifier that enforces expectedMemo, exact expectedZatoshis, and shielded pool
  const mockVerifier = async ({ expectedMemo, expectedZatoshis }) => {
    verifierCallCount += 1;
    if (verifierDelayMs > 0) {
      await new Promise((r) => setTimeout(r, verifierDelayMs));
    }
    if (mockScanError) {
      throw mockScanError;
    }

    for (const note of mockWalletNotes) {
      // Must match memo
      if (note.memo !== expectedMemo) continue;
      // Must match exact zatoshis (rejects both underpayment and overpayment)
      if (note.amountZatoshis !== expectedZatoshis) continue;
      // Must be received into shielded pool (Orchard)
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

  const app = createSampleApp({
    store,
    verifier: mockVerifier,
    merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
    amountZatoshis: 100000, // 0.001 TAZ
  });

  // Bind to dynamic ephemeral port (0) for complete isolation
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log(`[Test Server] Bound to ephemeral port ${port} (zero host/port collision)`);

  try {
    // Test: Unprotected public route pricing consistency
    await check('Unprotected public route pricing matches derived ZEC and challenge amount', async () => {
      const res = await makeRequest({ port, path: '/api/v1/public-quote' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json?.status, 'ok');
      assert.equal(res.json?.pricing?.amountZatoshis, 100000);
      assert.equal(res.json?.pricing?.amountZEC, '0.001');
      assert.equal(res.json?.pricing?.token, 'TAZ');
      assert.equal(app.locals.handlerCalls.publicQuote, 1);
    });

    // Test: Unpaid request challenge issuance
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
      assert.ok(res.headers['www-authenticate'], 'WWW-Authenticate header required');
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

    // Test: Query parameter credentials rejection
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Unknown session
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Expired session fails closed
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Route & method binding mismatch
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Request payload tampering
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Verifier rejected case — Wrong Memo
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Verifier rejected case — Underpayment
    await check('Payment verifier: Underpayment (50,000 zatoshis) returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 50000, // Underpayment!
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Verifier rejected case — Overpayment (exact-amount policy enforced)
    await check('Payment verifier: Overpayment (200,000 zatoshis) returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 200000, // Overpayment!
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Verifier rejected case — Non-shielded pool (transparent)
    await check('Payment verifier: Transparent / non-shielded note returns HTTP 402 and handler count = 0', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockWalletNotes = [
        {
          memo: issuedSession.memo,
          amountZatoshis: 100000,
          pool: 'transparent', // Not shielded Orchard!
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Verifier mempool (0 confirmations)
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // Test: Scanner error fails closed with 503
    await check('Scanner error fails closed with HTTP 503 and sanitized message', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;
      mockScanError = new Error('Failed to run /home/miracle-alajemba/.local/bin/zingo-cli: connection refused');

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
      assert.ok(!res.body.includes('/home/miracle-alajemba'), 'Must not expose local filesystem paths');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');

      mockScanError = null;
    });

    // ─── PART 3: CONCURRENCY LOCK & DELAYED VERIFIER ──────────────────────────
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
      verifierDelayMs = 40; // 40ms artificial delay in verifier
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

      assert.equal(verifierCallCount, initialVerifierCalls + 1, 'Verifier must be called exactly once');
      assert.equal(
        app.locals.handlerCalls.sampleAnalysis,
        initialHandlerCalls + 1,
        'Handler must be called exactly once'
      );

      for (const r of responses) {
        assert.equal(r.statusCode, 200);
        assert.equal(r.json?.status, 'success');
        assert.equal(r.json?.data?.wordCount, 11);
      }
    });

    // Test: Idempotent replay of completed session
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must NOT execute again');
    });

    // Test: Replay attack on different session rejected with 409
    await check('Replaying the same transaction ID on a different session is rejected with HTTP 409', async () => {
      const newReq = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        body: { text: 'Second session attempting to steal the previous TXID' },
      });
      const secondSession = newReq.json.session;

      // Put note with the ALREADY CONSUMED txid matching the second session memo
      mockWalletNotes = [
        {
          memo: secondSession.memo,
          amountZatoshis: 100000,
          pool: 'orchard',
          confirmations: 2,
          txid: validTxid, // Reused TXID!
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls, 'Handler must not be called');
    });

    // ─── PART 4: DOWNSTREAM HANDLER ERROR & SAFE RETRY ────────────────────────
    console.log('\n[Part 4] Downstream Error Handling & Retry Safety');

    // Create session 3 for testing downstream 500 error & retry
    const errorReq = await makeRequest({
      port,
      path: '/api/v1/sample-analysis',
      method: 'POST',
      body: { text: 'Payload for testing handler failure and safe retry' },
    });
    const errorSession = errorReq.json.session;

    const errorTxid = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
    mockWalletNotes = [
      {
        memo: errorSession.memo,
        amountZatoshis: 100000,
        pool: 'orchard',
        confirmations: 1,
        txid: errorTxid,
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
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1, 'Handler was called once');

      const s = await store.getSession(errorSession.sessionId);
      assert.equal(s.paymentStatus, 'confirmed', 'Payment MUST remain confirmed on-chain');
      assert.equal(s.executionState, 'failed', 'Execution state must be failed');
    });

    await check('Client can safely retry after handler error; successful retry transitions to completed', async () => {
      const initialCalls = app.locals.handlerCalls.sampleAnalysis;

      // Retry without error header: handler runs and succeeds
      const retryRes = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          'X-CloakPay-Session': errorSession.sessionId,
        },
        body: { text: 'Payload for testing handler failure and safe retry' },
      });

      assert.equal(retryRes.statusCode, 200);
      assert.equal(retryRes.json?.status, 'success');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1, 'Handler ran on retry');

      const s = await store.getSession(errorSession.sessionId);
      assert.equal(s.executionState, 'completed', 'Execution state must be completed');

      // Subsequent call receives cached result, does not rerun handler
      const cachedRes = await makeRequest({
        port,
        path: '/api/v1/sample-analysis',
        method: 'POST',
        headers: {
          'X-CloakPay-Session': errorSession.sessionId,
        },
        body: { text: 'Payload for testing handler failure and safe retry' },
      });

      assert.equal(cachedRes.statusCode, 200);
      assert.equal(cachedRes.headers['x-cloakpay-replay'], 'idempotent-cached');
      assert.equal(app.locals.handlerCalls.sampleAnalysis, initialCalls + 1, 'Handler NOT run on cached call');
    });

    // Create session 4 for testing thrown exception in handler
    const throwReq = await makeRequest({
      port,
      path: '/api/v1/sample-analysis',
      method: 'POST',
      body: { text: 'Payload for testing thrown exception handling' },
    });
    const throwSession = throwReq.json.session;

    const throwTxid = '99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa';
    mockWalletNotes = [
      {
        memo: throwSession.memo,
        amountZatoshis: 100000,
        pool: 'orchard',
        confirmations: 1,
        txid: throwTxid,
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

  // ─── PART 5: CONFIGURABLE maxCacheBytes & NON-REPLAYABLE OVERSIZED STREAMING ───
  console.log('\n[Part 5] maxCacheBytes Replay Cap & Multibyte Byte Counting');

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

  await check('[Unit] cacheRetentionMs: 0 reports response_caching_disabled on retry & minConfirmations blocks premature unlock', async () => {
    const noCacheStore = new MemorySessionStore({ cacheRetentionMs: 0 });
    const appNoCache = express();
    appNoCache.use(express.json());
    let calls = 0;
    let confs = 2;

    appNoCache.post(
      '/api/v1/strict',
      cloakPayGate({
        store: noCacheStore,
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
        network: 'testnet',
        minConfirmations: 3,
        cacheRetentionMs: 0,
        verifier: async () => ({
          status: 'confirmed',
          confirmations: confs,
          txid: 'strict_conf_txid_123',
          amountZatoshis: 100000,
          amountZEC: '0.001',
        }),
      }),
      (req, res) => {
        calls += 1;
        res.json({ ok: true });
      }
    );

    const srv = http.createServer(appNoCache);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;

    try {
      const ch = await makeRequest({ port: p, path: '/api/v1/strict', method: 'POST', body: {} });
      const sid = ch.json.session.sessionId;

      const underConf = await makeRequest({
        port: p,
        path: '/api/v1/strict',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: {},
      });
      assert.equal(underConf.statusCode, 402);
      assert.equal(underConf.json?.status, 'confirming');
      assert.equal(underConf.json?.requiredConfirmations, 3);

      confs = 3;
      const ok = await makeRequest({
        port: p,
        path: '/api/v1/strict',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: {},
      });
      assert.equal(ok.statusCode, 200);
      assert.equal(calls, 1);

      const retry = await makeRequest({
        port: p,
        path: '/api/v1/strict',
        method: 'POST',
        headers: { 'X-CloakPay-Session': sid },
        body: {},
      });
      assert.equal(retry.statusCode, 409);
      assert.equal(retry.json?.reason, 'response_caching_disabled');
      assert.equal(calls, 1);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  await check('[Mock HTTP] Verifier receives merchantAddress & minConfirmations and root sidecar client validates typed health', async () => {
    const store = new MemorySessionStore();
    let seenArgs = null;
    const origTok = process.env.ZCASH_SCANNER_TOKEN;
    process.env.ZCASH_SCANNER_TOKEN = 'root_mock_secret_tok';

    const mockSrv = http.createServer((req, res) => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ready: true,
          ok: true,
          network: 'testnet',
          merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
          watchOnly: true,
          currentHeight: 4620000,
          lastSyncedAt: Date.now(),
          syncError: null,
        }));
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockSrv.listen(0, '127.0.0.1', r));
    const mockPort = mockSrv.address().port;

    const app = express();
    app.use(express.json());
    app.post(
      '/api/v1/root-contract',
      cloakPayGate({
        store,
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
        network: 'testnet',
        minConfirmations: 2,
        verifier: async (args) => {
          seenArgs = args;
          return { status: 'mempool', txid: 'd'.repeat(64), amountZatoshis: 100000 };
        },
      }),
      (req, res) => res.json({ ok: true })
    );
    const appSrv = http.createServer(app);
    await new Promise((r) => appSrv.listen(0, '127.0.0.1', r));
    const appPort = appSrv.address().port;

    try {
      const sidecar = createSidecarClient({
        scannerUrl: `http://127.0.0.1:${mockPort}`,
        network: 'testnet',
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
      });
      const st = await sidecar.getStatus();
      assert.equal(st.ready, true);
      assert.equal(st.watchOnly, true);

      const ch = await makeRequest({ port: appPort, path: '/api/v1/root-contract', method: 'POST', body: {} });
      const res = await makeRequest({
        port: appPort,
        path: '/api/v1/root-contract',
        method: 'POST',
        headers: { 'X-CloakPay-Session': ch.json.session.sessionId },
        body: {},
      });
      assert.equal(res.statusCode, 402);
      assert.equal(res.json?.requiredConfirmations, 2);
      assert.deepEqual(seenArgs, {
        expectedMemo: ch.json.session.memo,
        expectedZatoshis: 100000,
        network: 'testnet',
        merchantAddress: DEFAULT_TESTNET_MERCHANT_ADDRESS,
        minConfirmations: 2,
      });
    } finally {
      if (origTok !== undefined) process.env.ZCASH_SCANNER_TOKEN = origTok;
      else delete process.env.ZCASH_SCANNER_TOKEN;
      await new Promise((r) => appSrv.close(r));
      await new Promise((r) => mockSrv.close(r));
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
