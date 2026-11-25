# CloakPay Zcash Mainnet Scanner Sidecar

Standalone Rust watch-only HTTP sidecar service in `services/zcash-sidecar/` built on pinned `zingolib` + `pepper-sync` APIs and implementing the HTTP contract expected by [`packages/cloakpay-express/src/sidecar-client.mjs`](../../packages/cloakpay-express/src/sidecar-client.mjs).

## Pinned Dependencies

All runtime and dev dependencies in `Cargo.toml` use exact `=X.Y.Z` pins locked in `Cargo.lock`:

- Zcash sync & keys: `zingolib = "=8.0.0"`, `pepper-sync = "=0.7.0"`, `orchard = "=0.16.0"`, `zcash_keys = "=0.17.0"`, `zcash_primitives = "=0.31.0"`, `zcash_protocol = "=0.11.0"`, `zcash_address = "=0.14.0"`, `zingo-status = "=0.3.0"`, `zip32 = "=0.3.0"`
- HTTP, auth, JSON, runtime: `axum = "=0.8.9"`, `blake2b_simd = "=1.0.5"`, `chrono = "=0.4.45"`, `serde = "=1.0.229"`, `serde_json = "=1.0.151"`, `subtle = "=2.6.1"`, `thiserror = "=2.0.19"`, `tokio = "=1.53.1"`, `tracing = "=0.1.44"`, `tracing-subscriber = "=0.3.23"`, `http = "=1.5.0"`, `hex = "=0.4.3"`
- Dev/offline tests: `bip0039 = "=0.14.0"`, `http-body-util = "=0.1.5"`, `hyper = "=1.13.0"`, `hyper-util = "=0.1.21"`, `tempfile = "=3.27.0"`, `tower = "=0.5.3"`, `zingo_common_components = "=0.4.0"`, `zingo_test_vectors = "=0.0.1"`, `zingolib = { version = "=8.0.0", features = ["testutils"] }`

## Architecture & Guarantees

- **No secrets in CLI `argv` & strict secret file permissions:** `src/main.rs` refuses any CLI arguments and loads secrets exclusively from environment variables or protected files/FDs (`CLOAKPAY_UFVK` / `CLOAKPAY_UFVK_FILE`, `ZCASH_SCANNER_TOKEN` / `ZCASH_SCANNER_TOKEN_FILE`, or `CLOAKPAY_SIDECAR_TOKEN` / `_FILE`). On Unix, regular secret files MUST use restrictive owner-only permissions (`chmod 0600` or `0400`); group- or world-accessible secret files (`mode & 0o077 != 0`) are rejected at startup without logging paths or secret contents.
- **Constant-time Bearer authentication & strict JSON Content-Type:** Both `GET /v1/health` and `POST /v1/verify-transfer` require `Authorization: Bearer <token>`, compared over fixed-length 32-byte BLAKE2b digests using `subtle::ConstantTimeEq` so token length differences cannot leak expected length. `POST /v1/verify-transfer` strictly requires a valid UTF-8 `Content-Type: application/json` header (returning `415 Unsupported Media Type` if missing or invalid). Secrets are redacted from errors and `Debug` impls.
- **Mainnet-only startup invariants, persisted wallet checks & transport/bind guards:** Enforces `ZCASH_NETWORK=mainnet`, Mainnet UFVK (`uview1...`, single account `AccountId::ZERO`, watch-only `UnifiedKeyStore::View` with zero spending capability), persisted wallet UFVK/chain/birthday/transparent-discovery reconciliation (safely updating runtime settings such as `shutdown_on_completion=false` or refusing startup if persisted state risks missed blocks), Mainnet Orchard receiver derivation (`orchard::keys::FullViewingKey::scope_for_address == Some(Scope::External)`), loopback-only plaintext HTTP bind enforcement on Mainnet (`CLOAKPAY_SIDECAR_BIND` — non-loopback HTTP requires explicit non-Mainnet dev opt-in and is forbidden on Mainnet), strict indexer URI validation (`CLOAKPAY_INDEXER_URI` HTTPS for non-loopback, no userinfo, query, fragment, or non-root/ambiguous path), and indexer `GetLightdInfo.chainName == "main"` verification before continuous sync begins.
- **Sync freshness & fail-closed readiness:** `lastSyncedAt` advances only when a new continuous-sync event proves the scanner is caught up to the verified tip with all scan ranges `ScanPriority::Scanned`. `GetLightdInfo` alone verifies connectivity and chain identity but never refreshes `lastSyncedAt`; stalled, paused, errored, or incomplete scans report `ready: false` and fail closed (`503`) once freshness expires.
- **Single-writer lock & graceful shutdown:** Holds an exclusive `std::fs::File::try_lock()` lock at `<CLOAKPAY_WALLET_DIR>/cloakpay-sidecar.lock` for the service lifetime. On `SIGINT`/`SIGTERM`, closes HTTP serving, stops sync (`stop_sync` + `await_sync`), drains `shutdown_save_task`, calls atomic `flush()`, and releases the lock last.
- **Contract-matched HTTP API & fail-closed validation:**
  - `GET /v1/health`: returns `{ ok, ready, network, merchantAddress, watchOnly, currentHeight, lastSyncedAt, syncError }`, staying `ready: false` until initial sync completes and freshness (`<= max_sync_age`) holds.
  - `POST /v1/verify-transfer`: strictly parses `{ expectedMemo, expectedZatoshis, network, merchantAddress, minConfirmations? }` (`deny_unknown_fields`, bounded request/response bytes, request timeout). Matches only pure `Orchard`/`Ironwood` transactions delivered to the verified merchant receiver with exact memo and amount, rejecting unrelated receivers, under/overpayments, mixed-pool (Sapling/Transparent) transactions, and never promoting `mempool`, `confirming`, `not_found`, or `Failed`/reorged transfers to `confirmed`.

## Limitations & Live-Mainnet Status

> **Important:** All verification in this repository ran against synthetic test vectors and in-process `MockNet` fixtures. Offline tests **do not prove live Zcash Mainnet, `zebrad`/`zainod` indexer behavior, or production network performance**.

Remaining checks required in an operator-managed Mainnet staging environment before production use:
- Syncing against a live Mainnet `zainod` (`zebrad >= 7.0.0`) TLS endpoint with `GetLightdInfo.chainName == "main"`.
- Confirming sustained memory/latency of `zingolib` full-file `.dat` persistence (`save_task` / `flush`) under live Mainnet wallet volume.
- Observing real Mainnet 6-confirmation settlement, reorgs, and NU7 Ironwood transactions.

## Verification Commands

Run from `services/zcash-sidecar/`:

```bash
cargo fmt --check
cargo check --offline --tests
cargo test --offline
```
