# @cloakpay/express

HTTP 402 pay-per-request payment gate middleware for Express powered by shielded Zcash (Orchard / ZIP-321), a watch-only Rust scanner sidecar, and durable Turso/libSQL session storage.

> **Architecture & Verification Scope**
>
> - **Watch-Only Sidecar or Custom `verifier` Required:** Interactive 20-second `zingo-cli` process spawning is disabled by default (`503` fail-closed). Configure `ZCASH_SCANNER_URL` + `ZCASH_SCANNER_TOKEN` to connect to the CloakPay Rust watch-only sidecar (`services/zcash-sidecar/`), or supply your own async `verifier` function to `cloakPayGate({ verifier })`.
> - **Live Verified Components:** `SidecarScannerClient` + `cloakpay-zcash-sidecar` have been verified syncing live to Zcash Mainnet tip (`zec.rocks:443`), `TursoSessionStore` has been verified live against Turso Cloud (`HTTP 200` health and schema migrations), and `HTTP 402` ZIP-321 challenge issuance has been verified live on Zcash Mainnet.
> - **Remaining End-to-End Step:** Live on-chain Mainnet/Testnet Orchard note settlement after broadcasting a real wallet payment is not yet executed on-chain in this release. Automated suites cover local `file:` libSQL databases, mocked Turso errors, mocked HTTP sidecars, and Express `5.2.1`.

## Installation

```bash
npm install @cloakpay/express express
```

Requires **Node.js >= 18.0.0** and **Express >= 4.18.0**.

## Quick Start (Express + Watch-Only Sidecar or Custom Verifier)

```javascript
import express from "express";
import { cloakPayGate, TursoSessionStore } from "@cloakpay/express";

const app = express();
app.use(express.json());

// Option A (Recommended): Set ZCASH_SCANNER_URL + ZCASH_SCANNER_TOKEN in your environment
// to verify Orchard payments automatically via the Rust watch-only sidecar.
// Option B: Pass a custom `verifier` callback below.
const gate = cloakPayGate({
  amountZatoshis: 100000, // 0.001 ZEC (Mainnet) or 0.001 TAZ (Testnet)
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
  store: process.env.TURSO_DATABASE_URL ? new TursoSessionStore() : undefined,
});

app.post("/api/v1/inference", gate, (req, res) => {
  res.json({
 status: "ok",
 txid: req.cloakPay.txid,
 amountZEC: req.cloakPay.amountZEC,
 network: req.cloakPay.network,
  });
});

app.listen(3000);
```

## Mainnet vs Testnet Configuration

CloakPay supports both **Zcash Testnet** (default in local development) and **Zcash Mainnet**. When `NODE_ENV=production`, `ZCASH_NETWORK` must be set explicitly.

### Mainnet (Turso Cloud + Watch-Only Sidecar Required)

```bash
ZCASH_NETWORK=mainnet
ZCASH_MERCHANT_ADDRESS=u1your_mainnet_unified_address_here
ZCASH_MIN_CONFIRMATIONS=6
ZCASH_SCANNER_URL=http://127.0.0.1:8099
ZCASH_SCANNER_TOKEN=your_sidecar_bearer_token_here
TURSO_DATABASE_URL=libsql://your-database-name.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token_here
```

- **`ZCASH_NETWORK=mainnet`**: Switches challenge URIs, memo prefixes (`cp_mainnet_...`), pricing currency (`ZEC`), default Mainnet confirmation threshold (`6`), and rejects Testnet addresses (`utest1...`).
- **`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`**: Required on Mainnet (never falls back to `MemorySessionStore`).
- **`ZCASH_SCANNER_URL` / `ZCASH_SCANNER_TOKEN`**: Connects `SidecarScannerClient` to the watch-only scanner daemon over loopback `http://` or remote `https://` with bearer authentication.

### Testnet (Default)

```bash
ZCASH_NETWORK=testnet
ZCASH_MERCHANT_ADDRESS=utest1your_testnet_unified_address_here
ZCASH_SCANNER_URL=http://127.0.0.1:8099
ZCASH_SCANNER_TOKEN=your_sidecar_bearer_token_here
```

## Middleware Options (`cloakPayGate(options)`)

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `network` | `"testnet" | "mainnet"` | `process.env.ZCASH_NETWORK || "testnet"` | Target Zcash network. |
| `merchantAddress` | `string` | `process.env.ZCASH_MERCHANT_ADDRESS` | Unified Address (`u1...` on Mainnet, `utest1...` on Testnet). |
| `amountZatoshis` | `number` | `100000` (0.001 ZEC) | Exact integer amount required in zatoshis. |
| `ttlMinutes` | `number` | `15` | Challenge session lifetime in minutes. |
| `minConfirmations` | `number` | `1` (Testnet) / `6` (Mainnet) | Minimum confirmations required before unlock. |
| `executionLeaseMs` | `number` | `60000` (60s) | Lease TTL before a crashed worker’s `"executing"` session can be reclaimed atomically. |
| `maxCacheBytes` | `number` | `1048576` (1 MiB) | Maximum response size (in UTF-8 / raw bytes) retained in memory/DB for idempotent replay. |
| `cacheRetentionMs` | `number` | `900000` (15m) | Max retention duration (ms) for cached API response bodies, capped at session expiry (`0` disables body retention). |
| `store` | `TursoSessionStore | MemorySessionStore` | Auto (`TursoSessionStore` on Mainnet / when `TURSO_DATABASE_URL` is set) | Session & replay-protection store. Mainnet strictly requires a durable store. |
| `verifier` | `Function` | Auto-uses `SidecarScannerClient` if `ZCASH_SCANNER_URL` is set | Custom async verifier `({ expectedMemo, expectedZatoshis, network, merchantAddress, minConfirmations }) => payment | null`. |
| `scannerUrl` | `string` | `process.env.ZCASH_SCANNER_URL` | HTTP(S) base URL for `SidecarScannerClient` (bearer token read strictly from `ZCASH_SCANNER_TOKEN`). |

## Durable Session Store, Retries & Replay Safety

- **Atomic Replay Protection:** `TursoSessionStore` enforces database-level `txid` uniqueness in `cloakpay_consumed_txids` alongside versioned migrations (`cloakpay_schema_migrations`, [`schema/turso.sql`](schema/turso.sql)). Replaying a spent `txid` on another session fails closed with `HTTP 409 Conflict`.
- **Idempotency & Safe Retries:** Downstream handlers must be idempotent for a given `req.cloakPay.sessionId` / `req.cloakPay.txid`. If a handler returns `4xx`/`5xx` or throws, on-chain payment remains confirmed so the caller can retry safely without paying twice.
- **Bounded Cache (`maxCacheBytes` & `cacheRetentionMs`):** Successful responses up to `maxCacheBytes` are cached for idempotent replay (`X-CloakPay-Replay: idempotent-cached`) and automatically purged after `cacheRetentionMs` while consumed `txid`s remain permanently locked.

## License

MIT
