# CloakPay 🛡️⚡

**Per-request API monetization powered by shielded Zcash (Testnet & Mainnet).**

> "Pay for one API request—not a subscription."
> CloakPay lets API providers monetize individual HTTP endpoints using shielded Zcash Orchard micropayments. Callers pay directly from any ZIP-321 compatible shielded wallet, and access unlocks once the payment is verified on-chain—without accounts, API keys, passwords, or persistent browser wallet connections.

[![Live Demo](https://img.shields.io/badge/Live%20Demo-cloakpay--402.vercel.app-10b981?style=for-the-badge&logo=vercel)](https://cloakpay-402.vercel.app/)
[![npm](https://img.shields.io/badge/npm-%40cloakpay%2Fexpress%200.1.0-cb3837?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/@cloakpay/express)
[![Zcash Network](https://img.shields.io/badge/Network-Zcash%20Testnet%20%26%20Mainnet-f4b728?style=for-the-badge&logo=zcash)](https://z.cash)
[![Standards](https://img.shields.io/badge/Standards-RFC%209110%20%7C%20ZIP--321-blue?style=for-the-badge)](https://zips.z.cash/zip-0321)

---

## 🌐 Deployments, Package & Repository

- **Production Frontend Demo:** [https://cloakpay-402.vercel.app/](https://cloakpay-402.vercel.app/)
- **GitHub Repository (`testnet` branch):** [https://github.com/Miracle-Alajemba/Cloakpay/tree/testnet](https://github.com/Miracle-Alajemba/Cloakpay/tree/testnet)
- **npm Middleware Package:** [`@cloakpay/express` (`0.1.0`)](https://www.npmjs.com/package/@cloakpay/express)

> **Architecture & Verification Scope Notice:**
> - **Dual-Network Support:** Supports **Zcash Testnet** (`TAZ`, `utest1...`, `minConfirmations: 1`, `0.001 TAZ` default) and **Zcash Mainnet** (`ZEC`, `u1...`, `minConfirmations: 6`, `0.001 ZEC` default).
> - **Rust Watch-Only Sidecar + Turso Cloud:** Includes a dedicated Rust/Zingo watch-only scanner daemon (`services/zcash-sidecar/`) and a durable Turso/libSQL session and replay-protection store (`server/turso-store.mjs`).
> - **Hosted Frontend vs. Local Backend:** The Vercel deployment hosts the interactive client-side demo; live watch-only scanning runs via the backend (`server/server.mjs`) paired with `cloakpay-zcash-sidecar`.

---

## ⚡ Overview & Problem Statement

### The Problem with Traditional API Monetization
- **SaaS Subscription Fatigue:** API providers either enforce $20–$100+/month recurring SaaS tiers or require credit cards with KYC, identity tracking, and billing profiles.
- **Public Blockchain Linkage:** Transparent payment rails expose caller wallet addresses, balances, and complete transaction graphs on public explorers.
- **Browser Wallet Telemetry:** Connecting Web3 browser wallets leaks RPC endpoint telemetry, client IP addresses, and cross-site session fingerprints.

### The CloakPay Solution
- **Accountless & Frictionless:** Callers never register, create passwords, or link credit cards.
- **Shielded On-Chain:** Payments settle in Zcash **Orchard shielded note pools**, concealing sender, recipient, and amount from public blockchain observers.
- **ZIP-321 Encrypted Memos:** An ephemeral cryptographic session token (`cp_testnet_<entropy>` or `cp_mainnet_<entropy>`) is embedded in the 512-byte shielded memo field.
- **Watch-Only Security:** The API server and sidecar hold **no private spending keys** or seed phrases—only read-only viewing authority.

> **RFC 9110 Compliance Note:**
> RFC 9110 reserves HTTP 402 ("Payment Required") for future use; it does not define a payment protocol. CloakPay uses 402 as its application-level payment challenge and supplies payment instructions via a standard ZIP-321 URI.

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
        |    (0.001 ZEC/TAZ + session memo)   |                                       |
        |                                     |<-- 4. Rust Sidecar scans note via UFVK|
        |                                     |       (Matches session token in memo) |
        |                                     |                                       |
        |<-- 5. HTTP 200 Unlocked Payload ----|                                       |
        |    (Turso atomic txid lock + data)  |                                       |
```

### Step 1: Request a Paid API Resource
The client invokes a protected API route. The middleware intercepts the call and responds with **HTTP 402 Payment Required** containing:
- A Zcash Unified Address (`utest1...` on Testnet or `u1...` on Mainnet)
- The exact required amount (`0.001 TAZ` or `0.001 ZEC` / `100,000` zatoshis)
- A **ZIP-321 URI** with an ephemeral session token encoded in Base64url (`RFC 4648 §5` without `=` padding).

### Step 2: Receive Payment Request & Pay from Wallet
The caller opens any ZIP-321 compatible Zcash wallet (e.g., **Zodl**, **Zashi**, **Zingo! CLI**, or **YWallet**) and scans the QR code or copies the payment parameters. The wallet broadcasts an Orchard shielded note carrying the session memo.

### Step 3: IVK Note Detection & Access Unlock
In the protocol design, the merchant operates with read-only viewing keys so the server never holds spending authority. In the current architecture, continuous watch-only scanning is handled by the Rust/Zingo sidecar (`services/zcash-sidecar/`) configured via `ZCASH_SCANNER_URL` and `ZCASH_SCANNER_TOKEN`, while direct `zebrad` / `zaino` gRPC daemon integration remains on the roadmap.

Once the sidecar detects an Orchard note matching the exact amount and session memo with sufficient block confirmations (`>= 1` on Testnet, `>= 6` on Mainnet), `TursoSessionStore` atomically consumes the `txid` (preventing double-spend/replay across sessions) and releases the protected response.

---

## 🛡️ Technical & Privacy Boundary

Shielded Zcash hides transaction details from public blockchain observers when shielded transactions are used. It does not make API transport anonymous: the API provider sees the HTTP request it receives and may observe the caller’s IP address and network metadata.

---

## 📊 Implementation Status: What Works Today vs. Roadmap

| Feature | Status | Description |
| :--- | :--- | :--- |
| **HTTP 402 Payment Challenge API** | ✅ Implemented & Verified | Returns RFC 9110 `WWW-Authenticate: Zcash-ZIP321 ...` challenges with 128-bit session entropy and 15-minute expiry; verified live on Zcash Mainnet (`HTTP 402`). |
| **Express Middleware (`@cloakpay/express`)** | ✅ Published | Published on npm (`latest`). Supports route protection, SHA-256 request binding, concurrency locking, bounded replay cache (`maxCacheBytes`), and fail-closed verification. |
| **Spec-Compliant ZIP-321 Builder** | ✅ Implemented | Strict RFC 4648 §5 Base64url encoding without `=` padding; parses and generates standard `zcash:` URIs. |
| **Rust Watch-Only Scanner Sidecar** | ✅ Live Mainnet Sync Verified | `services/zcash-sidecar/` compiled in release mode, synced live to Zcash Mainnet chain tip (`3638009+`) against `zec.rocks:443` with exponential backoff retry on transient gRPC EOF errors and bearer-authenticated `/v1/health` + `/v1/verify-transfer`. |
| **Atomic Replay Protection & Turso Cloud** | ✅ Live Cloud Verified | `TursoSessionStore` (`@libsql/client`) verified live against Turso Cloud (`GET /api/health` returning `HTTP 200` with `store.healthy: true`), enforcing DB-level `txid` uniqueness (`cloakpay_consumed_txids`) and recoverable execution leases. |
| **Confirmation Threshold Gate** | ✅ Implemented | Defaults to `1` confirmation on Testnet and `6` on Mainnet (`ZCASH_MIN_CONFIRMATIONS`), rejecting mixed-pool or zero-`blockheight` transfers. |
| **Automated Verification Suites** | ✅ 148/148 Passing | Root and package suites covering unit arithmetic, ZIP-321 encoding, Turso durable replay/leases, sidecar contract E2E, and frontend UX/crypto integrity. |
| **Live On-Chain Orchard Settlement E2E** | 🔄 Next Milestone | Live Mainnet tip sync, Turso Cloud persistence, and Mainnet `HTTP 402` quote generation are verified; broadcasting a funded shielded Orchard payment and polling `POST /api/verify-payment` to `HTTP 200` unlock on-chain is the next step. |
| **Live `zebrad` / `zaino` gRPC Daemon** | 🔄 Planned | Direct background service connecting to Zebra/Zaino nodes for standalone IVK memo decryption without lightwalletd/Zingo wallet dependencies. |

---

## 🔌 Backend API Endpoints

When running `npm run server` on `http://127.0.0.1:3001`:

- **`GET /api/health`**: Returns `HTTP 200` (or `503` if degraded) with network designation (`Zcash Testnet` or `Zcash Mainnet`), merchant Unified Address, Turso durable store health (`store.healthy`), and live sidecar scanner status (`scanner.ready`, `currentHeight`, `lastScanAgeMs`).
- **`GET /api/scanner-status`**: Returns sanitized scanner readiness telemetry (`ready`, `prerequisitesOk`, `currentHeight`, `freshnessLimitMs`, `stale`, `lastError`) without disclosing filesystem paths, tokens, or viewing keys.
- **`POST /api/payment-challenge`**:
  - Request body: `{ "presetId": "swiss-zk" }`
  - Response: `HTTP 402 Payment Required` with `WWW-Authenticate: Zcash-ZIP321 address="...", amount="0.001", memo="..."` and session JSON (`sessionId`, `memo`, `base64urlMemo`, `zip321Uri`, `expiresAt`).
- **`POST /api/verify-payment`**:
  - Request body: `{ "sessionId": "sess_..." }`
  - Response: Queries the watch-only sidecar for a matching Orchard transfer. Returns `HTTP 402` while unpaid or below `minConfirmations`, then atomically records the `txid` in Turso and returns `HTTP 200` (`{ status: "confirmed", unlocked: true, data: { ... } }`).

---

## 💻 Developer Integration (`@cloakpay/express`)

Install the published middleware package from npm:

```bash
npm install @cloakpay/express express
```

```javascript
import express from "express";
import { cloakPayGate, TursoSessionStore } from "@cloakpay/express";

const app = express();
app.use(express.json());

// Mainnet automatically requires TursoSessionStore (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN)
// and a live watch-only scanner sidecar (ZCASH_SCANNER_URL + ZCASH_SCANNER_TOKEN).
const gate = cloakPayGate({
  amountZatoshis: 100000, // 0.001 ZEC (Mainnet) or 0.001 TAZ (Testnet)
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
  store: process.env.TURSO_DATABASE_URL ? new TursoSessionStore() : undefined,
});

app.post("/api/v1/inference", gate, (req, res) => {
  res.json({
 status: "success",
 txid: req.cloakPay.txid,
 amountZEC: req.cloakPay.amountZEC,
 network: req.cloakPay.network,
  });
});

app.listen(3000);
```

---

## 🛠️ Local Quickstart

### Prerequisites
- **Node.js 18+** and **npm**
- **Rust toolchain (`cargo`)** (only needed when running the watch-only sidecar `services/zcash-sidecar/`)
- **Turso Cloud database** (`TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`) for Mainnet or durable multi-worker storage

### 1. Clone & Install
```bash
git clone -b testnet git@github.com:Miracle-Alajemba/Cloakpay.git
cd Cloakpay
npm install
```

### 2. Configure Environment
```bash
cp .env.example .env
```
Key environment variables:
- `PORT=3001` / `HOST=127.0.0.1`
- `ZCASH_NETWORK=testnet` (or `mainnet`)
- `ZCASH_MERCHANT_ADDRESS=utest1...` (or `u1...` on Mainnet)
- `ZCASH_SCANNER_URL=http://127.0.0.1:8099` and `ZCASH_SCANNER_TOKEN=<bearer-token>` (when connecting to `cloakpay-zcash-sidecar`)
- `TURSO_DATABASE_URL=libsql://...` and `TURSO_AUTH_TOKEN=<token>` (required on Mainnet)

### 3. Run the Watch-Only Sidecar & Backend Server
In terminal 1 (optional, for live Zcash scanning):
```bash
cargo run --release --manifest-path services/zcash-sidecar/Cargo.toml
```
In terminal 2:
```bash
npm run server
curl http://127.0.0.1:3001/api/health
```

### 4. Run the Frontend Development Server
In terminal 3:
```bash
npm run dev
```
Open `http://localhost:5173` to interact with the UI.

### 5. Run All Verification Suites (148 Tests)
```bash
npm test
npm --prefix packages/cloakpay-express test
node test-e2e.mjs
```

### 6. Build for Production
```bash
npm run build
```

---

## 📜 Standards & Specifications
- **HTTP 402**: RFC 9110 Section 15.5.3 (application-level challenge protocol)
- **ZIP-321**: Zcash Payment Request URIs with Base64url memo encoding
- **ZIP-316**: Unified Addresses & Orchard Receiver Pools
- **RFC 4648 §5**: Base64url encoding without padding

---

## ⚖️ License
MIT License. Built for the Zcash ecosystem.
