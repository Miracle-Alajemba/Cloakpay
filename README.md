# CloakPay 🛡️⚡

**Per-request API monetization powered by shielded Zcash (Zcash Testnet MVP).**

> "Pay for one API request—not a subscription."  
> CloakPay helps API providers monetize individual API requests using shielded Zcash on Zcash Testnet. A user pays from any compatible shielded Zcash wallet, and access is granted after the payment is verified on-chain—without user accounts, passwords, or persistent Web3 browser wallet connections.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-cloakpay--zec.vercel.app-10b981?style=for-the-badge&logo=vercel)](https://cloakpay-zec.vercel.app)
[![Zcash Network](https://img.shields.io/badge/Network-Zcash%20Testnet%20(TAZ)-f4b728?style=for-the-badge&logo=zcash)](https://z.cash)
[![Standards](https://img.shields.io/badge/Standards-RFC%209110%20%7C%20ZIP--321-blue?style=for-the-badge)](https://zips.z.cash/zip-0321)

---

## 🌐 Deployments & Architecture Notice

- **Production Static Frontend:** [https://cloakpay-zec.vercel.app](https://cloakpay-zec.vercel.app)
- **Repository:** [https://github.com/Miracle-Alajemba/Cloakpay](https://github.com/Miracle-Alajemba/Cloakpay)

> ⚠️ **Testnet & Hosting Architecture Notice:**
> - **Network:** This project operates on **Zcash Testnet**. The payment token is **TAZ** (Testnet ZEC), which has **no real-world monetary value**.
> - **Payment Amount:** Standard testnet paywall amount is **0.001 TAZ** (100,000 zatoshis).
> - **Backend Hosting:** The Vercel deployment hosts the client-side frontend (with an interactive demo simulator fallback). **The live watch-only Testnet verification backend runs locally (`server/server.mjs`)** on `http://127.0.0.1:3001` and connects to public Zcash Testnet lightwalletd indexers.

---

## ⚡ Overview & Problem Statement

### The Problem with Traditional API Monetization
* **SaaS Subscription Fatigue:** API providers either enforce $20–$100+/month recurring SaaS tiers or require credit cards with KYC, identity tracking, and billing profiles.
* **Public Blockchain Linkage:** Traditional Web3 payment models (Ethereum, Solana) expose caller wallet addresses, token balances, and entire transaction graphs on public explorers.
* **Browser Wallet Telemetry:** Connecting Web3 browser wallets leaks RPC endpoint telemetry, client IP addresses (via RPC providers), and cross-site session fingerprints.

### The CloakPay Solution
CloakPay enables API providers to gate individual REST or streaming endpoints behind micropayments denominated in shielded Zcash:
* **Accountless & Frictionless:** Users do not register, create passwords, or link credit cards.
* **Shielded On-Chain:** Payments use Zcash **Orchard shielded note pools**. Senders, recipients, and transaction amounts are concealed from public blockchain observers when shielded transactions are used.
* **ZIP-321 Encrypted Memos:** An ephemeral cryptographic session token (`cp_testnet_<entropy>`) is embedded in the 512-byte shielded memo field.
* **Watch-Only Architecture:** The API server operates in watch-only mode and contains **no private spending keys** or seed phrases.

> **RFC 9110 Compliance Note:**  
> RFC 9110 reserves HTTP 402 (‘Payment Required’) for future use; it does not define a payment protocol. CloakPay uses 402 as its application-level payment challenge and supplies payment instructions using a ZIP-321 URI.

---

## 🔬 Architecture & The 3-Step Flow

```
+---------------------+              +-----------------------+              +------------------------+
| Client / AI User    |              | CloakPay API Gateway  |              | Zcash Shielded Mempool |
+---------------------+              +-----------------------+              +------------------------+
           |                                     |                                       |
           |--- 1. POST /v1/ai/inference ------->|                                       |
           |    (Unauthenticated API request)    |                                       |
           |                                     |                                       |
           |<-- 2. HTTP 402 Payment Required ----|                                       |
           |    - ZIP-321 Payment URI            |                                       |
           |    - Ephemeral session token        |                                       |
           |    - Base64url memo parameter       |                                       |
           |                                     |                                       |
           |--- 3. Broadcast Shielded Note --------------------------------------------->|
           |    (0.001 TAZ with session memo)    |                                       |
           |                                     |<-- 4. Server scans note via Watch-Only|
           |                                     |       (Matches session token in memo) |
           |                                     |                                       |
           |<-- 5. HTTP 200 Unlocked Payload ----|                                       |
           |    (Full response unlocked)         |                                       |
```

### Step 1: Request a Paid API Resource
The client invokes a protected API route. The provider intercepts the call and responds with an **HTTP 402 Payment Required** challenge containing:
* A Zcash Testnet Unified Address (`utest1...`)
* The required amount (**0.001 TAZ** / 100,000 zatoshis)
* A standard **ZIP-321 URI** with an ephemeral session token encoded in Base64url (`RFC 4648 §5` without `=` padding).

### Step 2: Receive Payment Request & Pay from Wallet
The user opens any ZIP-321 compatible Zcash wallet (e.g. **Zingo! CLI**, **Zashi**, or **YWallet** configured for Testnet) and scans the QR code or copies the payment parameters. The wallet broadcasts an Orchard shielded note carrying the session memo. On-chain transaction details remain concealed.

### Step 3: IVK Note Detection & Access Unlock
In the target protocol design, the API provider operates with an Incoming Viewing Key (IVK) to scan shielded notes without spending authority. In the current local Testnet MVP implementation, watch-only scanning is handled via the `zingo-cli` light client loaded with a Unified Full Viewing Key (UFVK) pointing to a Testnet lightwalletd server (`testnet.zec.rocks:443`). Standalone IVK-only daemon integration (e.g. via `zebrad`/`zaino` gRPC) remains on the roadmap.

When the scanner detects a note matching the exact amount (100,000 zatoshis) and session memo with $\ge 1$ block confirmation, the backend atomically consumes the transaction ID (replay protection) and releases the unlocked response.

---

## 🛡️ Technical & Privacy Boundary

Shielded Zcash hides transaction details from public blockchain observers when shielded transactions are used. It does not make API use anonymous: the API provider sees the HTTP request it receives and may observe the caller’s IP address and transport metadata.

---

## 📊 Implementation Status: What Works Today vs. Roadmap

| Feature | Status | Description |
| :--- | :--- | :--- |
| **HTTP 402 Payment Challenge API** | ✅ Implemented | Server returns RFC 9110 compliant `WWW-Authenticate: Zcash-ZIP321 ...` challenge with 128-bit session entropy and 15-minute expiry. |
| **Express Route Middleware Sample** | ✅ Implemented | `server/middleware.mjs` and `server/sample-express-app.mjs` demonstrate protecting an API route with challenge generation, SHA-256 request binding, concurrency locks, and fail-closed verification. |
| **Spec-Compliant ZIP-321 Builder** | ✅ Implemented | Strict RFC 4648 §5 Base64url encoding without `=` padding; parses and generates standard `zcash:` URIs. |
| **Live Testnet Watch-Only Scanner** | ⚠️ Disabled by Default | `server/scanner.mjs` validates static prerequisites (`zingo-cli`, `zingo-wallet.dat`, network, UFVK format), but live 20s interactive `zingo-cli` scanning is disabled by default because it cannot reliably await sync completion or safely recover from mid-write termination (`ready: false` without a persistent daemon). |
| **Atomic Replay Protection & Durable Store** | ✅ Implemented | `server/turso-store.mjs` (`TursoSessionStore` via Turso/libSQL) enforces DB-level `txid` uniqueness, recoverable execution leases, versioned schema validation, and bounded response caching; `server/store.mjs` / `MemorySessionStore` are local Testnet/dev only. |
| **Confirmation Threshold Gate** | ✅ Implemented | Defaults to `1` confirmation on Testnet and `6` on Mainnet (`ZCASH_MIN_CONFIRMATIONS` configurable), rejecting mixed-pool or missing/zero-`blockheight` transfers. Higher thresholds reduce but do not eliminate reorg risk. |
| **Automated Verification Suites** | ✅ Implemented | Unit, mocked-DB, local libSQL `file:`, and E2E suites across `test-e2e.mjs` (39 tests), `test-backend-cases.mjs`, `test-middleware.mjs`, and `packages/cloakpay-express/test/middleware.test.mjs`. |
| **Live `zebrad` / `zaino` gRPC Daemon** | 🔄 Planned | Direct background service connecting to Zebra/Zaino nodes for standalone IVK memo decryption and live Mainnet verification without interactive CLI dependencies. |
| **Mainnet Production Deployment** | 🔄 Planned | Live Mainnet end-to-end testing with Turso Cloud, multi-indexer failover, and persistent scanner daemon still required before production launch. |

### Mainnet integration in progress

- **npm preview (`@cloakpay/express@0.1.0-preview.1`):** Published under npm's `next` dist-tag (`0.0.0-stage` remains `latest`). The preview's built-in `zingo-cli` scanner is disabled (`503`) and requires a custom `verifier` function.
- **Rust watch-only sidecar (`services/zcash-sidecar/`):** In-progress integration on the `testnet-payment-mvp` branch (not included in the published `@cloakpay/express@0.1.0-preview.1` tarball).
- **Current test scope:** Sidecar, middleware, and payment tests so far run offline against synthetic vectors/`MockNet`, local `file:` libSQL databases, or mocked HTTP/verifier responses.
- **Unverified items:** Live `zec.rocks:443` / Mainnet scanning, live Turso Cloud connectivity, and a real Mainnet Orchard payment end-to-end have **not** yet been verified.

---

## 🔌 Backend API Endpoints

When running `node server/server.mjs` on `http://127.0.0.1:3001`:

- **`GET /api/health`**: Returns system health, network designation (`Zcash Testnet`), merchant Orchard address, TAZ notice, and scanner readiness status.
- **`GET /api/scanner-status`**: Returns detailed scanner telemetry (`ready`, `prerequisitesOk`, `lastScanAgeMs`, `freshnessLimitMs`, `stale`, `inFlight`, `verificationNotes`, and sanitized configuration summary). `ready: true` requires a fresh (<= 30s), error-free scan for the active network with no refresh in flight. Installed `zingo-cli` has no standalone read-only command to verify a `zingo-wallet.dat` file's internal network or UFVK-to-address derivation without loading the wallet, so `verifyScannerPrerequisites()` validates static config/binary/file presence only.
- **`POST /api/payment-challenge`**:
  - Request body: `{ presetId: "swiss-zk" }`
  - Response: HTTP 402 with `WWW-Authenticate: Zcash-ZIP321 address="...", amount="0.001", memo="cp_testnet_..."` and session metadata.
- **`POST /api/verify-payment`**:
  - Request body: `{ sessionId: "sess_..." }`
  - Response: Checks watch-only scanner for matching note. Returns `{ status: "waiting", unlocked: false }` until confirmed, then `{ status: "confirmed", unlocked: true, data: { ... } }`.

---

## 💻 Developer Integration Patterns

### Install `@cloakpay/express` from npm

Protect any Express route behind an HTTP 402 Zcash shielded payment challenge using the standalone [`@cloakpay/express`](packages/cloakpay-express/README.md) middleware package:

```bash
npm install @cloakpay/express express
```

```javascript
import express from 'express';
import { cloakPayGate, TursoSessionStore } from '@cloakpay/express';

const app = express();
app.use(express.json());

// For Mainnet, TursoSessionStore (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN) is required.
// Omit `store` to auto-select TursoSessionStore on Mainnet (or when TURSO_DATABASE_URL is set)
// and MemorySessionStore for local Testnet development/unit tests only.
const gate = cloakPayGate({
  amountZatoshis: 100000, // 0.001 ZEC / TAZ
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
  store: process.env.TURSO_DATABASE_URL ? new TursoSessionStore() : undefined,
});

app.post('/api/v1/inference', gate, (req, res) => {
  res.json({
    status: 'success',
    txid: req.cloakPay.txid,
    amountZEC: req.cloakPay.amountZEC,
    network: req.cloakPay.network,
  });
});

app.listen(3000);
```

### Mainnet Setup (Read-Only UFVK + Turso Required)

CloakPay supports Zcash Mainnet configuration with a Mainnet Unified Address (`u1...`), a pre-initialized watch-only wallet (`zingo-wallet.dat` in `MERCHANT_DATA_DIR`), and a durable Turso/libSQL session store (`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`):

```bash
ZCASH_NETWORK=mainnet
ZCASH_LIGHTWALLETD_URL=https://zec.rocks:443
ZCASH_MERCHANT_ADDRESS=u1your_mainnet_unified_address_here
MERCHANT_DATA_DIR=/secure/path/cp_merchant_watch_mainnet
ZCASH_MIN_CONFIRMATIONS=6
TURSO_DATABASE_URL=libsql://your-database-name.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token_here
# Optional: ZCASH_UFVK=uview1... (validated against network; never passed via CLI argv)
```

- Setting `ZCASH_NETWORK=mainnet` enforces `u1...` payout addresses (rejecting `utest1...` Testnet addresses) and `uview1...` viewing keys (rejecting `uviewtest1...` keys).
- Mainnet **requires** a durable Turso/libSQL session store (`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, configured privately in your host secret manager or an untracked `.env` file) AND a pre-initialized watch-only `zingo-wallet.dat` in `MERCHANT_DATA_DIR`. Mainnet startup fails closed if Turso or the wallet file is missing/unavailable—never falling back to `MemorySessionStore` or passing `ZCASH_UFVK` via process `argv`.
- `ZCASH_MIN_CONFIRMATIONS` defaults to `6` on Mainnet (`1` on Testnet) and rejects mixed-pool or missing/zero-`blockheight` transfers. Higher confirmation counts reduce, but do not prove immunity against, deep chain reorgs.
- Cached response bodies (used for idempotent replay within `maxCacheBytes`) are retained for at most `cacheRetentionMs` (default 15 minutes, capped at session expiry) and automatically purged on a throttled interval, while consumed `txid`s remain permanently in `cloakpay_consumed_txids` to prevent replays.
- **Sidecar Scanner Client (`SidecarScannerClient` / `createSidecarClient`):** Configured via `ZCASH_SCANNER_URL` and optional env-only bearer token `ZCASH_SCANNER_TOKEN` (never hard-coded or logged). Note: this client is a **typed HTTP interface awaiting a real scanner sidecar implementation—not a live payment scanner itself**. Interactive `zingo-cli` scanning remains disabled (`ready: false` unless a real sidecar reports valid, fresh, `watchOnly: true` Mainnet `/v1/health`).
- Note: Interactive `zingo-cli` scanning remains disabled (`ready: false`) until backed by a supervised scanner sidecar daemon (`zebrad`/`zaino` or Rust wallet worker).
- Viewing keys (`ZCASH_UFVK`), database credentials (`TURSO_AUTH_TOKEN`, `TURSO_DATABASE_URL`), and wallet secrets are automatically redacted from API responses, logs, and sanitized error messages.

### Current MVP Integration (Standard HTTP)
In the current Testnet MVP, client applications or middleware interact with the local CloakPay server endpoints via HTTP:

```javascript
// 1. Request an HTTP 402 payment challenge
const challengeRes = await fetch('http://127.0.0.1:3001/api/payment-challenge', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ presetId: 'swiss-zk' }),
});
const { session } = await challengeRes.json();
// Present session.zip321Uri or session.merchantAddress + session.memo to user

// 2. Poll for payment confirmation
const verifyRes = await fetch('http://127.0.0.1:3001/api/verify-payment', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sessionId: session.sessionId }),
});
const verification = await verifyRes.json();
if (verification.unlocked) {
  console.log('Access unlocked:', verification.data);
}
```

### Express Route Middleware Reference Sample (`server/middleware.mjs`)
For server-side applications, CloakPay provides an isolated Express middleware (`cloakPayGate`) demonstrated in `server/sample-express-app.mjs`. It protects individual API routes behind Zcash Testnet payment challenges while keeping all upstream service credentials secure on the backend server:

```javascript
import express from 'express';
import { cloakPayGate, MemorySessionStore } from './server/middleware.mjs';

const app = express();
app.use(express.json());

// Protect exactly one route with CloakPay
app.post(
  '/api/v1/sample-analysis',
  cloakPayGate({
    store: new MemorySessionStore(), // isolated in-memory or custom session store
    merchantAddress: process.env.MERCHANT_ADDRESS,
    amountZatoshis: 100000, // 0.001 TAZ (must be a positive integer)
  }),
  (req, res) => {
    // Upstream credentials remain safely on developer's server
    // req.cloakPay contains verified payment context: { sessionId, txid, amountZatoshis, amountZEC }
    res.json({ status: 'success', data: 'Protected developer response' });
  }
);
```

#### Key Architecture & Security Invariants of `cloakPayGate`:
- **HTTP 402 Challenge Protocol:** Unpaid requests receive HTTP 402 with RFC 9110 compliant `WWW-Authenticate: Zcash-ZIP321 ...` header and a complete ZIP-321 payment URI.
- **Exact Decimal Arithmetic:** Converts integer zatoshis to ZEC using BigInt arithmetic (`zatoshisToZEC`). Rejects non-positive or non-integer amounts. Public quotes and ZIP-321 challenges always share the exact same derived amount.
- **Merchant Address Verification:** Enforces Zcash Testnet unified addresses (`utest1...`). Rejects conflicting addresses when using the live scanner, because the underlying watch-only wallet is bound to a single UFVK.
- **Dedicated Request Header:** Session credentials must be provided via `X-CloakPay-Session: <sessionId>` or `Authorization: CloakPay <sessionId>`. Credential query parameters (`?session=...`) are explicitly rejected with HTTP 400 to prevent session tokens from leaking into web server logs, proxy access logs, and browser histories.
- **SHA-256 Request Binding:** The challenge binds to the HTTP method, route, and a SHA-256 hash of the request identity (`computeRequestHash`). Storing only the 32-byte hexadecimal hash prevents persisting sensitive client request payloads in session memory. Any alteration to the request method, route, or payload is rejected with HTTP 403.
- **Exact-Amount Policy:** Payments must match the exact challenged amount (100,000 zatoshis / 0.001 TAZ). Overpayment handling remains unresolved on the protocol roadmap and overpayments are not accepted.
- **Fail-Closed Verification:** On-chain scanning errors fail closed with HTTP 503 and sanitized error messages. The protected developer route handler is never invoked unless payment confirmation ($\ge 1$ block) is positively verified.
- **Pre-Await Concurrency Locking:** An in-flight promise (`session.inFlightPromise`) is established synchronously before the first `await`. Simultaneous requests for the same session share the single active verification and execution, ensuring neither the payment verifier nor the developer handler executes more than once.
- **Downstream Safety & Safe Retries:** Response completion is captured across all stream methods (`res.write`, `res.end`, `res.json`, `res.send`) up to `maxCacheBytes` (default 1 MiB, counting raw and multibyte UTF-8 bytes accurately). If a developer handler returns an error status (4xx/5xx) or throws an unhandled exception, on-chain payment remains confirmed (`paymentStatus: 'confirmed'`) while execution transitions to `'failed'`, allowing safe client retry without paying again. If a successful response exceeds `maxCacheBytes`, the full response still streams to the first paid caller, the partial cache is cleared, the session is marked completed and non-replayable, and subsequent same-session retries return HTTP 409 Conflict without rerunning the handler.
- **Developer Idempotency Contract:** Because arbitrary external side effects (database writes, third-party API mutations) cannot be rolled back by HTTP middleware upon network failure, and oversized responses cannot be replayed from cache, developer handlers must be designed to be idempotent for a given `req.cloakPay.sessionId` or `req.cloakPay.txid`.
- **Honest Scope Notice:** This is an isolated local Express reference sample, not a published SDK package or production-ready gateway. Automated middleware tests use a mock verifier to test gate logic without requiring a live Zcash Testnet node or lightwalletd connection.

To run the sample Express application:
```bash
node server/sample-express-app.mjs
```

To run the isolated developer-integration middleware test suite:
```bash
npm run test:middleware
# or: node test-middleware.mjs
```

### Proposed Future SDK & IVK Daemon Middleware (Hypothetical Roadmap Design)

> ⚠️ **Roadmap Preview:** The snippets below illustrate a proposed developer middleware pattern for future releases once direct IVK note decryption via `zebrad`/`zaino` gRPC and the `@cloakpay/sdk` package are published. These SDK packages and standalone IVK middleware are **not implemented or available today**. In the active Testnet MVP, watch-only verification is powered by `zingo-cli` (UFVK mode) via the local backend service.

#### Node.js / Express (Hypothetical Future Design)
```javascript
import express from 'express';
// Note: @cloakpay/sdk is a proposed future design and not yet published
// import { cloakpay } from '@cloakpay/sdk';

const app = express();

/*
app.post('/api/v1/ai/inference', 
  cloakpay({
    amount: '0.001', // TAZ
    recipient: process.env.ZCASH_UNIFIED_ADDRESS,
    ivk: process.env.ZCASH_INCOMING_VIEWING_KEY,
    memoPrefix: 'cp_testnet_',
    timeoutSeconds: 900
  }),
  async (req, res) => {
    const stream = await aiModel.generateStream({ prompt: req.body.prompt });
    res.setHeader('Content-Type', 'text/event-stream');
    stream.pipe(res);
  }
);
*/

app.listen(3000);
```

#### Python FastAPI (Hypothetical Future Design)
```python
from fastapi import FastAPI, Depends
import os

app = FastAPI()

# Note: python-cloakpay is a proposed future design and not yet published
# guard = CloakPayGuard(
#     amount_zec="0.001", # TAZ
#     unified_address=os.environ["ZCASH_UNIFIED_ADDRESS"],
#     ivk=os.environ["ZCASH_INCOMING_VIEWING_KEY"]
# )
```

---

## 🛠️ Local Quickstart

### Prerequisites
- Node.js 18+ and npm
- **For live Testnet scanning:** `zingo-cli` installed on PATH (or at `ZINGO_CLI_PATH`) AND an initialized Testnet watch-only wallet directory containing `zingo-wallet.dat`. Note: The default configuration (`~/.cache/cp_merchant_watch`) provides a fallback directory path only; the default configuration alone is **not enough to scan**. Live on-chain note verification requires an initialized watch-only wallet.

### Watch-Only Wallet Setup & Viewing Key Privacy Notice
Live Testnet payment verification requires an initialized watch-only wallet containing `zingo-wallet.dat` in `MERCHANT_DATA_DIR` (defaulting to `~/.cache/cp_merchant_watch`).

> ⚠️ **Process Argument Exposure & Birthday Requirement Notice:**
> - In Zingo CLI, restoring a watch-only wallet from a Unified Full Viewing Key (UFVK) requires passing `--viewkey <UFVK>` together with `--birthday <HEIGHT>` (the block height before the first transaction).
> - Passing sensitive keys as command-line arguments (even when read into a shell variable with `read -r -s`) exposes the expanded key in the host process table (`ps aux`, `/proc/<pid>/cmdline`), where other local processes and users can observe it. Silent input does not prevent process argument exposure.
> - While Zingo CLI supports an environment variable for seed phrases (`ZINGO_SEED`), it currently does not provide an environment variable, file-descriptor, or standard-input mechanism for importing a UFVK.
> - Because a fully verified, safe method for importing the UFVK without exposing it in process arguments is not currently supported by upstream CLI tooling, executable import commands are omitted here. A safe import procedure still needs verification. For local testing, ensure any watch-only wallet initialization is performed strictly on an isolated, trusted single-user host.

### 1. Clone & Install
```bash
git clone git@github.com:Miracle-Alajemba/Cloakpay.git
cd Cloakpay
npm install
```

### 2. Configure Environment (Optional)
```bash
cp .env.example .env
```
Defaults work out-of-the-box for running the backend and issuing challenges, but the default configuration alone is not enough to scan:
- `PORT=3001`
- `HOST=127.0.0.1`
- `MERCHANT_DATA_DIR=~/.cache/cp_merchant_watch` (fallback path; must contain initialized `zingo-wallet.dat` for live scanning)
- `ZINGO_SERVER=https://testnet.zec.rocks:443`

### 3. Run the Backend Server
```bash
npm run server
```
Verify server and scanner health:
```bash
curl http://127.0.0.1:3001/api/health
```

### 4. Run the Frontend Development Server
In a separate terminal:
```bash
npm run dev
```
Open `http://localhost:5173` to test the user interface.

### 5. Run Verification Suites
Run the backend payment security and scanner configuration tests:
```bash
node test-backend-cases.mjs
```
Run the developer-integration middleware tests:
```bash
node test-middleware.mjs
```
Run the frontend crypto and UX integrity tests:
```bash
node test-e2e.mjs
```

### 6. Build for Production
```bash
npm run build
```
Generates an optimized static production bundle in `dist/`.

---

## ⚠️ Known Operational Limits

1. **Not Yet Live-Verified on Mainnet:** Testnet is the default local development mode (`NODE_ENV=production` requires explicit `ZCASH_NETWORK`). Mainnet requires a durable Turso database, a pre-initialized `zingo-wallet.dat`, and a live verifier/daemon; live 20s interactive `zingo-cli` scanning is disabled by default (`ready: false`) until replaced by a persistent watch-only daemon.
2. **Local Backend & Wallet Requirement:** The deployed Vercel site runs client-side simulation. Static scanner prerequisites require `zingo-cli` paired with an initialized watch-only wallet containing `zingo-wallet.dat` in `MERCHANT_DATA_DIR`.
3. **Light Client Dependencies:** Full production operation still requires a persistent `zebrad`/`zaino` gRPC or managed watch-only daemon instead of short-lived interactive CLI spawns.
4. **Confirmation Depth & Reorg Caveat:** Requires `>= 1` confirmation on Testnet and defaults to `>= 6` confirmations on Mainnet (`ZCASH_MIN_CONFIRMATIONS`). Higher thresholds reduce reorg risk, though confirmation count alone does not prove immunity against deep chain reorganizations.
5. **Session Store:** Mainnet/production requires `TursoSessionStore` (`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`) with versioned migrations ([`schema/turso.sql`](schema/turso.sql)), recoverable execution leases, and throttled cache scrubbing; local Testnet dev defaults to `server/data/store.json` / `MemorySessionStore` only when Turso is unset.

---

## 📜 Standards & Specifications
- **HTTP 402**: RFC 9110 Section 15.5.3 (application-level challenge protocol)
- **ZIP-321**: Zcash Payment Request URIs with Base64url memo encoding
- **ZIP-316**: Unified Addresses & Orchard Receiver Pools
- **RFC 4648 §5**: Base64url encoding without padding

---

## ⚖️ License
MIT License. Built for the Zcash ecosystem.
