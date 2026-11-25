#![forbid(unsafe_code)]

use std::io::Cursor;
use std::time::Duration;

use bip0039::{English, Mnemonic};
use orchard::keys::Scope;
use pepper_sync::sync::ScanPriority;
use pepper_sync::wallet::SyncMode;
use zcash_address::unified::{Container as _, Encoding as _, Fvk, Revision, Ufvk, Uitem};
use zcash_keys::address::UnifiedAddress;
use zcash_keys::encoding::AddressCodec;
use zcash_keys::keys::UnifiedSpendingKey;
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::{BlockHeight, BranchId, Parameters};
use zingo_test_vectors::seeds::{ABANDON_ART_SEED, CHIMNEY_BETTER_SEED};
use zingolib::config::{ChainType, ClientConfig, IndexerChoice, WalletConfig};
use zingolib::lightclient::LightClient;
use zingolib::testutils::mock_indexer::MockNet;
use zingolib::wallet::WalletSettings;
use zingolib::wallet::error::KeyError;
use zingolib::wallet::keys::unified::UnifiedKeyStore;
use zip32::AccountId;

use cloakpay_zcash_sidecar::{
    ConfirmingReason, DEFAULT_MAINNET_MIN_CONFIRMATIONS, ShieldedTransferPool, SidecarError,
    TransferObservationState, UfvkMaterial, assert_watch_only_invariants,
    continuous_watch_wallet_settings, extract_incoming_transfers, open_mainnet_watch_only_wallet,
    open_watch_only_wallet_for_chain, parse_mainnet_ufvk, shutdown_sidecar,
    verify_mainnet_merchant_address, verify_merchant_address,
};

fn synthesize_ufvk_for_chain(
    seed_phrase: &str,
    chain_type: ChainType,
) -> (UfvkMaterial, zcash_keys::keys::UnifiedFullViewingKey) {
    let mnemonic =
        Mnemonic::<English>::from_phrase(seed_phrase).expect("synthetic test mnemonic parses");
    let seed = mnemonic.to_seed("");
    let usk = UnifiedSpendingKey::from_seed(&chain_type, &seed, AccountId::ZERO)
        .expect("synthetic seed derives USK");
    let ufvk = usk.to_unified_full_viewing_key();
    let encoded = ufvk
        .encode(&chain_type)
        .expect("synthetic UFVK encodes cleanly");
    // Drop USK immediately so only the encoded viewing key leaves this helper.
    drop(usk);
    (
        UfvkMaterial::from_raw(encoded).expect("non-empty synthetic UFVK"),
        ufvk,
    )
}

fn orchard_ua_at(
    ufvk: &zcash_keys::keys::UnifiedFullViewingKey,
    chain_type: ChainType,
    diversifier_index: u32,
    scope: Scope,
) -> String {
    let orchard_fvk = ufvk.orchard().expect("synthetic UFVK includes Orchard");
    let orchard_addr = orchard_fvk.address_at(diversifier_index, scope);
    let ua = UnifiedAddress::from_receivers(Some(orchard_addr), None, None, None, None)
        .expect("Orchard receiver builds a valid UnifiedAddress");
    ua.encode(&chain_type)
}

async fn wait_until_scanned_to(client: &LightClient, height: u32) {
    tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            {
                let wallet = client.wallet().read().await;
                let scan_ranges = wallet.sync_state.scan_ranges();
                if scan_ranges.last().is_some_and(|range| {
                    range.block_range().end == BlockHeight::from_u32(height + 1)
                }) && scan_ranges
                    .iter()
                    .all(|range| range.priority() == ScanPriority::Scanned)
                {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("continuous sync did not reach height {height} in time"));
}

async fn wait_for_observation<F>(
    client: &mut LightClient,
    target: &cloakpay_zcash_sidecar::VerifiedMerchantTarget,
    min_confirmations: u32,
    predicate: F,
) -> cloakpay_zcash_sidecar::WalletObservationSnapshot
where
    F: Fn(&cloakpay_zcash_sidecar::WalletObservationSnapshot) -> bool,
{
    let mut last_snapshot = None;
    tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            {
                let wallet = client.wallet().read().await;
                let snapshot = extract_incoming_transfers(&wallet, target, min_confirmations)
                    .expect("snapshot extraction succeeds");
                if predicate(&snapshot) {
                    return snapshot;
                }
                last_snapshot = Some(snapshot);
            }
            if client.sync_mode() == SyncMode::NotRunning {
                let recovery = client.poll_sync_recovery();
                let wallet = client.wallet().read().await;
                let snapshot = extract_incoming_transfers(&wallet, target, min_confirmations)
                    .expect("snapshot extraction succeeds");
                panic!(
                    "continuous sync exited unexpectedly: recovery={recovery:?}, snapshot={snapshot:?}"
                );
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!("timed out waiting for expected wallet observation state; last_snapshot={last_snapshot:?}");
    })
}

#[tokio::test]
async fn mainnet_watch_only_wallet_binds_chain_without_cli_argv_or_spending_keys() {
    let (ufvk_material, _ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Mainnet);

    // Load viewing key via streaming reader (non-argv path) and confirm Debug redacts secret.
    let stream_material =
        UfvkMaterial::from_reader(Cursor::new(format!("{}\n", ufvk_material.expose())))
            .expect("reader parses UFVK cleanly");
    assert_eq!(format!("{stream_material:?}"), "UfvkMaterial([REDACTED])");
    assert!(stream_material.expose().starts_with("uview1"));

    let parsed = parse_mainnet_ufvk(&stream_material).expect("Mainnet UFVK parses");
    assert_eq!(
        parsed.encode(&ChainType::Mainnet).unwrap(),
        stream_material.expose()
    );

    let wallet_dir = tempfile::tempdir().expect("tempdir creates cleanly");
    let client = open_mainnet_watch_only_wallet(
        wallet_dir.path(),
        None, // offline construction without Mainnet network access
        3_411_499,
        &stream_material,
        continuous_watch_wallet_settings(DEFAULT_MAINNET_MIN_CONFIRMATIONS),
        false,
    )
    .await
    .expect("Mainnet watch-only wallet constructs offline");

    assert_eq!(client.chain_type(), ChainType::Mainnet);
    assert!(client.mnemonic_phrase().is_none());
    assert_watch_only_invariants(&client, true, None)
        .await
        .expect("watch-only invariants hold");

    {
        let wallet = client.wallet().read().await;
        let keystore = wallet
            .unified_key_store
            .get(&AccountId::ZERO)
            .expect("account 0 exists");
        assert!(!keystore.is_spending_key());
        assert!(matches!(keystore, UnifiedKeyStore::View(_)));
        assert!(matches!(
            UnifiedSpendingKey::try_from(keystore),
            Err(KeyError::NoSpendCapability)
        ));
    }

    // Negative test 1: Testnet UFVK must fail closed against Mainnet parser/opener.
    let (testnet_ufvk, _) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Testnet);
    assert!(matches!(
        open_mainnet_watch_only_wallet(
            wallet_dir.path(),
            None,
            3_411_499,
            &testnet_ufvk,
            continuous_watch_wallet_settings(DEFAULT_MAINNET_MIN_CONFIRMATIONS),
            true,
        )
        .await,
        Err(SidecarError::Key(KeyError::NetworkMismatch))
    ));

    // Negative test 2: Non-Mainnet chain blocked when enforce_mainnet = true.
    assert!(matches!(
        open_watch_only_wallet_for_chain(
            ChainType::Testnet,
            wallet_dir.path(),
            None,
            1,
            &testnet_ufvk,
            continuous_watch_wallet_settings(6),
            true,
            true,
        )
        .await,
        Err(SidecarError::MainnetRequired(ChainType::Testnet))
    ));

    // Negative test 3: Plaintext non-loopback indexer URI must be rejected.
    let insecure_uri: http::Uri = "http://remote-zainod.example:9067".parse().unwrap();
    assert!(matches!(
        open_mainnet_watch_only_wallet(
            wallet_dir.path(),
            Some(insecure_uri),
            3_411_499,
            &stream_material,
            continuous_watch_wallet_settings(6),
            true,
        )
        .await,
        Err(SidecarError::InsecureIndexerTransport)
    ));

    // Confirm UFVK lacking Orchard component fails closed.
    let (_net, _rev, raw_ufvk) = Ufvk::decode(stream_material.expose()).unwrap();
    let sapling_item_only = raw_ufvk
        .items()
        .into_iter()
        .filter(|item| matches!(item, Fvk::Sapling(_)))
        .map(Uitem::Data)
        .collect::<Vec<_>>();
    assert!(!sapling_item_only.is_empty());
    let truncated_ufvk = Ufvk::try_from_items(Revision::R0, sapling_item_only)
        .unwrap()
        .encode(&ChainType::Mainnet.network_type());
    let no_orchard = UfvkMaterial::from_raw(truncated_ufvk).unwrap();
    assert!(matches!(
        parse_mainnet_ufvk(&no_orchard),
        Err(SidecarError::MissingOrchardViewingKey)
    ));
}

#[test]
fn mainnet_merchant_address_derivation_verifies_diversified_receivers_and_fails_closed() {
    let (ufvk_material, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, ChainType::Mainnet);
    let (_other_material, other_ufvk) =
        synthesize_ufvk_for_chain(ABANDON_ART_SEED, ChainType::Mainnet);

    // Index 0 and diversified index 7 external Mainnet Orchard UAs verify.
    let addr_0 = orchard_ua_at(&ufvk, ChainType::Mainnet, 0, Scope::External);
    let verified_0 = verify_mainnet_merchant_address(&ufvk_material, &addr_0)
        .expect("index 0 external Mainnet UA verifies");
    assert_eq!(verified_0.chain_type, ChainType::Mainnet);
    assert_eq!(verified_0.encoded_address, addr_0);

    let addr_7 = orchard_ua_at(&ufvk, ChainType::Mainnet, 7, Scope::External);
    let verified_7 = verify_mainnet_merchant_address(&ufvk_material, &addr_7)
        .expect("diversified index 7 external Mainnet UA verifies");
    assert_ne!(verified_0.orchard_receiver, verified_7.orchard_receiver);

    // Internal change address derived from the same UFVK must be rejected.
    let internal_addr = orchard_ua_at(&ufvk, ChainType::Mainnet, 0, Scope::Internal);
    assert!(matches!(
        verify_mainnet_merchant_address(&ufvk_material, &internal_addr),
        Err(SidecarError::InternalChangeAddressRejected)
    ));

    // External UA from a different UFVK must be rejected.
    let unrelated_addr = orchard_ua_at(&other_ufvk, ChainType::Mainnet, 0, Scope::External);
    assert!(matches!(
        verify_mainnet_merchant_address(&ufvk_material, &unrelated_addr),
        Err(SidecarError::AddressNotDerivedFromViewingKey)
    ));

    // Testnet UA rejected under Mainnet verification.
    let testnet_addr = orchard_ua_at(&ufvk, ChainType::Testnet, 0, Scope::External);
    assert!(matches!(
        verify_mainnet_merchant_address(&ufvk_material, &testnet_addr),
        Err(SidecarError::InvalidMerchantAddress(_))
    ));

    // Sapling-only Mainnet address rejected because Orchard is required.
    let sapling_addr = ufvk
        .sapling()
        .expect("synthetic UFVK has Sapling")
        .default_address()
        .1;
    let sapling_encoded = sapling_addr.encode(&ChainType::Mainnet);
    assert!(matches!(
        verify_mainnet_merchant_address(&ufvk_material, &sapling_encoded),
        Err(SidecarError::UnsupportedReceiver("Sapling-only"))
    ));
}

#[tokio::test]
async fn offline_mock_chain_mempool_confirmed_reorg_and_clean_shutdown() {
    let net = MockNet::launch().await;
    let chain_type = net.chain_type();
    net.chain.write().await.mine_empty_blocks(3);

    // Derive a watch-only viewing key and diversified index 2 merchant UA for the mock chain.
    let (ufvk_material, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain_type);
    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 2, Scope::External);
    let verified_target = verify_merchant_address(chain_type, &ufvk, &merchant_ua)
        .expect("diversified receiver verifies against UFVK");

    let wallet_dir = tempfile::tempdir().expect("tempdir succeeds");
    let mut watch_client = open_watch_only_wallet_for_chain(
        chain_type,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        MockNet::DEFAULT_BIRTHDAY,
        &ufvk_material,
        continuous_watch_wallet_settings(DEFAULT_MAINNET_MIN_CONFIRMATIONS),
        false,
        false, // mocknet is regtest; Mainnet binding itself is tested in the Mainnet suite
    )
    .await
    .expect("watch-only client opens against offline MockNet");

    watch_client.save_task().await;
    watch_client
        .sync()
        .await
        .expect("continuous watch sync launches");
    wait_until_scanned_to(&watch_client, 3).await;

    // 1) Enter mempool with encrypted Orchard payment + memo: must report Confirming (0 confs).
    let expected_memo = "cloakpay-spike-memo-001";
    let expected_amount = 250_000u64;
    let funding_bytes = net
        .funding_transaction(vec![(&merchant_ua, expected_amount, Some(expected_memo))])
        .await;
    let txid = {
        let mut chain = net.chain.write().await;
        let next_height = chain.next_height();
        let branch = BranchId::for_height(&chain_type, next_height);
        let parsed =
            Transaction::read(funding_bytes.as_slice(), branch).expect("funding tx parses cleanly");
        let txid = parsed.txid().to_string();
        chain.enter_mempool(funding_bytes.clone());
        txid
    };

    let mempool_snapshot = wait_for_observation(
        &mut watch_client,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        |s| s.transfers.iter().any(|t| t.txid == txid),
    )
    .await;
    assert!(mempool_snapshot.watch_only);
    let mempool_obs = mempool_snapshot
        .transfers
        .iter()
        .find(|t| t.txid == txid)
        .unwrap();
    assert_eq!(mempool_obs.amount_zatoshis, expected_amount);
    assert_eq!(mempool_obs.memos, vec![expected_memo]);
    assert_eq!(mempool_obs.pools, vec![ShieldedTransferPool::Ironwood]);
    assert!(matches!(
        mempool_obs.state,
        TransferObservationState::Confirming {
            reason: ConfirmingReason::InMempool,
            block_height: None,
            block_hash: None,
            confirmations: 0,
            ..
        }
    ));

    // 2) Mine into block 4 (1 confirmation < 6): must remain Confirming, never Confirmed.
    let inclusion_height = 4u32;
    net.chain.write().await.mine_mempool();
    wait_until_scanned_to(&watch_client, inclusion_height).await;

    let one_conf_snapshot = extract_incoming_transfers(
        &*watch_client.wallet().read().await,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
    )
    .expect("snapshot extraction works at 1 confirmation");
    let one_conf_obs = one_conf_snapshot
        .transfers
        .iter()
        .find(|t| t.txid == txid)
        .unwrap();
    let first_block_hash = match &one_conf_obs.state {
        TransferObservationState::Confirming {
            reason: ConfirmingReason::InsufficientConfirmations,
            block_height: Some(h),
            block_hash: Some(hash),
            confirmations: 1,
            ..
        } => {
            assert_eq!(*h, inclusion_height);
            assert_eq!(hash.len(), 64);
            hash.clone()
        }
        other => panic!("expected 1-conf Confirming state, got {other:?}"),
    };

    // 3) Advance 5 more blocks (height 9 => 6 confirmations): now reaches Confirmed.
    net.chain.write().await.mine_empty_blocks(5);
    let confirmed_tip = 9u32;
    let confirmed_snapshot = wait_for_observation(
        &mut watch_client,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        |s| {
            s.transfers.iter().any(|t| {
                t.txid == txid && matches!(t.state, TransferObservationState::Confirmed { .. })
            })
        },
    )
    .await;
    assert!(confirmed_snapshot.current_height >= confirmed_tip);
    let confirmed_obs = confirmed_snapshot
        .transfers
        .iter()
        .find(|t| t.txid == txid)
        .unwrap();
    match &confirmed_obs.state {
        TransferObservationState::Confirmed {
            block_height,
            block_hash,
            confirmations,
        } => {
            assert_eq!(*block_height, inclusion_height);
            assert_eq!(block_hash, &first_block_hash);
            assert!(*confirmations >= DEFAULT_MAINNET_MIN_CONFIRMATIONS);
        }
        other => panic!("expected Confirmed at >= 6 confirmations, got {other:?}"),
    }

    // 4) Reorg chain below inclusion height without re-mining tx: orphaned transfer must fail closed.
    {
        let mut chain = net.chain.write().await;
        let _reorged = chain.reorg_to(inclusion_height - 1);
        chain.mine_empty_blocks(7);
    }
    let reorg_tip = inclusion_height - 1 + 7;
    let reorg_snapshot = wait_for_observation(
        &mut watch_client,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        |s| {
            s.current_height >= reorg_tip
                && s.transfers.iter().all(|t| {
                    t.txid != txid
                        || matches!(t.state, TransferObservationState::OrphanedOrFailed { .. })
                })
        },
    )
    .await;
    // Deep reorgs outside retained shard-tree checkpoints trigger pepper-sync's clear_wallet_data
    // recovery, evicting the orphaned transaction completely; shallow reorgs mark it Failed.
    // Either way, it must never remain Confirmed.
    assert!(reorg_snapshot.transfers.iter().all(|t| {
        t.txid != txid
            || matches!(
                t.state,
                TransferObservationState::OrphanedOrFailed {
                    confirmations: 0,
                    ..
                }
            )
    }));

    // 5) Graceful shutdown of continuous sync + save task + atomic disk flush, then reopen Read-only.
    shutdown_sidecar(&mut watch_client)
        .await
        .expect("sidecar shuts down sync and save task cleanly");
    assert_eq!(watch_client.sync_mode(), SyncMode::NotRunning);
    assert!(!watch_client.is_save_required().await);

    let wallet_file_path = wallet_dir
        .path()
        .join(zingolib::config::DEFAULT_WALLET_NAME);
    assert!(
        wallet_file_path.exists(),
        "wallet file must exist after flush"
    );

    let reload_config = ClientConfig::builder()
        .set_chain_type(chain_type)
        .set_indexer_choice(IndexerChoice::Offline)
        .set_wallet_dir(wallet_dir.path().to_path_buf())
        .set_wallet_config(WalletConfig::Read)
        .build()
        .unwrap();
    let reloaded = LightClient::new(reload_config, false)
        .await
        .expect("flushed wallet file reloads cleanly");
    assert_watch_only_invariants(&reloaded, false, None)
        .await
        .expect("reloaded wallet preserves watch-only invariants");
    let reloaded_snapshot = extract_incoming_transfers(
        &*reloaded.wallet().read().await,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
    )
    .expect("reloaded wallet extracts state safely");
    assert!(reloaded_snapshot.transfers.iter().all(|t| {
        t.txid != txid
            || matches!(
                t.state,
                TransferObservationState::OrphanedOrFailed {
                    confirmations: 0,
                    ..
                }
            )
    }));
}

#[tokio::test]
async fn unmined_mempool_expiry_transitions_to_orphaned_or_failed_and_never_confirms() {
    let net = MockNet::launch().await;
    let chain_type = net.chain_type();

    let (ufvk_material, ufvk) = synthesize_ufvk_for_chain(CHIMNEY_BETTER_SEED, chain_type);
    let merchant_ua = orchard_ua_at(&ufvk, chain_type, 1, Scope::External);
    let verified_target = verify_merchant_address(chain_type, &ufvk, &merchant_ua)
        .expect("merchant UA verifies against UFVK");

    let wallet_dir = tempfile::tempdir().expect("tempdir creates cleanly");
    let mut watch_client = open_watch_only_wallet_for_chain(
        chain_type,
        wallet_dir.path(),
        Some(net.indexer_uri()),
        MockNet::DEFAULT_BIRTHDAY,
        &ufvk_material,
        WalletSettings {
            sync_config: pepper_sync::config::SyncConfig {
                shutdown_on_completion: true,
                ..Default::default()
            },
            min_confirmations: std::num::NonZeroU32::new(DEFAULT_MAINNET_MIN_CONFIRMATIONS)
                .unwrap(),
        },
        false,
        false,
    )
    .await
    .expect("watch-only client opens");

    net.chain.write().await.mine_empty_blocks(1);
    watch_client.sync_and_await().await.unwrap();

    let funding_bytes = net
        .funding_transaction(vec![(&merchant_ua, 125_000, Some("expired-mempool-memo"))])
        .await;
    let (txid, expiry_height) = {
        let mut chain = net.chain.write().await;
        let next_height = chain.next_height();
        let parsed = Transaction::read(
            funding_bytes.as_slice(),
            BranchId::for_height(&chain_type, next_height),
        )
        .unwrap();
        let txid = parsed.txid().to_string();
        let expiry = u32::from(parsed.expiry_height());
        chain.enter_mempool(funding_bytes);
        (txid, expiry)
    };

    watch_client.sync_and_await().await.unwrap();
    let pending = extract_incoming_transfers(
        &*watch_client.wallet().read().await,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
    )
    .unwrap();
    assert!(matches!(
        pending
            .transfers
            .iter()
            .find(|t| t.txid == txid)
            .unwrap()
            .state,
        TransferObservationState::Confirming {
            reason: ConfirmingReason::InMempool,
            confirmations: 0,
            ..
        }
    ));

    // Advance chain past transaction expiry without mining it.
    {
        let mut chain = net.chain.write().await;
        let tip = chain.tip();
        chain.mine_empty_blocks(expiry_height.saturating_sub(tip).max(1));
    }
    watch_client.sync_and_await().await.unwrap();

    let expired = extract_incoming_transfers(
        &*watch_client.wallet().read().await,
        &verified_target,
        DEFAULT_MAINNET_MIN_CONFIRMATIONS,
    )
    .unwrap();
    let expired_obs = expired.transfers.iter().find(|t| t.txid == txid).unwrap();
    assert!(matches!(
        expired_obs.state,
        TransferObservationState::OrphanedOrFailed {
            confirmations: 0,
            ..
        }
    ));
}
