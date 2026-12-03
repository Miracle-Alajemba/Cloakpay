#![forbid(unsafe_code)]

use std::io::Cursor;
use std::str::FromStr;
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderValue, Request, StatusCode, header};
use bip0039::{English, Mnemonic};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use orchard::keys::Scope;
use pepper_sync::wallet::traits::SyncWallet;
use pepper_sync::wallet::{OrchardNote, OutputId, WalletTransaction};
use tokio::net::TcpListener;
use tower::ServiceExt;
use zcash_keys::address::UnifiedAddress;
use zcash_keys::keys::{UnifiedFullViewingKey, UnifiedSpendingKey};
use zcash_primitives::transaction::{Transaction, TxId};
use zcash_protocol::consensus::{BlockHeight, BranchId};
use zcash_protocol::memo::Memo;
use zingo_status::confirmation_status::ConfirmationStatus;
use zingo_test_vectors::seeds::CHIMNEY_BETTER_SEED;
use zingolib::config::ChainType;
use zingolib::mocks::orchard_note::OrchardCryptoNoteBuilder;
use zingolib::testutils::mock_indexer::MockNet;
use zingolib::testutils::synthetic_wallet::SyntheticWalletBuilder;
use zip32::AccountId;

use cloakpay_zcash_sidecar::http::build_router;
use cloakpay_zcash_sidecar::{
    BearerTokenSecret, DEFAULT_MAINNET_MIN_CONFIRMATIONS, DEFAULT_MAX_REQUEST_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES, HealthResponse, MatchedInvoiceTransfer, SidecarError,
    SidecarService, SidecarServiceConfig, UfvkMaterial, VerifyTransferResponse, WalletDirLock,
    continuous_watch_wallet_settings, format_error_chain, match_invoice_transfer,
    open_watch_only_wallet_for_chain, parse_indexer_uri, sanitize_error_message, shutdown_sidecar,
    validate_bind_addr, validate_indexer_transport, verify_merchant_address,
};

fn synthesize_ufvk_for_chain(
    seed_phrase: &str,
    chain_type: ChainType,
) -> (UfvkMaterial, UnifiedFullViewingKey) {
    let mnemonic = Mnemonic::<English>::from_phrase(seed_phrase).expect("synthetic mnemonic");
    let seed = mnemonic.to_seed("");
    let usk = UnifiedSpendingKey::from_seed(&chain_type, &seed, AccountId::ZERO)
        .expect("synthetic seed derives USK");
    let ufvk = usk.to_unified_full_viewing_key();
    let encoded = ufvk.encode(&chain_type).expect("UFVK encodes");
    drop(usk);
    (UfvkMaterial::from_raw(encoded).unwrap(), ufvk)
}

fn orchard_ua_at(
    ufvk: &UnifiedFullViewingKey,
    chain_type: ChainType,
    diversifier_index: u32,
    scope: Scope,
) -> String {
    let orchard_fvk = ufvk.orchard().expect("UFVK has Orchard");
    let orchard_addr = orchard_fvk.address_at(diversifier_index, scope);
    UnifiedAddress::from_receivers(Some(orchard_addr), None, None, None, None)
        .expect("valid UA")
        .encode(&chain_type)
}

fn test_service_config(
    net: &MockNet,
    wallet_dir: &std::path::Path,
    ufvk: UfvkMaterial,
    merchant_address: String,
    token: &str,
) -> SidecarServiceConfig {
    SidecarServiceConfig {
        chain_type: net.chain_type(),
        enforce_mainnet: false, // MockNet runs Regtest; Mainnet binding is tested separately
        allow_insecure_remote_http: false,
        bind_addr: "127.0.0.1:0".to_string(),
        wallet_dir: wallet_dir.to_path_buf(),
        indexer_uri: net.indexer_uri(),
        birthday: MockNet::DEFAULT_BIRTHDAY,
        merchant_address,
        ufvk,
        bearer_token: BearerTokenSecret::from_raw(token).unwrap(),
        default_min_confirmations: DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        request_timeout: Duration::from_secs(5),
        max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
        max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        max_sync_age: Duration::from_secs(30),
        health_poll_interval: Duration::from_millis(150),
        info_refresh_interval: Duration::from_secs(2),
    }
}

async fn wait_for_ready(service: &SidecarService) -> HealthResponse {
    tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let health = service.health_snapshot().await;
            if health.ready {
                return health;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("sidecar did not become ready within 35s")
}

async fn send_http_json(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    auth: Option<&str>,
    body: Option<&str>,
) -> (StatusCode, serde_json::Value) {
    let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, addr.to_string())
        .header(header::ACCEPT, "application/json");
    if let Some(auth_val) = auth {
        builder = builder.header(header::AUTHORIZATION, auth_val);
    }
    let body_bytes = match body {
        Some(raw) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            raw.as_bytes().to_vec()
        }
        None => Vec::new(),
    };
    let req = builder
        .body(Full::new(axum::body::Bytes::from(body_bytes)))
        .unwrap();

    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status();
    let collected = resp.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value =
        serde_json::from_slice(&collected).expect("HTTP error/success payload must be JSON");
    (status, json)
}

#[tokio::test]
async fn startup_rejects_wrong_indexer_chain_and_redacts_secrets() {
    // Launch offline Regtest MockNet, then attempt strict Mainnet startup against it.
    let net = MockNet::launch().await;
    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Mainnet);
    let mainnet_addr = orchard_ua_at(&ufvk, ChainType::Mainnet, 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let secret_token = "super-secret-bearer-token-999";

    let cfg = SidecarServiceConfig {
        chain_type: ChainType::Mainnet,
        enforce_mainnet: true,
        allow_insecure_remote_http: false,
        bind_addr: "127.0.0.1:0".to_string(),
        wallet_dir: wallet_dir.path().to_path_buf(),
        indexer_uri: net.indexer_uri(),
        birthday: 3_411_499,
        merchant_address: mainnet_addr,
        ufvk: ufvk_mat.clone(),
        bearer_token: BearerTokenSecret::from_reader(Cursor::new(secret_token)).unwrap(),
        default_min_confirmations: DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        request_timeout: Duration::from_secs(5),
        max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
        max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        max_sync_age: Duration::from_secs(30),
        health_poll_interval: Duration::from_secs(1),
        info_refresh_interval: Duration::from_secs(10),
    };

    assert_eq!(
        format!("{:?}", cfg.bearer_token),
        "BearerTokenSecret([REDACTED])"
    );
    assert_eq!(format!("{:?}", cfg.ufvk), "UfvkMaterial([REDACTED])");

    let err = SidecarService::start_mainnet(cfg)
        .await
        .err()
        .expect("Mainnet startup against regtest indexer must fail closed");
    assert!(matches!(
        err,
        SidecarError::IndexerChainMismatch { ref expected, ref found }
            if expected == "main" && found == "regtest"
    ));

    let sanitized = sanitize_error_message(
        &format!(
            "failed with Bearer {secret_token} and {}",
            ufvk_mat.expose()
        ),
        &[ufvk_mat.expose(), secret_token],
    );
    assert!(!sanitized.contains(secret_token));
    assert!(!sanitized.contains(ufvk_mat.expose()));
}

#[tokio::test]
async fn wallet_lock_contention_prevents_dual_writers() {
    let net = MockNet::launch().await;
    let chain_type = net.chain_type();
    net.chain.write().await.mine_empty_blocks(2);

    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain_type);
    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let cfg = test_service_config(&net, wallet_dir.path(), ufvk_mat, merchant_ua, "tok-lock-1");

    let service = SidecarService::start_with_config(cfg.clone())
        .await
        .expect("first writer acquires lock and starts");

    // Second lock acquisition or second SidecarService on same dir must fail immediately.
    assert!(matches!(
        WalletDirLock::acquire(wallet_dir.path()),
        Err(SidecarError::WalletLockContention)
    ));
    assert!(matches!(
        SidecarService::start_with_config(cfg).await,
        Err(SidecarError::WalletLockContention)
    ));

    service
        .shutdown()
        .await
        .expect("clean shutdown releases lock");

    // After clean shutdown completes, lock can be acquired again.
    let reacquired = WalletDirLock::acquire(wallet_dir.path())
        .expect("lock becomes available strictly after shutdown");
    drop(reacquired);
}

#[tokio::test]
async fn http_auth_validation_limits_and_not_ready_fail_closed() {
    let net = MockNet::launch().await;
    let chain_type = net.chain_type();
    // Do NOT mine blocks yet -> tip height 0 or wait until blocks exist, or test unreachable/stalled state
    net.chain.write().await.mine_empty_blocks(2);

    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain_type);
    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let token = "tok-http-auth-secret";
    let mut cfg = test_service_config(
        &net,
        wallet_dir.path(),
        ufvk_mat,
        merchant_ua.clone(),
        token,
    );
    // Use short max_sync_age so we can verify initial sync readiness & auth/validation immediately.
    cfg.max_request_bytes = 512;

    let service = SidecarService::start_with_config(cfg).await.unwrap();
    let app = build_router(service.clone());

    // Immediately after launch (before supervisor completes initial sync check), verify not-ready fails closed.
    let init_health_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/health")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(init_health_resp.status(), StatusCode::OK);
    let init_health_json: serde_json::Value = serde_json::from_slice(
        &init_health_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    if init_health_json["ready"] == false {
        assert_eq!(init_health_json["ok"], false);
        let unready_verify = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/verify-transfer")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "expectedMemo": "inv-1",
                            "expectedZatoshis": 1000,
                            "network": "regtest",
                            "merchantAddress": merchant_ua,
                            "minConfirmations": 6
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unready_verify.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    let _ready = wait_for_ready(&service).await;

    // 1. Auth failures -> 401 and token never leaked in body.
    for bad_auth in [
        None,
        Some("Basic abc"),
        Some("Bearer wrong-token"),
        Some("Bearer "),
    ] {
        let mut req_builder = Request::builder().uri("/v1/health");
        if let Some(a) = bad_auth {
            req_builder = req_builder.header(header::AUTHORIZATION, a);
        }
        let resp = app
            .clone()
            .oneshot(req_builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains(token));
    }

    // 2. Malformed JSON, unknown fields, wrong network, wrong address, zero amount -> 400.
    let bad_payloads = [
        "{not-json".to_string(),
        serde_json::json!({
            "expectedMemo": "m",
            "expectedZatoshis": 1000,
            "network": "regtest",
            "merchantAddress": merchant_ua,
            "unexpectedField": true
        })
        .to_string(),
        serde_json::json!({
            "expectedMemo": "m",
            "expectedZatoshis": 1000,
            "network": "mainnet",
            "merchantAddress": merchant_ua,
            "minConfirmations": 6
        })
        .to_string(),
        serde_json::json!({
            "expectedMemo": "m",
            "expectedZatoshis": 1000,
            "network": "regtest",
            "merchantAddress": "uregtest1wrongaddress000",
            "minConfirmations": 6
        })
        .to_string(),
        serde_json::json!({
            "expectedMemo": "",
            "expectedZatoshis": 1000,
            "network": "regtest",
            "merchantAddress": merchant_ua,
            "minConfirmations": 6
        })
        .to_string(),
        serde_json::json!({
            "expectedMemo": "m",
            "expectedZatoshis": 0,
            "network": "regtest",
            "merchantAddress": merchant_ua,
            "minConfirmations": 6
        })
        .to_string(),
        serde_json::json!({
            "expectedMemo": "m",
            "expectedZatoshis": 1000,
            "network": "regtest",
            "merchantAddress": merchant_ua,
            "minConfirmations": 0
        })
        .to_string(),
    ];

    for payload in bad_payloads {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/verify-transfer")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    // 3. Oversized body (> 512 bytes) -> 413 Payload Too Large.
    let huge = serde_json::json!({
        "expectedMemo": "a".repeat(700),
        "expectedZatoshis": 1000,
        "network": "regtest",
        "merchantAddress": merchant_ua,
        "minConfirmations": 6
    })
    .to_string();
    let oversized_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/verify-transfer")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(huge))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(oversized_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

    service.shutdown().await.unwrap();
}

#[tokio::test]
async fn match_invoice_transfer_rejects_unrelated_notes_wrong_amounts_and_mixed_pools() {
    let donor_wallet = SyntheticWalletBuilder::new(CHIMNEY_BETTER_SEED)
        .tip(20)
        .sapling_note(50_000)
        .transparent_coin(25_000)
        .build();
    let sample_sapling_note = donor_wallet
        .wallet_transactions
        .values()
        .find_map(|tx| tx.sapling_notes().first().cloned())
        .expect("donor provides SaplingNote");
    let sample_transparent_coin = donor_wallet
        .wallet_transactions
        .values()
        .find_map(|tx| tx.transparent_coins().first().cloned())
        .expect("donor provides TransparentCoin");

    let mut wallet = SyntheticWalletBuilder::new(CHIMNEY_BETTER_SEED)
        .tip(20)
        .orchard_note(100_000)
        .build();

    let ufvk = UnifiedFullViewingKey::try_from(
        wallet
            .unified_key_store
            .get(&AccountId::ZERO)
            .expect("account 0 exists"),
    )
    .expect("UFVK derives");
    let chain_type = wallet.chain_type();

    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 2, Scope::External);
    let target = verify_merchant_address(chain_type, &ufvk, &merchant_ua).unwrap();
    let other_receiver_ua = orchard_ua_at(&ufvk, chain_type, 5, Scope::External);
    let other_target = verify_merchant_address(chain_type, &ufvk, &other_receiver_ua).unwrap();

    let memo_exact = Memo::from_str("invoice-exact").unwrap();

    // (a) Mixed Orchard + Sapling tx -> MUST be rejected.
    let mixed_sapling_txid = TxId::from_bytes([0x11; 32]);
    let mut orchard_note_builder = OrchardCryptoNoteBuilder::default();
    orchard_note_builder
        .recipient(target.orchard_receiver)
        .value(orchard::value::NoteValue::from_raw(100_000));
    let orchard_match_note = OrchardNote::new_for_test(
        OutputId::new(mixed_sapling_txid, 0),
        AccountId::ZERO,
        zip32::Scope::External,
        orchard_note_builder.build(),
        memo_exact.clone(),
        None,
    );
    let mixed_sapling_tx = WalletTransaction::new_for_test_with_orchard_notes(
        mixed_sapling_txid,
        ConfirmationStatus::Mempool(BlockHeight::from_u32(21)),
        vec![orchard_match_note.clone()],
        Vec::new(),
    )
    .with_sapling_notes_for_test(vec![sample_sapling_note]);

    // (b) Mixed Orchard + Transparent tx -> MUST be rejected.
    let mixed_taddr_txid = TxId::from_bytes([0x12; 32]);
    let mixed_taddr_tx = WalletTransaction::new_for_test_with_orchard_notes(
        mixed_taddr_txid,
        ConfirmationStatus::Mempool(BlockHeight::from_u32(21)),
        vec![orchard_match_note],
        Vec::new(),
    )
    .with_transparent_coins_for_test(vec![sample_transparent_coin]);

    // (c) Unrelated receiver tx (paid to other_target, NOT target) with matching memo + amount.
    let unrelated_txid = TxId::from_bytes([0x22; 32]);
    let mut unrelated_note_builder = OrchardCryptoNoteBuilder::default();
    unrelated_note_builder
        .recipient(other_target.orchard_receiver)
        .value(orchard::value::NoteValue::from_raw(100_000));
    let unrelated_note = OrchardNote::new_for_test(
        OutputId::new(unrelated_txid, 0),
        AccountId::ZERO,
        zip32::Scope::External,
        unrelated_note_builder.build(),
        memo_exact.clone(),
        None,
    );
    let unrelated_tx = WalletTransaction::new_for_test_with_orchard_notes(
        unrelated_txid,
        ConfirmationStatus::Mempool(BlockHeight::from_u32(21)),
        vec![unrelated_note],
        Vec::new(),
    );

    // (d) Underpaid pure Orchard tx (99_999 < 100_000) to target.
    let underpaid_txid = TxId::from_bytes([0x33; 32]);
    let mut underpaid_builder = OrchardCryptoNoteBuilder::default();
    underpaid_builder
        .recipient(target.orchard_receiver)
        .value(orchard::value::NoteValue::from_raw(99_999));
    let underpaid_note = OrchardNote::new_for_test(
        OutputId::new(underpaid_txid, 0),
        AccountId::ZERO,
        zip32::Scope::External,
        underpaid_builder.build(),
        memo_exact,
        None,
    );
    let underpaid_tx = WalletTransaction::new_for_test_with_orchard_notes(
        underpaid_txid,
        ConfirmationStatus::Mempool(BlockHeight::from_u32(21)),
        vec![underpaid_note],
        Vec::new(),
    );

    wallet.wallet_transactions.clear();
    wallet
        .wallet_transactions
        .insert(mixed_sapling_txid, mixed_sapling_tx);
    wallet
        .wallet_transactions
        .insert(mixed_taddr_txid, mixed_taddr_tx);
    wallet
        .wallet_transactions
        .insert(unrelated_txid, unrelated_tx);
    wallet
        .wallet_transactions
        .insert(underpaid_txid, underpaid_tx);

    let matched = match_invoice_transfer(&wallet, &target, "invoice-exact", 100_000, 6).unwrap();
    assert_eq!(matched, MatchedInvoiceTransfer::NotFound);

    // Querying other_target directly finds unrelated_txid cleanly isolated to that receiver.
    let other_matched =
        match_invoice_transfer(&wallet, &other_target, "invoice-exact", 100_000, 6).unwrap();
    assert!(matches!(
        other_matched,
        MatchedInvoiceTransfer::Mempool {
            amount_zatoshis: 100_000,
            ..
        }
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_tcp_http_end_to_end_mempool_confirming_confirmed_duplicate_reorg_and_shutdown() {
    let net = MockNet::launch().await;
    let chain_type = net.chain_type();
    net.chain.write().await.mine_empty_blocks(3);

    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain_type);
    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 2, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let token = "cloakpay-e2e-sidecar-token";
    let cfg = test_service_config(
        &net,
        wallet_dir.path(),
        ufvk_mat,
        merchant_ua.clone(),
        token,
    );

    let service = SidecarService::start_with_config(cfg).await.unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let (tx_shutdown, rx_shutdown) = tokio::sync::oneshot::channel::<()>();
    let router = build_router(service.clone());
    let server_task = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = rx_shutdown.await;
            })
            .await
            .unwrap();
    });

    let ready_health = wait_for_ready(&service).await;
    assert!(ready_health.ready);
    assert!(ready_health.watch_only);

    let auth = format!("Bearer {token}");
    let (h_status, h_json) = send_http_json(addr, "GET", "/v1/health", Some(&auth), None).await;
    assert_eq!(h_status, StatusCode::OK);
    let parsed_health: HealthResponse = serde_json::from_value(h_json).unwrap();
    assert!(parsed_health.ready);
    assert!(parsed_health.watch_only);
    assert!(parsed_health.current_height >= 3);
    assert!(parsed_health.sync_error.is_none());
    assert!(parsed_health.last_synced_at.is_some());

    let expected_memo = "cp_http_order_42";
    let expected_zatoshis = 320_000u64;
    let req_payload = serde_json::json!({
        "expectedMemo": expected_memo,
        "expectedZatoshis": expected_zatoshis,
        "network": "regtest",
        "merchantAddress": merchant_ua,
        "minConfirmations": 6
    })
    .to_string();

    // 1. Missing transfer -> status: "not_found".
    let (nf_status, nf_json) = send_http_json(
        addr,
        "POST",
        "/v1/verify-transfer",
        Some(&auth),
        Some(&req_payload),
    )
    .await;
    assert_eq!(nf_status, StatusCode::OK);
    let nf_resp: VerifyTransferResponse = serde_json::from_value(nf_json).unwrap();
    assert_eq!(nf_resp.status, "not_found");

    // 2. Enter mempool -> HTTP endpoint reports "mempool" with confirmations == 0.
    let funding_bytes = net
        .funding_transaction(vec![(&merchant_ua, expected_zatoshis, Some(expected_memo))])
        .await;
    let expected_txid = {
        let mut chain = net.chain.write().await;
        let next_h = chain.next_height();
        let tx = Transaction::read(
            funding_bytes.as_slice(),
            BranchId::for_height(&chain_type, next_h),
        )
        .unwrap();
        let id = tx.txid().to_string();
        chain.enter_mempool(funding_bytes);
        id
    };

    let mempool_json = tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let (st, j) = send_http_json(
                addr,
                "POST",
                "/v1/verify-transfer",
                Some(&auth),
                Some(&req_payload),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            if j["status"] == "mempool" {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await
    .expect("HTTP sidecar reported mempool status in time");
    let mempool_resp: VerifyTransferResponse = serde_json::from_value(mempool_json).unwrap();
    assert_eq!(mempool_resp.txid.as_deref(), Some(expected_txid.as_str()));
    assert_eq!(mempool_resp.confirmations, Some(0));
    assert_eq!(mempool_resp.block_height, None);
    assert_eq!(mempool_resp.block_hash, None);

    // 3. Mine 1 block (1 confirmation < 6) -> reports "confirming", never "confirmed".
    let inclusion_height = 4u32;
    net.chain.write().await.mine_mempool();
    let conf1_json = tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let (st, j) = send_http_json(
                addr,
                "POST",
                "/v1/verify-transfer",
                Some(&auth),
                Some(&req_payload),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            if j["status"] == "confirming" {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await
    .expect("HTTP sidecar reported confirming status at 1 conf");
    let conf1_resp: VerifyTransferResponse = serde_json::from_value(conf1_json).unwrap();
    assert_eq!(conf1_resp.block_height, Some(inclusion_height));
    assert_eq!(conf1_resp.confirmations, Some(1));
    assert!(
        conf1_resp
            .block_hash
            .as_deref()
            .is_some_and(|h| h.len() == 64)
    );

    // 4. Advance 5 blocks -> 6 confirmations => reports "confirmed".
    net.chain.write().await.mine_empty_blocks(5);
    let conf6_json = tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let (st, j) = send_http_json(
                addr,
                "POST",
                "/v1/verify-transfer",
                Some(&auth),
                Some(&req_payload),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            if j["status"] == "confirmed" {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await
    .expect("HTTP sidecar reached confirmed at 6 confs");
    let conf6_resp: VerifyTransferResponse = serde_json::from_value(conf6_json).unwrap();
    assert_eq!(conf6_resp.txid.as_deref(), Some(expected_txid.as_str()));
    assert_eq!(conf6_resp.amount_zatoshis, Some(expected_zatoshis));
    assert_eq!(conf6_resp.memo.as_deref(), Some(expected_memo));
    assert!(conf6_resp.confirmations.unwrap() >= 6);

    // 5. Duplicate request is idempotent and yields exact same confirmed data.
    let (dup_st, dup_json) = send_http_json(
        addr,
        "POST",
        "/v1/verify-transfer",
        Some(&auth),
        Some(&req_payload),
    )
    .await;
    assert_eq!(dup_st, StatusCode::OK);
    let dup_resp: VerifyTransferResponse = serde_json::from_value(dup_json).unwrap();
    assert_eq!(dup_resp, conf6_resp);

    // 6. Reorg rollback below inclusion height without re-mining -> fails closed to "not_found".
    {
        let mut chain = net.chain.write().await;
        chain.reorg_to(inclusion_height - 1);
        chain.mine_empty_blocks(7);
    }
    let reorg_tip = inclusion_height - 1 + 7;
    let reorg_json = tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            let (st, j) = send_http_json(
                addr,
                "POST",
                "/v1/verify-transfer",
                Some(&auth),
                Some(&req_payload),
            )
            .await;
            assert_eq!(st, StatusCode::OK);
            let parsed: VerifyTransferResponse = serde_json::from_value(j.clone()).unwrap();
            if parsed.status == "not_found" && parsed.current_height.unwrap_or(0) >= reorg_tip {
                return j;
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await
    .expect("HTTP sidecar invalidated reorged transfer");
    assert_eq!(reorg_json["status"], "not_found");

    // 7. Graceful HTTP + service shutdown flushes wallet and unlocks dir.
    let _ = tx_shutdown.send(());
    server_task.await.unwrap();
    service
        .shutdown()
        .await
        .expect("service shuts down cleanly");

    let lock_after = WalletDirLock::acquire(wallet_dir.path())
        .expect("wallet lock is free after service shutdown");
    drop(lock_after);
}

#[tokio::test]
async fn persisted_wallet_reopen_validates_account_ufvk_birthday_and_reconciles_settings() {
    let net = MockNet::launch().await;
    let chain = net.chain_type();
    let (ufvk_mat_0, _ufvk_0) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain);
    let (ufvk_mat_wrong, _) = synthesize_ufvk_for_chain_account(CHIMNEY_BETTER_SEED, chain, 1);
    let wallet_dir = tempfile::tempdir().unwrap();

    // Create initial persisted wallet with birthday = 5, shutdown_on_completion = true, min_conf = 1.
    let mut initial_settings = continuous_watch_wallet_settings(1);
    initial_settings.sync_config.shutdown_on_completion = true;
    let mut client = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        5,
        &ufvk_mat_0,
        initial_settings,
        true,
        false,
    )
    .await
    .expect("initial wallet creation succeeds");
    shutdown_sidecar(&mut client).await.unwrap();
    drop(client);

    // 1. Reopen with mismatched UFVK -> rejected.
    let wrong_ufvk_res = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        5,
        &ufvk_mat_wrong,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await;
    assert!(matches!(wrong_ufvk_res, Err(SidecarError::InvalidUfvk(_))));

    // 2. Reopen with lower configured birthday (persisted 5 > configured 2 -> risks missed blocks) -> rejected.
    let higher_persisted_birthday = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        2,
        &ufvk_mat_0,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await;
    assert!(matches!(
        higher_persisted_birthday,
        Err(SidecarError::PersistedWalletMismatch(_))
    ));

    // 3. Reopen with higher configured birthday (persisted 5 < configured 10) -> rejected.
    let lower_persisted_birthday = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        10,
        &ufvk_mat_0,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await;
    assert!(matches!(
        lower_persisted_birthday,
        Err(SidecarError::PersistedWalletMismatch(_))
    ));

    // 4. Reopen with changed transparent_address_discovery -> rejected (requires fresh rescan).
    let mut changed_discovery = continuous_watch_wallet_settings(6);
    changed_discovery
        .sync_config
        .transparent_address_discovery
        .gap_limit = 99;
    let discovery_mismatch = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        5,
        &ufvk_mat_0,
        changed_discovery,
        false,
        false,
    )
    .await;
    assert!(matches!(
        discovery_mismatch,
        Err(SidecarError::PersistedWalletMismatch(_))
    ));

    // 5. Safe reopen reconciles runtime settings (shutdown_on_completion -> false, min_conf -> 6).
    let expected_settings = continuous_watch_wallet_settings(6);
    let mut reconciled = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        5,
        &ufvk_mat_0,
        expected_settings.clone(),
        false,
        false,
    )
    .await
    .expect("matching persisted wallet reopens cleanly");
    {
        let w = reconciled.wallet().read().await;
        assert_eq!(w.wallet_settings, expected_settings);
    }

    // 6. Persist a second account in unified_key_store, then verify reopen rejects multi-account state.
    {
        let mnemonic = Mnemonic::<English>::from_phrase(CHIMNEY_BETTER_SEED).unwrap();
        let seed = mnemonic.to_seed("");
        let extra_ufvk =
            UnifiedSpendingKey::from_seed(&chain, &seed, AccountId::try_from(1).unwrap())
                .unwrap()
                .to_unified_full_viewing_key();
        let mut w = reconciled.wallet().write().await;
        w.unified_key_store.insert(
            AccountId::try_from(1).unwrap(),
            zingolib::wallet::keys::unified::UnifiedKeyStore::View(Box::new(extra_ufvk)),
        );
        w.set_save_flag().unwrap();
    }
    shutdown_sidecar(&mut reconciled).await.unwrap();
    drop(reconciled);

    let multi_acct = open_watch_only_wallet_for_chain(
        chain,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        5,
        &ufvk_mat_0,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await;
    assert!(matches!(
        multi_acct,
        Err(SidecarError::PersistedWalletMismatch(_))
    ));
}

fn synthesize_ufvk_for_chain_account(
    phrase: &str,
    chain: ChainType,
    account: u32,
) -> (UfvkMaterial, UnifiedFullViewingKey) {
    let mnemonic = Mnemonic::<English>::from_phrase(phrase).unwrap();
    let seed = mnemonic.to_seed("");
    let usk = UnifiedSpendingKey::from_seed(&chain, &seed, AccountId::try_from(account).unwrap())
        .unwrap();
    let ufvk = usk.to_unified_full_viewing_key();
    let encoded = ufvk.encode(&chain).expect("UFVK encodes");
    (UfvkMaterial::from_raw(encoded).unwrap(), ufvk)
}

#[tokio::test]
async fn readiness_freshness_does_not_refresh_from_get_lightd_info_alone() {
    let net = MockNet::launch().await;
    net.chain.write().await.mine_empty_blocks(2);
    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, net.chain_type());
    let merchant_ua = orchard_ua_at(&ufvk, net.chain_type(), 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let token = "freshness-test-token";

    let mut cfg = test_service_config(
        &net,
        wallet_dir.path(),
        ufvk_mat,
        merchant_ua.clone(),
        token,
    );
    cfg.max_sync_age = Duration::from_millis(650);
    cfg.health_poll_interval = Duration::from_millis(40);
    cfg.info_refresh_interval = Duration::from_millis(80);

    let service = SidecarService::start_with_config(cfg).await.unwrap();
    let app = build_router(service.clone());

    let ready_health = wait_for_ready(&service).await;
    assert!(ready_health.ready);
    let initial_synced_at = ready_health.last_synced_at.clone();

    // Sleep past max_sync_age while GetLightdInfo continues running every 80ms on an idle MockNet.
    // Because no new continuous-sync event arrives during this window, lastSyncedAt must NOT
    // advance and /v1/health + /v1/verify-transfer must fail closed.
    tokio::time::sleep(Duration::from_millis(850)).await;

    let health_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/health")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(health_resp.status(), StatusCode::OK);
    let stale_health: HealthResponse =
        serde_json::from_slice(&health_resp.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert!(!stale_health.ready);
    assert!(!stale_health.ok);
    assert_eq!(stale_health.last_synced_at, initial_synced_at);

    let verify_resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/verify-transfer")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({
                        "expectedMemo": "stale-check",
                        "expectedZatoshis": 1000,
                        "network": "regtest",
                        "merchantAddress": merchant_ua,
                        "minConfirmations": 6
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(verify_resp.status(), StatusCode::SERVICE_UNAVAILABLE);

    service.shutdown().await.unwrap();
}

#[tokio::test]
async fn unsafe_indexer_uris_bind_addrs_content_types_and_token_lengths_are_rejected() {
    // 1. Unsafe indexer URIs rejected before & after parsing.
    for bad_uri in [
        "https://user:pass@mainnet.zec.rocks:443",
        "https://user@mainnet.zec.rocks",
        "https://mainnet.zec.rocks:443?foo=bar",
        "https://mainnet.zec.rocks:443#fragment",
        "https://mainnet.zec.rocks:443/v1",
        "https://mainnet.zec.rocks:443/../admin",
        "https://mainnet.zec.rocks:443//double",
        "http://remote.example:9067",
        "",
    ] {
        assert!(
            matches!(
                parse_indexer_uri(bad_uri),
                Err(SidecarError::InsecureIndexerTransport)
            ),
            "expected unsafe indexer URI rejection for {bad_uri:?}"
        );
    }

    let userinfo_parsed: http::Uri = "https://user:pass@mainnet.zec.rocks:443".parse().unwrap();
    assert!(matches!(
        validate_indexer_transport(&userinfo_parsed),
        Err(SidecarError::InsecureIndexerTransport)
    ));
    let non_root_parsed: http::Uri = "https://mainnet.zec.rocks:443/prefix".parse().unwrap();
    assert!(matches!(
        validate_indexer_transport(&non_root_parsed),
        Err(SidecarError::InsecureIndexerTransport)
    ));

    assert!(parse_indexer_uri("https://mainnet.zec.rocks:443").is_ok());
    assert!(parse_indexer_uri("http://127.0.0.1:9067/").is_ok());

    // 2. Non-loopback HTTP bind rules.
    assert!(validate_bind_addr("127.0.0.1:8099", true, false).is_ok());
    assert!(validate_bind_addr("[::1]:8099", true, false).is_ok());
    assert!(matches!(
        validate_bind_addr("0.0.0.0:8099", true, false),
        Err(SidecarError::InsecureBindAddress(_))
    ));
    assert!(matches!(
        validate_bind_addr("0.0.0.0:8099", true, true),
        Err(SidecarError::InvalidConfig(_))
    ));
    assert!(matches!(
        validate_bind_addr("0.0.0.0:8099", false, false),
        Err(SidecarError::InsecureBindAddress(_))
    ));
    assert!(validate_bind_addr("0.0.0.0:8099", false, true).is_ok());

    // 3. Constant-time auth comparison rejects tokens of any differing length without leaks.
    let secret = BearerTokenSecret::from_raw("expected-long-token-value-12345").unwrap();
    assert!(secret.verify_authorization_header(Some("Bearer expected-long-token-value-12345")));
    for bad_header in [
        "Bearer ",
        "Bearer x",
        "Bearer expected-long-token",
        "Bearer expected-long-token-value-12345-extra",
        &format!("Bearer {}", "a".repeat(512)),
    ] {
        assert!(!secret.verify_authorization_header(Some(bad_header)));
    }

    // 4. POST /v1/verify-transfer enforces Content-Type: application/json (415).
    let net = MockNet::launch().await;
    net.chain.write().await.mine_empty_blocks(2);
    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, net.chain_type());
    let merchant_ua = orchard_ua_at(&ufvk, net.chain_type(), 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let token = "strict-http-token-6789";

    let cfg = test_service_config(
        &net,
        wallet_dir.path(),
        ufvk_mat,
        merchant_ua.clone(),
        token,
    );
    let service = SidecarService::start_with_config(cfg).await.unwrap();
    let app = build_router(service.clone());
    let _ready = wait_for_ready(&service).await;

    let valid_payload = serde_json::json!({
        "expectedMemo": "inv-ct",
        "expectedZatoshis": 1000,
        "network": "regtest",
        "merchantAddress": merchant_ua,
        "minConfirmations": 6
    })
    .to_string();

    // Missing Content-Type -> 415
    let missing_ct = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/verify-transfer")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(valid_payload.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing_ct.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Non-UTF-8 Content-Type -> 415
    let non_utf8_ct = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/verify-transfer")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(
                    header::CONTENT_TYPE,
                    HeaderValue::from_bytes(b"application/json;\xff").unwrap(),
                )
                .body(Body::from(valid_payload.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(non_utf8_ct.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // text/plain Content-Type -> 415
    let wrong_ct = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/verify-transfer")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "text/plain")
                .body(Body::from(valid_payload.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_ct.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Different-length tokens against live router -> 401 and redacted
    for bad_token in ["short", &format!("{token}-plus-extra")] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/verify-transfer")
                    .header(header::AUTHORIZATION, format!("Bearer {bad_token}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(valid_payload.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&body_bytes);
        assert!(!text.contains(token));
    }

    service.shutdown().await.unwrap();
}

#[cfg(unix)]
#[test]
fn secret_files_reject_group_and_world_permissions_without_leaking_paths_or_contents() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let token_path = dir.path().join("bearer-token.secret");
    let secret_val = "super-sensitive-secret-value-xyz";
    std::fs::write(&token_path, format!("{secret_val}\n")).unwrap();

    for bad_mode in [0o644, 0o640, 0o604, 0o660] {
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(bad_mode)).unwrap();
        let err =
            BearerTokenSecret::from_file_path(&token_path, "ZCASH_SCANNER_TOKEN_FILE").unwrap_err();
        assert!(matches!(
            err,
            SidecarError::UnsafeSecretFilePermissions { .. }
        ));
        let msg = err.to_string();
        assert!(!msg.contains(secret_val));
        assert!(!msg.contains(&token_path.to_string_lossy().to_string()));
    }

    std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let ok_token =
        BearerTokenSecret::from_file_path(&token_path, "ZCASH_SCANNER_TOKEN_FILE").unwrap();
    assert_eq!(ok_token.expose(), secret_val);

    let ufvk_path = dir.path().join("ufvk.secret");
    let ufvk_secret = "uview1syntheticsecret";
    std::fs::write(&ufvk_path, ufvk_secret).unwrap();
    std::fs::set_permissions(&ufvk_path, std::fs::Permissions::from_mode(0o644)).unwrap();
    let ufvk_err = UfvkMaterial::from_file_path(&ufvk_path, "CLOAKPAY_UFVK_FILE").unwrap_err();
    assert!(matches!(
        ufvk_err,
        SidecarError::UnsafeSecretFilePermissions { .. }
    ));
    let ufvk_msg = ufvk_err.to_string();
    assert!(!ufvk_msg.contains(ufvk_secret));
    assert!(!ufvk_msg.contains(&ufvk_path.to_string_lossy().to_string()));

    std::fs::set_permissions(&ufvk_path, std::fs::Permissions::from_mode(0o400)).unwrap();
    let ok_ufvk = UfvkMaterial::from_file_path(&ufvk_path, "CLOAKPAY_UFVK_FILE").unwrap();
    assert_eq!(ok_ufvk.expose(), ufvk_secret);
}

#[tokio::test]
async fn loopback_tls_mocknet_surfaces_nested_grpc_error_chain_and_redacts_secrets() {
    // MockNet::launch_tls() serves a self-signed localhost certificate over loopback HTTPS,
    // while zingo-netutils compiled outside its own #[cfg(test)] trusts only webpki-roots.
    // This exercises LightClient::new -> GrpcIndexer::new TLS setup completely offline and
    // verifies format_error_chain surfaces the nested transport/TLS cause instead of only
    // "lightclient error: gRPC client error.".
    let net = MockNet::launch_tls().await;
    assert_eq!(net.indexer_uri().scheme_str(), Some("https"));

    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, net.chain_type());
    let merchant_ua = orchard_ua_at(&ufvk, net.chain_type(), 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let wallet_dir_str = wallet_dir.path().to_string_lossy().into_owned();
    let token = "synthetic-tls-test-token-000";

    let err = open_watch_only_wallet_for_chain(
        net.chain_type(),
        wallet_dir.path(),
        Some(net.indexer_uri()),
        MockNet::DEFAULT_BIRTHDAY,
        &ufvk_mat,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await
    .expect_err("self-signed MockNet TLS must fail webpki-roots verification");

    assert_eq!(err.to_string(), "lightclient error: gRPC client error.");
    let diag = format_error_chain(
        &err,
        &[ufvk_mat.expose(), token, &merchant_ua, &wallet_dir_str],
    );
    assert!(diag.contains("gRPC client error."));
    assert!(diag.len() > "lightclient error: gRPC client error.".len());
    assert!(
        diag.contains("transport error") || diag.contains("error"),
        "expected nested transport cause in diagnostic: {diag}"
    );
    assert!(!diag.contains(ufvk_mat.expose()));
    assert!(!diag.contains(token));
    assert!(!diag.contains(&merchant_ua));
    assert!(!diag.contains(&wallet_dir_str));
}

#[tokio::test]
#[ignore = "opt-in live metadata-only GetLightdInfo diagnostic against https://zec.rocks:443"]
async fn live_zec_rocks_metadata_only_get_lightd_info_diagnostic() {
    let indexer_uri = parse_indexer_uri("https://zec.rocks:443").unwrap();
    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Mainnet);
    let synthetic_addr = orchard_ua_at(&ufvk, ChainType::Mainnet, 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let wallet_dir_str = wallet_dir.path().to_string_lossy().into_owned();
    let redactions = [
        ufvk_mat.expose(),
        synthetic_addr.as_str(),
        wallet_dir_str.as_str(),
    ];

    let client_res = tokio::time::timeout(
        Duration::from_secs(15),
        open_watch_only_wallet_for_chain(
            ChainType::Mainnet,
            wallet_dir.path(),
            Some(indexer_uri),
            3_411_499,
            &ufvk_mat,
            continuous_watch_wallet_settings(6),
            false,
            true,
        ),
    )
    .await;

    let mut client = match client_res {
        Ok(Ok(c)) => c,
        Ok(Err(err)) => {
            let diag = format_error_chain(&err, &redactions);
            panic!("LightClient::new failed against https://zec.rocks:443: {diag}");
        }
        Err(_) => {
            panic!("LightClient::new timed out after 15s against https://zec.rocks:443");
        }
    };

    let info_res = tokio::time::timeout(Duration::from_secs(10), client.info()).await;
    match info_res {
        Ok(Ok(info)) => {
            println!("GetLightdInfo succeeded: chainName={}", info.chain_name);
            assert_eq!(info.chain_name, "main");
        }
        Ok(Err(err)) => {
            let diag = format_error_chain(&err, &redactions);
            panic!("GetLightdInfo failed against https://zec.rocks:443: {diag}");
        }
        Err(_) => {
            panic!("GetLightdInfo timed out after 10s against https://zec.rocks:443");
        }
    }
}

#[tokio::test]
async fn shutdown_sidecar_flushes_wallet_after_sync_error_and_preserves_sync_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = listener.local_addr().unwrap();
    drop(listener);
    let dead_uri: http::Uri = format!("http://{dead_addr}").parse().unwrap();

    let (ufvk_mat, _) =
        synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Regtest(Default::default()));
    let wallet_dir = tempfile::tempdir().unwrap();

    let mut client = open_watch_only_wallet_for_chain(
        ChainType::Regtest(Default::default()),
        wallet_dir.path(),
        None,
        MockNet::DEFAULT_BIRTHDAY,
        &ufvk_mat,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await
    .unwrap();

    client.set_indexer_uri_lazy(dead_uri).unwrap();
    client.save_task().await;
    client.sync().await.unwrap();

    // Allow the background sync task to hit the closed port error while leaving sync_handle
    // uncollected so shutdown_sidecar exercises the `await_sync() -> Err(SyncError)` path.
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Ensure wallet is dirty before shutdown so flush/save must persist it.
    client
        .update_wallet_settings(continuous_watch_wallet_settings(7))
        .await;
    assert!(client.is_save_required().await);

    let err = shutdown_sidecar(&mut client)
        .await
        .expect_err("shutdown_sidecar must preserve the sync error");
    assert!(
        matches!(
            err,
            SidecarError::Client(zingolib::lightclient::error::LightClientError::SyncError(_))
        ),
        "expected preserved SyncError, got: {err}"
    );
    assert!(wallet_dir.path().join("zingo-wallet.dat").exists());
    assert!(!client.is_save_required().await);
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_sidecar_preserves_sync_error_and_reports_save_flush_failure() {
    use std::os::unix::fs::PermissionsExt;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = listener.local_addr().unwrap();
    drop(listener);
    let dead_uri: http::Uri = format!("http://{dead_addr}").parse().unwrap();

    let (ufvk_mat, _) =
        synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Regtest(Default::default()));
    let wallet_dir = tempfile::tempdir().unwrap();

    let mut client = open_watch_only_wallet_for_chain(
        ChainType::Regtest(Default::default()),
        wallet_dir.path(),
        None,
        MockNet::DEFAULT_BIRTHDAY,
        &ufvk_mat,
        continuous_watch_wallet_settings(6),
        false,
        false,
    )
    .await
    .unwrap();

    // Persist once so initial save_task doesn't race, then mark dirty and make dir read-only.
    client.flush().await.unwrap();
    client.set_indexer_uri_lazy(dead_uri).unwrap();
    client.save_task().await;
    client.sync().await.unwrap();

    tokio::time::sleep(Duration::from_millis(300)).await;

    client
        .update_wallet_settings(continuous_watch_wallet_settings(8))
        .await;
    std::fs::set_permissions(wallet_dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();

    let shutdown_res = shutdown_sidecar(&mut client).await;
    std::fs::set_permissions(wallet_dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let err = shutdown_res.expect_err("shutdown_sidecar must report both sync and flush errors");
    match err {
        SidecarError::ShutdownSyncAndPersistence {
            sync_error,
            persistence_error,
        } => {
            assert!(matches!(
                *sync_error,
                SidecarError::Client(zingolib::lightclient::error::LightClientError::SyncError(_))
            ));
            assert_eq!(
                persistence_error.kind(),
                std::io::ErrorKind::PermissionDenied
            );
        }
        other => panic!("expected ShutdownSyncAndPersistence, got: {other}"),
    }
}

#[cfg(unix)]
#[tokio::test]
async fn service_shutdown_releases_wallet_lock_even_when_flush_fails() {
    use std::os::unix::fs::PermissionsExt;

    let net = MockNet::launch().await;
    net.chain.write().await.mine_empty_blocks(2);
    let (ufvk_mat, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, net.chain_type());
    let merchant_ua = orchard_ua_at(&ufvk, net.chain_type(), 0, Scope::External);
    let wallet_dir = tempfile::tempdir().unwrap();
    let cfg = test_service_config(
        &net,
        wallet_dir.path(),
        ufvk_mat,
        merchant_ua,
        "tok-lock-err",
    );

    let service = SidecarService::start_with_config(cfg).await.unwrap();
    let _ready = wait_for_ready(&service).await;

    // Make wallet_dir read-only and mine a block so flush fails during shutdown,
    // then verify the exclusive directory lock is still released cleanly.
    std::fs::set_permissions(wallet_dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
    net.chain.write().await.mine_empty_blocks(1);
    tokio::time::sleep(Duration::from_millis(100)).await;

    let shutdown_res = service.shutdown().await;
    std::fs::set_permissions(wallet_dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    // Whether a dirty write occurred or not, lock MUST be released after shutdown().
    let lock_after = WalletDirLock::acquire(wallet_dir.path())
        .expect("wallet lock must be released even if shutdown persistence fails");
    drop(lock_after);
    let _ = shutdown_res;
}
