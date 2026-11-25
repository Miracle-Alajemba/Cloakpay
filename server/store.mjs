import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getPreset } from './presets.mjs';
import { resolveNetwork } from './scanner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

class Store {
  constructor() {
    this.isDurable = false;
    this.sessions = new Map();
    this.consumedTxids = new Map();
    this.load();
  }

  async init() {}

  async healthCheck() {
    return { ok: true, durable: false };
  }

  load() {
    if (fs.existsSync(STORE_PATH)) {
      try {
        const raw = fs.readFileSync(STORE_PATH, 'utf-8');
        const data = JSON.parse(raw);
        if (data.sessions) {
          for (const [id, s] of Object.entries(data.sessions)) {
            this.sessions.set(id, s);
          }
        }
        if (data.consumedTxids) {
          for (const [txid, c] of Object.entries(data.consumedTxids)) {
            this.consumedTxids.set(txid, c);
          }
        }
      } catch (err) {
        console.error('[Store] Error reading store.json, initializing fresh store:', err.message);
      }
    }
  }

  save() {
    const data = {
      updatedAt: new Date().toISOString(),
      sessions: Object.fromEntries(this.sessions),
      consumedTxids: Object.fromEntries(this.consumedTxids),
    };
    const tmpPath = `${STORE_PATH}.tmp.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
  }

  createSession({ presetId, merchantAddress, network, route = null, method = null, requestHash = null }) {
    // Look up canonical server-side preset. Client-provided lockedContent is strictly rejected/ignored.
    const preset = getPreset(presetId);

    // Generate at least 128 bits of cryptographic randomness (16 bytes = 128 bits)
    const randomEntropy = crypto.randomBytes(16).toString('hex');
    const activeNetwork = resolveNetwork(network);
    const sessionId = `sess_${randomEntropy}`;
    const memo = `cp_${activeNetwork}_${randomEntropy}`;
    const now = Date.now();
    const expiresAt = now + 15 * 60 * 1000; // 15-minute expiry

    const session = {
      id: sessionId,
      sessionId,
      network: activeNetwork,
      memo,
      amountZatoshis: 100000, // Exactly 100,000 zatoshis (0.001 ZEC/TAZ)
      amountZEC: '0.001',
      merchantAddress,
      route,
      method,
      requestHash,
      presetId: preset.id,
      lockedContent: preset.lockedText,
      createdAt: now,
      expiresAt,
      paymentStatus: 'unpaid',
      executionState: 'unpaid',
      executionLeaseExpiresAt: null,
      executionLeaseToken: null,
      consumed: false,
      consumedTxid: null,
      consumedAt: null,
      paymentDetails: null,
      cachedResult: null,
      lastError: null,
    };

    this.sessions.set(sessionId, session);
    this.save();
    return session;
  }

  getSession(sessionId) {
    if (!this.sessions.has(sessionId)) {
      this.load();
    }
    return this.sessions.get(sessionId) || null;
  }

  isTxidConsumed(txid) {
    return this.consumedTxids.has(txid);
  }

  consumeSession(sessionId, txid, paymentDetails) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error('SESSION_NOT_FOUND');
    }
    if (session.consumed) {
      // Already consumed for this session
      return session;
    }
    if (Date.now() > session.expiresAt) {
      throw new Error('SESSION_EXPIRED');
    }
    if (this.consumedTxids.has(txid)) {
      const existing = this.consumedTxids.get(txid);
      if (existing.sessionId !== sessionId) {
        throw new Error('TXID_ALREADY_CONSUMED_REPLAY_ATTACK');
      }
    }

    // Atomically mark session and txid as consumed
    session.consumed = true;
    session.paymentStatus = 'confirmed';
    if (!session.executionState || session.executionState === 'unpaid') {
      session.executionState = 'confirmed';
    }
    session.consumedTxid = txid;
    session.consumedAt = Date.now();
    session.paymentDetails = paymentDetails;

    this.consumedTxids.set(txid, {
      sessionId,
      consumedAt: Date.now(),
      amountZatoshis: paymentDetails.amountZatoshis,
    });

    this.save();
    return session;
  }

  confirmSessionPayment({ sessionId, txid, paymentDetails }) {
    return this.consumeSession(sessionId, txid, paymentDetails);
  }

  beginExecution(sessionId, { leaseMs = 60000, now = Date.now() } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return { acquired: false, session: null };
    if (session.paymentStatus !== 'confirmed' && !session.consumed) {
      return { acquired: false, session };
    }
    if (session.executionState === 'completed') {
      return { acquired: false, session };
    }
    const leaseExpired =
      session.executionState === 'executing' &&
      Number.isInteger(session.executionLeaseExpiresAt) &&
      session.executionLeaseExpiresAt <= now;

    if (session.executionState === 'executing' && !leaseExpired) {
      return { acquired: false, session };
    }

    const leaseToken = `lease_${crypto.randomBytes(16).toString('hex')}`;
    session.executionState = 'executing';
    session.executionLeaseToken = leaseToken;
    session.executionLeaseExpiresAt = now + leaseMs;
    this.save();
    return { acquired: true, leaseToken, session };
  }

  completeSessionExecution({ sessionId, leaseToken = null, cachedResult = null }) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    if (leaseToken && session.executionLeaseToken !== leaseToken) {
      throw new Error('STALE_EXECUTION_LEASE');
    }
    session.executionState = 'completed';
    session.executionLeaseToken = null;
    session.executionLeaseExpiresAt = null;
    session.cachedResult = cachedResult;
    this.save();
    return session;
  }

  failSessionExecution({ sessionId, leaseToken = null, lastError = null }) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (leaseToken && session.executionLeaseToken !== leaseToken) {
      throw new Error('STALE_EXECUTION_LEASE');
    }
    session.executionState = 'failed';
    session.executionLeaseToken = null;
    session.executionLeaseExpiresAt = null;
    session.lastError = lastError;
    this.save();
    return session;
  }
}

export const store = new Store();
