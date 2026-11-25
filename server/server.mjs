import './env.mjs';
import http from 'node:http';
import { store as localFileStore } from './store.mjs';
import { TursoSessionStore } from './turso-store.mjs';
import { getPreset } from './presets.mjs';
import {
  scanForPayment,
  getScannerStatus,
  queryMerchantWallet,
  resolveMinConfirmations,
  resolveNetwork,
  sanitizeErrorMessage,
  verifyScannerPrerequisites,
} from './scanner.mjs';
import {
  DEFAULT_TESTNET_MERCHANT_ADDRESS,
  validateMerchantAddress,
  encodeZip321Memo,
  buildZip321Uri,
  computeRequestHash,
  getNetworkDisplayName,
  getTokenSymbol,
} from './middleware.mjs';
import { createSidecarClient } from './sidecar-client.mjs';

const PORT = parseInt(process.env.PORT || '3001', 10);
const HOST = process.env.HOST || '127.0.0.1';
const NETWORK = resolveNetwork();
const MIN_CONFIRMATIONS = resolveMinConfirmations(NETWORK);
const NETWORK_LABEL = getNetworkDisplayName(NETWORK);
const TOKEN_SYMBOL = getTokenSymbol(NETWORK);
const HAS_SIDECAR_URL = Boolean(process.env.ZCASH_SCANNER_URL && process.env.ZCASH_SCANNER_URL.trim());

const RAW_MERCHANT_ADDRESS =
  process.env.ZCASH_MERCHANT_ADDRESS ||
  process.env.MERCHANT_ADDRESS ||
  (NETWORK === 'testnet' ? DEFAULT_TESTNET_MERCHANT_ADDRESS : '');

const MERCHANT_ADDRESS = validateMerchantAddress(RAW_MERCHANT_ADDRESS, {
  isCustomVerifier: false,
  network: NETWORK,
});

let sidecarClient = null;
if (HAS_SIDECAR_URL) {
  try {
    sidecarClient = createSidecarClient({
      network: NETWORK,
      merchantAddress: MERCHANT_ADDRESS,
      minConfirmations: MIN_CONFIRMATIONS,
    });
  } catch (err) {
    console.error(`[CloakPay Server] Sidecar client config error (fail closed): ${sanitizeErrorMessage(err?.message)}`);
    process.exit(1);
  }
}

if (NETWORK === 'mainnet') {
  const mainnetPrereq = verifyScannerPrerequisites(NETWORK, {
    merchantAddress: MERCHANT_ADDRESS,
    useSidecar: HAS_SIDECAR_URL,
  });
  if (!mainnetPrereq.ok) {
    console.error(`[CloakPay Server] Mainnet startup refused (fail closed): ${sanitizeErrorMessage(mainnetPrereq.error)}`);
    process.exit(1);
  }
}

let activeStore;
try {
  if (NETWORK === 'mainnet' || process.env.TURSO_DATABASE_URL) {
    activeStore = new TursoSessionStore();
  } else {
    activeStore = localFileStore;
  }
} catch (err) {
  console.error(`[CloakPay Server] Store startup refused (fail closed): ${sanitizeErrorMessage(err?.message)}`);
  process.exit(1);
}

if (NETWORK === 'mainnet' && !activeStore.isDurable) {
  console.error('[CloakPay Server] Mainnet startup refused: a durable Turso/libSQL store is required on Mainnet.');
  process.exit(1);
}

const ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  process.env.FRONTEND_ORIGIN,
].filter(Boolean);

const inFlightVerifyLocks = new Map();

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, statusCode, data, headers = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...headers,
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Request entity too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // Health check & Scanner Readiness
  if (req.method === 'GET' && pathname === '/api/health') {
    let storeOk = true;
    try {
      await activeStore.healthCheck();
    } catch {
      storeOk = false;
    }

    const sidecarStatus = sidecarClient ? await sidecarClient.getStatus() : null;
    const scannerStatus = getScannerStatus(NETWORK, {
      merchantAddress: MERCHANT_ADDRESS,
      ...(sidecarStatus ? { sidecarStatus } : {}),
    });

    const healthPayload = {
      status: storeOk ? 'ok' : 'degraded',
      network: NETWORK_LABEL,
      token: TOKEN_SYMBOL,
      minConfirmations: MIN_CONFIRMATIONS,
      merchantAddress: MERCHANT_ADDRESS,
      store: {
        durable: Boolean(activeStore.isDurable),
        kind: activeStore.isDurable ? 'turso' : 'local-file',
        healthy: storeOk,
      },
      scanner: scannerStatus,
    };
    if (NETWORK === 'testnet') {
      healthPayload.tazValueNotice = 'TAZ has no real-world value';
    }
    return sendJson(res, storeOk ? 200 : 503, healthPayload);
  }

  // Dedicated scanner readiness endpoint
  if (req.method === 'GET' && pathname === '/api/scanner-status') {
    const sidecarStatus = sidecarClient ? await sidecarClient.getStatus() : null;
    return sendJson(res, 200, {
      status: 'ok',
      minConfirmations: MIN_CONFIRMATIONS,
      scanner: getScannerStatus(NETWORK, {
        merchantAddress: MERCHANT_ADDRESS,
        ...(sidecarStatus ? { sidecarStatus } : {}),
      }),
    });
  }

  // 1. Issue HTTP 402 Payment Challenge
  if (req.method === 'POST' && pathname === '/api/payment-challenge') {
    try {
      const body = await readBody(req);
      const presetId = body.presetId || 'swiss-zk';
      const existingSessionId = body.sessionId;
      const preset = getPreset(presetId);
      const requestHash = computeRequestHash({
        method: 'POST',
        path: pathname,
        body: { presetId: preset.id },
      });

      const existing = existingSessionId ? await activeStore.getSession(existingSessionId) : null;
      if (existing) {
        if (Date.now() > existing.expiresAt) {
          return sendJson(res, 410, {
            error: 'Session expired',
            expired: true,
            sessionId: existing.id,
          });
        }
        if (
          existing.presetId !== preset.id ||
          existing.network !== NETWORK ||
          existing.merchantAddress !== MERCHANT_ADDRESS ||
          (existing.route && existing.route !== pathname) ||
          (existing.requestHash && existing.requestHash !== requestHash)
        ) {
          return sendJson(res, 403, {
            error: 'Session Binding Violation',
            message: 'Reused sessionId does not match the challenged preset or request identity.',
          });
        }

        if (existing.executionState === 'completed' || (existing.consumed && !existing.executionState)) {
          return sendJson(res, 200, {
            status: 'completed',
            paid: true,
            unlocked: true,
            sessionId: existing.id,
            txid: existing.consumedTxid || existing.paymentDetails?.txid || null,
            payment: existing.paymentDetails,
            data: {
              presetId: existing.presetId,
              lockedContent: existing.lockedContent || preset.lockedText,
            },
          });
        }

        if (existing.paymentStatus === 'confirmed' || existing.consumed) {
          return sendJson(res, 200, {
            status: 'confirmed',
            executionState: existing.executionState || 'confirmed',
            paid: true,
            unlocked: false,
            sessionId: existing.id,
            txid: existing.consumedTxid || existing.paymentDetails?.txid || null,
            payment: existing.paymentDetails,
          });
        }
      }

      const session = existing || await activeStore.createSession({
        presetId: preset.id,
        lockedContent: preset.lockedText,
        merchantAddress: MERCHANT_ADDRESS,
        network: NETWORK,
        route: pathname,
        method: 'POST',
        requestHash,
      });

      const base64urlMemo = encodeZip321Memo(session.memo);
      const zip321Uri = buildZip321Uri({
        address: session.merchantAddress,
        amount: session.amountZEC,
        memo: session.memo,
      });

      const challengeHeader = `Zcash-ZIP321 address="${session.merchantAddress}", amount="${session.amountZEC}", memo="${base64urlMemo}"`;

      return sendJson(res, 402, {
        error: 'Payment Required',
        status: 402,
        network: NETWORK_LABEL,
        notice: NETWORK === 'testnet'
          ? 'TAZ has no real-world value. Payment required to unlock requested API payload.'
          : 'Mainnet ZEC payment required to unlock requested API payload.',
        session: {
          sessionId: session.id,
          memo: session.memo,
          base64urlMemo,
          amountZEC: session.amountZEC,
          amountZatoshis: session.amountZatoshis,
          merchantAddress: session.merchantAddress,
          zip321Uri,
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
        },
      }, {
        'WWW-Authenticate': challengeHeader,
      });
    } catch (err) {
      return sendJson(res, 503, { error: sanitizeErrorMessage(err?.message) || 'Challenge persistence error' });
    }
  }

  // 2. Verify Payment against Merchant Watch-Only Scanner
  if (req.method === 'POST' && pathname === '/api/verify-payment') {
    try {
      const body = await readBody(req);
      const { sessionId } = body;

      if (!sessionId) {
        return sendJson(res, 400, { error: 'Missing sessionId parameter' });
      }

      const session = await activeStore.getSession(sessionId);
      if (!session) {
        return sendJson(res, 404, { error: 'Session not found' });
      }

      if (Date.now() > session.expiresAt) {
        return sendJson(res, 410, {
          error: 'Session expired',
          expired: true,
          sessionId,
        });
      }

      if (session.executionState === 'completed' || (session.consumed && !session.executionState)) {
        const preset = getPreset(session.presetId);
        return sendJson(res, 200, {
          status: 'confirmed',
          unlocked: true,
          payment: session.paymentDetails,
          data: {
            presetId: session.presetId,
            lockedContent: session.lockedContent || preset.lockedText,
          },
        });
      }

      if (inFlightVerifyLocks.has(sessionId)) {
        const outcome = await inFlightVerifyLocks.get(sessionId);
        return sendJson(res, outcome.status, outcome.body);
      }

      const verifyPromise = (async () => {
        let activeSession = session;

        if (activeSession.paymentStatus !== 'confirmed' && !activeSession.consumed) {
          let payment = null;
          try {
            if (sidecarClient) {
              payment = await sidecarClient.verifyTransfer({
                expectedMemo: activeSession.memo,
                expectedZatoshis: activeSession.amountZatoshis,
                network: NETWORK,
                merchantAddress: MERCHANT_ADDRESS,
                minConfirmations: MIN_CONFIRMATIONS,
              });
            } else {
              payment = await scanForPayment({
                expectedMemo: activeSession.memo,
                expectedZatoshis: activeSession.amountZatoshis,
                network: NETWORK,
                merchantAddress: MERCHANT_ADDRESS,
              });
            }
          } catch (scanErr) {
            const safeMsg = sanitizeErrorMessage(scanErr?.message) || 'Payment scanner unavailable.';
            console.warn(`[Scanner Error] ${safeMsg}`);
            return {
              status: 503,
              body: {
                error: 'Payment Scanner Unavailable',
                status: 'unavailable',
                unlocked: false,
                confirmations: 0,
                scannerReady: false,
                message: safeMsg,
              },
            };
          }

          if (!payment) {
            return {
              status: 200,
              body: {
                status: 'waiting',
                unlocked: false,
                confirmations: 0,
                scannerReady: Boolean(sidecarClient),
                message: 'No incoming payment detected for this session memo yet.',
              },
            };
          }

          if (payment.status === 'mempool') {
            const confirmationUnit = MIN_CONFIRMATIONS === 1 ? 'confirmation' : 'confirmations';
            return {
              status: 200,
              body: {
                status: 'mempool',
                unlocked: false,
                confirmations: 0,
                requiredConfirmations: MIN_CONFIRMATIONS,
                txid: payment.txid,
                message: `Payment detected in ${NETWORK_LABEL} mempool. Awaiting ${MIN_CONFIRMATIONS} on-chain block ${confirmationUnit} before unlock.`,
              },
            };
          }

          if (payment.status === 'confirming') {
            return {
              status: 200,
              body: {
                status: 'confirming',
                unlocked: false,
                confirmations: Number.isInteger(payment.confirmations) ? payment.confirmations : 0,
                requiredConfirmations: MIN_CONFIRMATIONS,
                txid: payment.txid,
                message: `Transaction included in block, awaiting ${MIN_CONFIRMATIONS} on-chain confirmation${MIN_CONFIRMATIONS === 1 ? '' : 's'}...`,
              },
            };
          }

          if (payment.status !== 'confirmed') {
            return {
              status: 200,
              body: {
                status: 'unknown',
                unlocked: false,
              },
            };
          }

          if (!Number.isInteger(payment.confirmations) || payment.confirmations < MIN_CONFIRMATIONS) {
            return {
              status: 200,
              body: {
                status: 'confirming',
                unlocked: false,
                confirmations: Number.isInteger(payment.confirmations) ? payment.confirmations : 0,
                requiredConfirmations: MIN_CONFIRMATIONS,
                txid: payment.txid,
                message: `Transaction included in block, awaiting ${MIN_CONFIRMATIONS} on-chain confirmations...`,
              },
            };
          }

          try {
            activeSession = await activeStore.confirmSessionPayment({
              sessionId,
              txid: payment.txid,
              paymentDetails: {
                txid: payment.txid,
                amountZatoshis: payment.amountZatoshis,
                amountZEC: activeSession.amountZEC,
                pool: payment.pool,
                confirmations: payment.confirmations,
                blockHeight: payment.blockHeight,
                blockHash: payment.blockHash || null,
                memo: payment.memo,
                memoMatched: true,
              },
            });
          } catch (consumeErr) {
            if (consumeErr.message === 'TXID_ALREADY_CONSUMED_REPLAY_ATTACK') {
              return {
                status: 409,
                body: {
                  error: 'Transaction replay detected. This transaction ID has already unlocked another session.',
                },
              };
            }
            if (consumeErr.message === 'SESSION_EXPIRED') {
              return {
                status: 410,
                body: { error: 'Session expired', expired: true, sessionId },
              };
            }
            return {
              status: 503,
              body: { error: sanitizeErrorMessage(consumeErr?.message) || 'Durable store verification error' },
            };
          }
        }

        // Atomic execution lease + fenced completion matching SDK cloakPayGate safeguards
        let leaseToken = null;
        if (typeof activeStore.beginExecution === 'function') {
          try {
            const lease = await activeStore.beginExecution(sessionId);
            if (!lease.acquired) {
              const latest = lease.session || (await activeStore.getSession(sessionId));
              if (latest && latest.executionState === 'completed') {
                const preset = getPreset(latest.presetId);
                return {
                  status: 200,
                  body: {
                    status: 'confirmed',
                    unlocked: true,
                    payment: latest.paymentDetails,
                    data: {
                      presetId: latest.presetId,
                      lockedContent: latest.lockedContent || preset.lockedText,
                    },
                  },
                };
              }
              return {
                status: 409,
                body: {
                  error: 'Session Execution In Progress',
                  unlocked: false,
                  message: 'This paid session is currently being executed by another request.',
                },
              };
            }
            leaseToken = lease.leaseToken || null;
          } catch (leaseErr) {
            return {
              status: 503,
              body: {
                error: 'Session Store Unavailable',
                message: sanitizeErrorMessage(leaseErr?.message) || 'Failed to acquire execution lease.',
              },
            };
          }
        }

        try {
          const preset = getPreset(activeSession.presetId);
          const lockedContent = activeSession.lockedContent || preset.lockedText;
          const paymentPayload = {
            txid: activeSession.consumedTxid || activeSession.paymentDetails?.txid,
            amountZatoshis: activeSession.amountZatoshis,
            amountZEC: activeSession.amountZEC,
            pool: activeSession.paymentDetails?.pool,
            confirmations: activeSession.paymentDetails?.confirmations,
            blockHeight: activeSession.paymentDetails?.blockHeight,
            blockHash: activeSession.paymentDetails?.blockHash || null,
            memo: activeSession.paymentDetails?.memo || activeSession.memo,
            memoMatched: true,
          };

          if (typeof activeStore.completeSessionExecution === 'function') {
            await activeStore.completeSessionExecution({
              sessionId,
              leaseToken,
              replayable: true,
              cacheExceeded: false,
              cachedResult: null,
            });
          }

          return {
            status: 200,
            body: {
              status: 'confirmed',
              unlocked: true,
              payment: paymentPayload,
              data: {
                presetId: activeSession.presetId,
                lockedContent,
              },
            },
          };
        } catch (execErr) {
          const isStaleLease = execErr?.message === 'STALE_EXECUTION_LEASE';
          if (!isStaleLease && typeof activeStore.failSessionExecution === 'function') {
            try {
              await activeStore.failSessionExecution({
                sessionId,
                leaseToken,
                lastError: { message: sanitizeErrorMessage(execErr?.message) || 'Execution error' },
              });
            } catch {}
          }
          return {
            status: isStaleLease ? 409 : 503,
            body: {
              error: isStaleLease ? 'Execution Lease Expired' : 'Session Store Unavailable',
              unlocked: false,
              message: sanitizeErrorMessage(execErr?.message) || 'Failed to finalize verified session execution.',
            },
          };
        }
      })().finally(() => {
        inFlightVerifyLocks.delete(sessionId);
      });

      inFlightVerifyLocks.set(sessionId, verifyPromise);
      const outcome = await verifyPromise;
      return sendJson(res, outcome.status, outcome.body);
    } catch (err) {
      console.error('[VerifyPayment Error]:', sanitizeErrorMessage(err?.message));
      return sendJson(res, 500, { error: 'Internal scanner verification error' });
    }
  }

  sendJson(res, 404, { error: 'Not found' });
});

async function startServer() {
  try {
    await activeStore.init();
    await activeStore.healthCheck();
  } catch (err) {
    console.error(`[CloakPay Server] Store initialization failed (fail closed): ${sanitizeErrorMessage(err?.message)}`);
    process.exit(1);
  }

  server.listen(PORT, HOST, () => {
    console.log(`[CloakPay Server] Running on http://${HOST}:${PORT} (${NETWORK_LABEL})`);
    console.log(`[CloakPay Server] Store mode: ${activeStore.isDurable ? 'Turso/libSQL (durable)' : 'Local Testnet file store'}`);
    console.log(`[CloakPay Server] Configured Merchant Orchard Address: ${MERCHANT_ADDRESS}`);
    if (sidecarClient) {
      sidecarClient.getStatus().then((status) => {
        if (status.ready) {
          console.log(`[CloakPay Server] Sidecar scanner ready. Chain height: ${status.currentHeight}`);
        } else {
          console.warn(`[CloakPay Server] Sidecar scanner not ready: ${sanitizeErrorMessage(status.lastError) || 'unavailable'}`);
        }
      }).catch((err) => {
        console.warn(`[CloakPay Server] Initial sidecar health check note: ${sanitizeErrorMessage(err.message)}`);
      });
    } else {
      queryMerchantWallet({ network: NETWORK, merchantAddress: MERCHANT_ADDRESS }).then((res) => {
        console.log(`[CloakPay Server] Watch-only scanner ready. Chain height: ${res.currentHeight}, confirmed transfers: ${res.valueTransfers.length}`);
      }).catch((err) => {
        console.warn(`[CloakPay Server] Initial scanner warm-up note: ${sanitizeErrorMessage(err.message)}`);
      });
    }
  });
}

startServer();
