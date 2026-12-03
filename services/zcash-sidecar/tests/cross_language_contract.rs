#![forbid(unsafe_code)]

//! Test-only cross-language contract harness between the real Rust Axum HTTP router (`src/http.rs`)
//! and Node.js `SidecarScannerClient` / `cloakPayGate` / `TursoSessionStore`.
//!
//! This integration test is compiled only under `cargo test` and injects a synthetic, test-only
//! [`SidecarHttpBackend`] implementation so Mainnet-shaped JSON contracts can be exercised offline
//! without modifying production Mainnet validation or adding a production test-mode bypass.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use chrono::Utc;
use http_body_util::BodyExt;
use serde::Deserialize;
use tokio::net::TcpListener;
use tokio::sync::{RwLock, oneshot};
use tower::ServiceExt;
use zingolib::config::ChainType;

use cloakpay_zcash_sidecar::http::{BoxFuture, SidecarHttpBackend, build_router_with_backend};
use cloakpay_zcash_sidecar::{
    BearerTokenSecret, DEFAULT_MAINNET_MIN_CONFIRMATIONS, DEFAULT_MAX_REQUEST_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES, HealthResponse, ServiceApiError, SidecarServiceConfig,
    UfvkMaterial, VerifyTransferRequest, VerifyTransferResponse,
};

#[derive(Debug, Clone)]
struct FakeHealthState {
    ok: bool,
    ready: bool,
    network: String,
    merchant_address: String,
    watch_only: bool,
    current_height: u32,
    last_synced_at: String,
    sync_error: Option<String>,
}

#[derive(Debug, Clone)]
struct FakeTransferState {
    mode: String,
    network: String,
    merchant_address: String,
    txid: Option<String>,
    block_height: u32,
    block_hash: String,
    current_height: u32,
    confirmations: u32,
    error_message: Option<String>,
}

#[derive(Debug, Clone)]
struct FakeScannerState {
    health: FakeHealthState,
    transfer: FakeTransferState,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtrlPatch {
    health: Option<CtrlHealthPatch>,
    transfer: Option<CtrlTransferPatch>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtrlHealthPatch {
    ok: Option<bool>,
    ready: Option<bool>,
    network: Option<String>,
    merchant_address: Option<String>,
    last_synced_at: Option<String>,
    sync_error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtrlTransferPatch {
    mode: Option<String>,
    network: Option<String>,
    merchant_address: Option<String>,
    txid: Option<String>,
    block_height: Option<u32>,
    block_hash: Option<String>,
    current_height: Option<u32>,
    confirmations: Option<u32>,
    error_message: Option<String>,
}

struct FakeContractSidecarBackend {
    config: SidecarServiceConfig,
    state: Arc<RwLock<FakeScannerState>>,
}

impl SidecarHttpBackend for FakeContractSidecarBackend {
    fn config(&self) -> &SidecarServiceConfig {
        &self.config
    }

    fn health_snapshot(&self) -> BoxFuture<'_, HealthResponse> {
        Box::pin(async move {
            let st = self.state.read().await.health.clone();
            let last_synced_at = if st.last_synced_at == "NOW" {
                Some(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            } else {
                Some(st.last_synced_at)
            };
            HealthResponse {
                ok: st.ok,
                ready: st.ready,
                network: st.network,
                merchant_address: st.merchant_address,
                watch_only: st.watch_only,
                current_height: st.current_height,
                last_synced_at,
                sync_error: st.sync_error,
            }
        })
    }

    fn verify_transfer(
        &self,
        req: VerifyTransferRequest,
    ) -> BoxFuture<'_, Result<VerifyTransferResponse, ServiceApiError>> {
        Box::pin(async move {
            if req.expected_memo.is_empty() {
                return Err(ServiceApiError::bad_request(
                    "invalid_memo",
                    "expectedMemo must be a non-empty string.",
                ));
            }
            if req.expected_zatoshis == 0 {
                return Err(ServiceApiError::bad_request(
                    "invalid_amount",
                    "expectedZatoshis must be a positive integer.",
                ));
            }

            let st = self.state.read().await.clone();
            if st.transfer.mode == "scanner_error" {
                return Err(ServiceApiError::unavailable(
                    "scanner_not_ready",
                    st.transfer.error_message.unwrap_or_else(|| {
                        "scanner initial sync or freshness check not ready".to_string()
                    }),
                ));
            }

            if !st.health.ready {
                return Err(ServiceApiError::unavailable(
                    "scanner_not_ready",
                    st.health.sync_error.unwrap_or_else(|| {
                        "scanner initial sync or freshness check not ready".to_string()
                    }),
                ));
            }

            let t = st.transfer;
            if t.mode == "not_found" {
                return Ok(VerifyTransferResponse {
                    network: t.network,
                    merchant_address: t.merchant_address,
                    watch_only: true,
                    sync_error: None,
                    status: "not_found".to_string(),
                    txid: None,
                    memo: None,
                    amount_zatoshis: None,
                    pools: None,
                    block_height: None,
                    block_hash: None,
                    current_height: Some(t.current_height),
                    confirmations: None,
                });
            }

            let is_mempool = t.mode == "mempool";
            Ok(VerifyTransferResponse {
                network: t.network,
                merchant_address: t.merchant_address,
                watch_only: true,
                sync_error: None,
                status: t.mode,
                txid: t.txid,
                memo: Some(req.expected_memo),
                amount_zatoshis: Some(req.expected_zatoshis),
                pools: Some(vec!["Orchard".to_string()]),
                block_height: if is_mempool {
                    None
                } else {
                    Some(t.block_height)
                },
                block_hash: if is_mempool { None } else { Some(t.block_hash) },
                current_height: Some(t.current_height),
                confirmations: Some(t.confirmations),
            })
        })
    }
}

async fn handle_ctrl_update(
    State(state): State<Arc<RwLock<FakeScannerState>>>,
    body: Bytes,
) -> StatusCode {
    let Ok(patch) = serde_json::from_slice::<CtrlPatch>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    let mut guard = state.write().await;
    if let Some(h) = patch.health {
        if let Some(ok) = h.ok {
            guard.health.ok = ok;
        }
        if let Some(ready) = h.ready {
            guard.health.ready = ready;
        }
        if let Some(network) = h.network {
            guard.health.network = network;
        }
        if let Some(merchant_address) = h.merchant_address {
            guard.health.merchant_address = merchant_address;
        }
        if let Some(last_synced_at) = h.last_synced_at {
            guard.health.last_synced_at = last_synced_at;
        }
        guard.health.sync_error = h.sync_error;
    }
    if let Some(t) = patch.transfer {
        if let Some(mode) = t.mode {
            guard.transfer.mode = mode;
        }
        if let Some(network) = t.network {
            guard.transfer.network = network;
        }
        if let Some(merchant_address) = t.merchant_address {
            guard.transfer.merchant_address = merchant_address;
        }
        if let Some(txid) = t.txid {
            guard.transfer.txid = Some(txid);
        }
        if let Some(block_height) = t.block_height {
            guard.transfer.block_height = block_height;
        }
        if let Some(block_hash) = t.block_hash {
            guard.transfer.block_hash = block_hash;
        }
        if let Some(current_height) = t.current_height {
            guard.transfer.current_height = current_height;
        }
        if let Some(confirmations) = t.confirmations {
            guard.transfer.confirmations = confirmations;
        }
        guard.transfer.error_message = t.error_message;
    }
    StatusCode::OK
}

fn synthetic_config(max_response_bytes: usize) -> SidecarServiceConfig {
    let synthetic_addr = format!("u1{}", "q".repeat(70));
    SidecarServiceConfig {
        chain_type: ChainType::Mainnet,
        enforce_mainnet: true,
        allow_insecure_remote_http: false,
        bind_addr: "127.0.0.1:0".to_string(),
        wallet_dir: PathBuf::from("/tmp/unused-contract-wallet"),
        indexer_uri: "https://mainnet.example:443".parse().unwrap(),
        birthday: 2_800_000,
        merchant_address: synthetic_addr,
        ufvk: UfvkMaterial::from_raw(format!("uview1{}", "a".repeat(70))).unwrap(),
        bearer_token: BearerTokenSecret::from_raw("synthetic-test-sidecar-bearer-token").unwrap(),
        default_min_confirmations: DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        request_timeout: Duration::from_secs(5),
        max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
        max_response_bytes,
        max_sync_age: Duration::from_secs(30),
        health_poll_interval: Duration::from_secs(2),
        info_refresh_interval: Duration::from_secs(10),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_http_router_and_node_cloakpay_gate_cross_language_contract() {
    let synthetic_addr = format!("u1{}", "q".repeat(70));
    let state = Arc::new(RwLock::new(FakeScannerState {
        health: FakeHealthState {
            ok: true,
            ready: true,
            network: "mainnet".to_string(),
            merchant_address: synthetic_addr.clone(),
            watch_only: true,
            current_height: 2_800_010,
            last_synced_at: "NOW".to_string(),
            sync_error: None,
        },
        transfer: FakeTransferState {
            mode: "not_found".to_string(),
            network: "mainnet".to_string(),
            merchant_address: synthetic_addr.clone(),
            txid: None,
            block_height: 2_800_005,
            block_hash: "2".repeat(64),
            current_height: 2_800_010,
            confirmations: 0,
            error_message: None,
        },
    }));

    // 1. Verify Rust-side response byte cap (`max_response_bytes = 64`) fails closed with 500.
    let tiny_backend: Arc<dyn SidecarHttpBackend> = Arc::new(FakeContractSidecarBackend {
        config: synthetic_config(64),
        state: state.clone(),
    });
    let tiny_router = build_router_with_backend(tiny_backend);
    let tiny_resp = tiny_router
        .oneshot(
            axum::http::Request::builder()
                .uri("/v1/health")
                .header(
                    axum::http::header::AUTHORIZATION,
                    "Bearer synthetic-test-sidecar-bearer-token",
                )
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(tiny_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let tiny_body = tiny_resp.into_body().collect().await.unwrap().to_bytes();
    assert!(String::from_utf8_lossy(&tiny_body).contains("response_too_large"));

    // 2. Bind real Rust HTTP router on ephemeral loopback port.
    let backend: Arc<dyn SidecarHttpBackend> = Arc::new(FakeContractSidecarBackend {
        config: synthetic_config(DEFAULT_MAX_RESPONSE_BYTES),
        state: state.clone(),
    });
    let sidecar_router = build_router_with_backend(backend);
    let sidecar_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sidecar_addr = sidecar_listener.local_addr().unwrap();
    let (tx_sidecar_stop, rx_sidecar_stop) = oneshot::channel::<()>();
    let sidecar_task = tokio::spawn(async move {
        axum::serve(sidecar_listener, sidecar_router)
            .with_graceful_shutdown(async {
                let _ = rx_sidecar_stop.await;
            })
            .await
            .unwrap();
    });

    // 3. Bind separate test-only control socket (never part of the sidecar router).
    let ctrl_router = Router::new()
        .route("/_test_ctrl", post(handle_ctrl_update))
        .with_state(state);
    let ctrl_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ctrl_addr = ctrl_listener.local_addr().unwrap();
    let (tx_ctrl_stop, rx_ctrl_stop) = oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(async move {
        axum::serve(ctrl_listener, ctrl_router)
            .with_graceful_shutdown(async {
                let _ = rx_ctrl_stop.await;
            })
            .await
            .unwrap();
    });

    // 4. Invoke the Node E2E integration test directly against the live Rust HTTP router.
    let node_test_script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/cloakpay-express/test/sidecar-gate-e2e.test.mjs")
        .canonicalize()
        .expect("Node sidecar-gate-e2e.test.mjs exists");

    let status = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::process::Command::new("node")
            .arg(&node_test_script)
            .kill_on_drop(true)
            .env(
                "CLOAKPAY_TEST_SIDECAR_URL",
                format!("http://{sidecar_addr}"),
            )
            .env(
                "CLOAKPAY_TEST_SIDECAR_CTRL_URL",
                format!("http://{ctrl_addr}/_test_ctrl"),
            )
            .env(
                "CLOAKPAY_TEST_SIDECAR_TOKEN",
                "synthetic-test-sidecar-bearer-token",
            )
            .status(),
    )
    .await
    .expect("node sidecar-gate-e2e.test.mjs timed out after 15s")
    .expect("spawn node sidecar-gate-e2e.test.mjs");

    let _ = tx_sidecar_stop.send(());
    let _ = tx_ctrl_stop.send(());
    let _ = sidecar_task.await;
    let _ = ctrl_task.await;

    assert!(
        status.success(),
        "Node E2E contract test against Rust HTTP router failed (status={status:?})"
    );
}
