import express from 'express';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TESTNET_MERCHANT_ADDRESS,
  cloakPayGate,
  getNetworkDisplayName,
  getTokenSymbol,
  resolveNetwork,
  validateMerchantAddress,
  zatoshisToZEC,
} from './middleware.mjs';

/**
 * Creates and configures the sample Express application demonstrating
 * CloakPay route protection.
 *
 * @param {Object} options
 * @param {Object} [options.store] - Session store (MemorySessionStore for Testnet/tests, TursoSessionStore for Mainnet)
 * @param {Function} [options.verifier] - Payment verifier function
 * @param {string} [options.merchantAddress] - Merchant shielded receiving address
 * @param {string} [options.network] - Active Zcash network ('testnet' or 'mainnet')
 * @param {number} [options.amountZatoshis] - Required payment in zatoshis (default: 100,000 = 0.001 ZEC/TAZ)
 * @returns {express.Application}
 */
export function createSampleApp(options = {}) {
  const app = express();
  app.use(express.json());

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

  // Track invocation counts for verification in testing
  app.locals.handlerCalls = {
    publicQuote: 0,
    sampleAnalysis: 0,
  };

  // 1. Unprotected public route
  app.get('/api/v1/public-quote', (req, res) => {
    app.locals.handlerCalls.publicQuote += 1;
    res.json({
      status: 'ok',
      service: 'CloakPay Sample Analysis API',
      network: `${networkLabel} (${tokenSymbol})`,
      pricing: {
        amountZatoshis,
        amountZEC,
        token: tokenSymbol,
        ...(activeNetwork === 'testnet'
          ? { notice: 'TAZ has no real-world value. Zcash Testnet only.' }
          : {}),
      },
      message: 'This is an unprotected route. Use POST /api/v1/sample-analysis to test payment-gated computation.',
    });
  });

  // Configure payment gate middleware; never force MemorySessionStore on Mainnet
  const gateMiddleware = cloakPayGate({
    store: options.store,
    verifier: options.verifier,
    merchantAddress,
    amountZatoshis,
    network: activeNetwork,
  });

  // 2. Exactly ONE protected route gated by CloakPay
  // Does NOT call any paid third-party API; performs purely local sample processing.
  app.post('/api/v1/sample-analysis', gateMiddleware, (req, res) => {
    app.locals.handlerCalls.sampleAnalysis += 1;

    // Optional error simulation for testing downstream error/retry behavior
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
    const charCount = text.length;

    // Simulate developer route execution using local computation
    res.json({
      status: 'success',
      protected: true,
      data: {
        analysis: 'summary',
        wordCount,
        charCount,
        hashPreview: text ? Buffer.from(text).toString('base64').slice(0, 16) : 'empty',
      },
      paymentContext: {
        sessionId: req.cloakPay.sessionId,
        txid: req.cloakPay.txid,
        amountZatoshis: req.cloakPay.amountZatoshis,
        amountZEC: req.cloakPay.amountZEC,
      },
    });
  });

  // Standard Express error handler for unhandled exceptions in route handlers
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

// Standalone execution support
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.env.SAMPLE_PORT || 3002;
  const app = createSampleApp();
  app.listen(port, '127.0.0.1', () => {
    console.log(`[CloakPay Sample App] Running on http://127.0.0.1:${port}`);
    console.log(`- Public route:    GET  http://127.0.0.1:${port}/api/v1/public-quote`);
    console.log(`- Protected route: POST http://127.0.0.1:${port}/api/v1/sample-analysis`);
  });
}
