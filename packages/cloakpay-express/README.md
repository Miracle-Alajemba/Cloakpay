# @cloakpay/express

HTTP 402 pay-per-request payment gate middleware for Express powered by shielded Zcash (Orchard / ZIP-321) and durable Turso/libSQL session storage.

> **Developer Preview Status & Important Limitations**
>
> - **Built-in Zingo CLI payment scanning is currently disabled:** The default built-in `scanForPayment` / `executeScanSession()` path unconditionally fails closed (`503`) because 20-second interactive `zingo-cli` runs cannot safely await sync completion or recover from mid-write termination. **Live Zcash payments do not work out of the box**; you **must** supply your own `verifier` function to `cloakPayGate({ verifier })` or point `ZCASH_SCANNER_URL` at a real scanner sidecar.
> - **Sidecar HTTP client (`SidecarScannerClient` / `createSidecarClient`) is an interface awaiting a real sidecar implementation — not a live payment scanner:** It strictly validates `/v1/health` and `/v1/verify-transfer` JSON contracts and fails closed when no real sidecar is running.
> - **Live Turso Cloud & real Zcash Mainnet/Testnet behavior are unverified:** This package has **not** been tested end-to-end against a live Turso Cloud cluster or live Zcash Mainnet/Testnet nodes, wallets, or sidecars. Current automated tests exercise local `file:` `@libsql/client` SQLite databases, mocked HTTP/verifiers, mocked DB errors, and Express `5.2.1` (Express `4.x` is declared in `peerDependencies` but untested).

## Installation

```bash
npm install @cloakpay/express express
```

Requires **Node.js >= 18.0.0** and **Express >= 4.18.0** (declared peer range; tested on Express 5).

## Quick Start (Express — Custom `verifier` Required)

Because built-in Zingo CLI scanning is currently disabled, `cloakPayGate` **requires** a custom `verifier` function to verify payments (omitting `verifier` fails verification with HTTP `503`). Replace the sample `verifier` below with your own shielded-transaction verification logic before accepting real payments:

```javascript
import express from 'express';
import { cloakPayGate, TursoSessionStore } from '@cloakpay/express';

const app = express();
app.use(express.json());

// On Mainnet, a durable store is required: configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.
// Omitting `store` uses TursoSessionStore on Mainnet (and rejects startup if credentials are missing)
// or when TURSO_DATABASE_URL is set, falling back to MemorySessionStore only in local Testnet/dev.
const gate = cloakPayGate({
  amountZatoshis: 100000, // 0.001 ZEC (Mainnet) or 0.001 TAZ (Testnet)
  merchantAddress: process.env.ZCASH_MERCHANT_ADDRESS,
  store: process.env.TURSO_DATABASE_URL ? new TursoSessionStore() : undefined,
  // Required while built-in Zingo CLI scanning is disabled:
  verifier: async ({ expectedMemo, expectedZatoshis, network, minConfirmations }) => {
    // Query your own trusted Zcash indexer/daemon here (built-in scanning does NOT work out of the box).
    // Return null while unpaid or below minConfirmations (defaults: 6 Mainnet, 1 Testnet).
    // Return { status: 'confirmed', txid, confirmations, amountZatoshis, amountZEC } once settled.
    void expectedMemo;
    void expectedZatoshis;
    void network;
    void minConfirmations;
    return null;
  },
});

app.post('/api/v1/inference', gate, (req, res) => {
  // Reaches here only after your verifier returns a confirmed payment meeting minConfirmations
  res.json({
    status: 'ok',
    txid: req.cloakPay.txid,
    amountZEC: req.cloakPay.amountZEC,
    network: req.cloakPay.network,
  });
});

app.listen(3000);
```

## Mainnet vs Testnet Configuration

CloakPay supports both **Zcash Testnet** (default in local development) and **Zcash Mainnet** via environment variables or middleware options. When `NODE_ENV=production`, `ZCASH_NETWORK` must be set explicitly.

### Mainnet (Turso + Pre-Initialized Watch-Only Wallet Required)

```bash
ZCASH_NETWORK=mainnet
ZCASH_LIGHTWALLETD_URL=https://zec.rocks:443
ZCASH_MERCHANT_ADDRESS=u1your_mainnet_unified_address_here
MERCHANT_DATA_DIR=/secure/path/cp_merchant_watch_mainnet
ZCASH_MIN_CONFIRMATIONS=6
TURSO_DATABASE_URL=libsql://your-database-name.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token_here
# Optional: ZCASH_UFVK=uview1... (validated for prefix only; never passed in CLI argv)
```

- **`ZCASH_NETWORK=mainnet`**: Switches challenge URIs, memo prefixes (`cp_mainnet_...`), pricing currency (`ZEC`), default Mainnet confirmation threshold (`6`), and rejects Testnet addresses (`utest1...`).
- **`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`**: Required on Mainnet (never falls back to `MemorySessionStore`). Configure privately via your secret manager or `.env`.
- **`MERCHANT_DATA_DIR` & `zingo-wallet.dat`**: Watch-only wallet must be pre-initialized offline in `MERCHANT_DATA_DIR`; CloakPay never passes `ZCASH_UFVK` via `zingo-cli --viewkey` process arguments.
- **`ZCASH_LIGHTWALLETD_URL`**: Defaults to `https://zec.rocks:443` on Mainnet and `https://testnet.zec.rocks:443` on Testnet.
- **`ZCASH_MIN_CONFIRMATIONS`**: Defaults to `6` on Mainnet and `1` on Testnet. Higher thresholds reduce—but do not eliminate—chain reorg risk.

### Testnet (Default)

```bash
ZCASH_NETWORK=testnet
ZCASH_LIGHTWALLETD_URL=https://testnet.zec.rocks:443
ZCASH_MERCHANT_ADDRESS=utest1your_testnet_unified_address_here
ZCASH_UFVK=uviewtest1your_read_only_testnet_ufvk_here
```

## Middleware Options (`cloakPayGate(options)`)

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `network` | `'testnet' \| 'mainnet'` | `process.env.ZCASH_NETWORK \|\| 'testnet'` | Target Zcash network. |
| `merchantAddress` | `string` | `process.env.ZCASH_MERCHANT_ADDRESS` | Unified Address (`u1...` on Mainnet, `utest1...` on Testnet). |
| `amountZatoshis` | `number` | `100000` (0.001 ZEC) | Exact integer amount required in zatoshis. |
| `ttlMinutes` | `number` | `15` | Challenge session lifetime in minutes. |
| `minConfirmations` | `number` | `1` (Testnet) / `6` (Mainnet) | Minimum confirmations required before unlock (reduces, but does not prove immunity against, reorgs). |
| `executionLeaseMs` | `number` | `60000` (60s) | Lease TTL before a crashed worker's `'executing'` session can be reclaimed atomically. |
| `maxCacheBytes` | `number` | `1048576` (1 MiB) | Maximum response size (in UTF-8 / raw bytes) retained in memory/DB for idempotent replay. |
| `cacheRetentionMs` | `number` | `900000` (15m) | Max retention duration (ms) for cached API response bodies, capped at session expiry (`0` disables body retention). |
| `store` | `TursoSessionStore \| MemorySessionStore` | Auto (`TursoSessionStore` on Mainnet / when `TURSO_DATABASE_URL` is set) | Session & replay-protection store. Mainnet strictly requires a durable store. |
| `verifier` | `Function` | Built-in `scanForPayment` (disabled; auto-uses sidecar client if `ZCASH_SCANNER_URL` is set) | Custom async verifier `({ expectedMemo, expectedZatoshis, network, merchantAddress, minConfirmations }) => payment \| null`. Required unless `ZCASH_SCANNER_URL` points to a real sidecar. |
| `scannerUrl` | `string` | `process.env.ZCASH_SCANNER_URL` | Optional HTTP(S) base URL for `SidecarScannerClient` (bearer auth read exclusively from env var `ZCASH_SCANNER_TOKEN`). |

## Durable Session Store (Turso / libSQL)

For Mainnet or multi-instance production, CloakPay uses Turso (`@libsql/client`) via `TursoSessionStore` to persist sessions, recoverable execution leases, bounded cached results, and globally unique consumed `txid`s across restarts and concurrent workers.

* **`MemorySessionStore` is restricted to local Testnet dev and unit tests.** When `ZCASH_NETWORK=mainnet` (or `network: 'mainnet'`), `cloakPayGate` refuses to start unless a durable store is configured (`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for remote databases) and fails closed if Turso is unavailable.
* **Private credential configuration:** Export `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` via your host secret manager or an untracked `.env` file at runtime (`loadEnv()` loads `.env` automatically). Never hard-code or commit these credentials.
* **Schema migrations & verification:** `TursoSessionStore.init()` executes versioned migrations (`cloakpay_schema_migrations`) and validates required columns and primary keys (`PRAGMA table_info(...)`), failing closed on incompatible schemas. You can also inspect [`schema/turso.sql`](schema/turso.sql).

## Handler Idempotency, Retries, `maxCacheBytes` & Cache Retention

- **Idempotency Requirement:** Because HTTP middleware cannot roll back external side effects (database mutations, webhooks, upstream API charges), downstream route handlers **must be idempotent** for a given `req.cloakPay.sessionId` (or `req.cloakPay.txid`). Recoverable execution leases (`executionLeaseMs`) allow crashed workers' expired leases to be reclaimed safely only when handlers are idempotent.
- **Safe Retries on Handler Failure:** If your route handler returns a `4xx`/`5xx` status or throws an unhandled exception, the verified on-chain payment remains confirmed (`paymentStatus: 'confirmed'`) and execution transitions to `'failed'`. The client can safely retry with the same session header without paying twice.
- **Replay Cache Cap (`maxCacheBytes`):** On a `2xx`/`3xx` response, the full response is always streamed directly to the first paid caller. Byte length is counted accurately (including multibyte UTF-8 strings). If the response stays within `maxCacheBytes`, it is cached for idempotent replay (`X-CloakPay-Replay: idempotent-cached`). If it exceeds `maxCacheBytes`, the partial buffer is cleared immediately, the session is marked completed and non-replayable (`replayable: false`), and subsequent same-session requests return **HTTP 409 Conflict** (`Session Response Not Replayable`) without re-executing your handler.
- **Sensitive Response Body Retention (`cacheRetentionMs`):** Because API responses may contain sensitive data, cached response bodies are stored **at most** until `min(session.expiresAt, completedAt + cacheRetentionMs)` (default 15 minutes). `TursoSessionStore` and `MemorySessionStore` automatically run throttled purges of expired cached bodies (on reads/writes at most once per `purgeIntervalMs`) while retaining `cloakpay_consumed_txids` permanently so spent `txid`s can never be replayed. Setting `cacheRetentionMs: 0` disables storing response bodies (`409 Conflict` with `reason: 'response_caching_disabled'` on retry).

## Scanner Readiness & Verification Limits

- **Live Readiness (`getScannerStatus` & Sidecar Client):** Built-in interactive `zingo-cli` payment scanning remains **disabled** (`ready: false`). Phase 1 provides `createSidecarClient` / `SidecarScannerClient` (also activated automatically when `ZCASH_SCANNER_URL` is configured, reading bearer tokens strictly from `ZCASH_SCANNER_TOKEN` in the environment without logging them). **`SidecarScannerClient` is only a typed HTTP client interface awaiting a real scanner sidecar implementation—not a live payment scanner itself.** It rejects query strings/fragments/credentials/non-root paths in `ZCASH_SCANNER_URL`, restricts plain `http://` to loopback hosts (non-loopback requires `https://` + `ZCASH_SCANNER_TOKEN`), sets `redirect: 'error'`, enforces `maxResponseBytes` (default 64 KiB) before JSON parsing, strictly validates `/v1/health` and `/v1/verify-transfer` (never promoting explicit `'confirming'` to `'confirmed'`), and fails closed (`ready: false` / HTTP `503`) on stale, under-confirmed, mixed-pool, HTTP 5xx, redirect, or timed-out responses.
- **Static Prerequisites vs. Live Readiness (`verifyScannerPrerequisites`):** Confirms network config, sidecar URL format (if `ZCASH_SCANNER_URL` is set), or local `zingo-cli` + `zingo-wallet.dat` file presence only. Neither proves live scanner readiness without a healthy `/v1/health` response.
- **Verification Scope:** Automated tests in this package verify behavior against local `file:` `@libsql/client` SQLite databases, mocked HTTP sidecar responses, mocked verifiers, and mocked Turso failures only. Live Turso Cloud clusters, a real sidecar daemon, and real Zcash Mainnet/Testnet end-to-end payment flows have **not** been tested.

## Protocol Flow

1. Client calls protected endpoint without a session header -> middleware persists a session challenge and returns **HTTP 402** with `WWW-Authenticate: Zcash-ZIP321 ...`, `zip321Uri`, and `sessionId`.
2. Client sends an exact shielded payment with the generated memo, then retries the same request with header `X-CloakPay-Session: <sessionId>` (or `Authorization: CloakPay <sessionId>`).
3. Middleware invokes your custom `verifier` (built-in Zingo CLI scanning is currently disabled), requires exact amount, exact memo, Orchard/Ironwood shielded pool validity (via `matchShieldedTransfer`), and at least `minConfirmations` on-chain confirmations (defaults to **`>= 6` on Mainnet** and **`>= 1` on Testnet**, configurable via `ZCASH_MIN_CONFIRMATIONS` / `minConfirmations`), atomically records `txid` in the session store to prevent replays (`409 Conflict`), and passes verified metadata in `req.cloakPay`.

## License

MIT
