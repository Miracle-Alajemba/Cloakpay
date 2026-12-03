#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::path::Path;

use pepper_sync::config::{PerformanceLevel, SyncConfig};
use pepper_sync::error::SyncModeError;
use pepper_sync::wallet::{NoteInterface, SyncMode};
use zcash_address::unified::{Encoding as _, Ufvk};
use zcash_keys::address::Address;
use zcash_keys::keys::{UnifiedFullViewingKey, UnifiedSpendingKey};
use zcash_protocol::consensus::Parameters;
use zcash_protocol::memo::Memo;
use zingo_status::confirmation_status::ConfirmationStatus;
use zingolib::config::{ChainType, ClientConfig, DEFAULT_WALLET_NAME, IndexerChoice, WalletConfig};
use zingolib::lightclient::LightClient;
use zingolib::lightclient::error::LightClientError;
use zingolib::wallet::keys::unified::UnifiedKeyStore;
use zingolib::wallet::{LightWallet, WalletSettings};

use crate::error::SidecarError;
use crate::secrets::{MAX_ZEC_ZATOSHIS, UfvkMaterial};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ShieldedTransferPool {
    Orchard,
    Ironwood,
}

impl ShieldedTransferPool {
    #[must_use]
    pub fn as_protocol_str(self) -> &'static str {
        match self {
            Self::Orchard => "Orchard",
            Self::Ironwood => "Ironwood",
        }
    }
}

#[must_use]
pub fn network_label(chain_type: ChainType) -> &'static str {
    match chain_type {
        ChainType::Mainnet => "mainnet",
        ChainType::Testnet => "testnet",
        ChainType::Regtest(_) => "regtest",
    }
}

#[must_use]
pub fn expected_lightd_chain_name(chain_type: ChainType) -> &'static str {
    match chain_type {
        ChainType::Mainnet => "main",
        ChainType::Testnet => "test",
        ChainType::Regtest(_) => "regtest",
    }
}

/// Merchant payout target verified to belong to a viewing key on a fixed network.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedMerchantTarget {
    pub chain_type: ChainType,
    pub encoded_address: String,
    pub orchard_receiver: orchard::Address,
}

/// Parses and validates a UFVK against an explicit [`ChainType`].
pub fn parse_ufvk_for_chain(
    chain_type: ChainType,
    material: &UfvkMaterial,
) -> Result<UnifiedFullViewingKey, SidecarError> {
    if material.expose().starts_with(
        zcash_keys::constants::hrp_sapling_extended_full_viewing_key(chain_type.network_type()),
    ) {
        return Err(SidecarError::InvalidUfvk(
            "Sapling extended full viewing keys are unsupported; supply a ZIP-316 UFVK".to_string(),
        ));
    }
    let (network_type, _revision, ufvk) = Ufvk::decode(material.expose())
        .map_err(|err| SidecarError::InvalidUfvk(err.to_string()))?;
    if network_type != chain_type.network_type() {
        return Err(SidecarError::Key(
            zingolib::wallet::error::KeyError::NetworkMismatch,
        ));
    }
    let parsed = UnifiedFullViewingKey::parse(&ufvk)
        .map_err(|err| SidecarError::InvalidUfvk(err.to_string()))?;
    if parsed.orchard().is_none() {
        return Err(SidecarError::MissingOrchardViewingKey);
    }
    Ok(parsed)
}

/// Parses a Mainnet ZIP-316 UFVK (`uview1...`). Rejects Testnet/Regtest keys.
pub fn parse_mainnet_ufvk(material: &UfvkMaterial) -> Result<UnifiedFullViewingKey, SidecarError> {
    parse_ufvk_for_chain(ChainType::Mainnet, material)
}

/// Verifies that `merchant_address` decodes on `chain_type`, includes an Orchard receiver, and is
/// externally derived from `ufvk` (works for any valid external diversifier index).
pub fn verify_merchant_address(
    chain_type: ChainType,
    ufvk: &UnifiedFullViewingKey,
    merchant_address: &str,
) -> Result<VerifiedMerchantTarget, SidecarError> {
    let decoded = Address::decode(&chain_type, merchant_address)
        .ok_or_else(|| SidecarError::InvalidMerchantAddress(merchant_address.to_string()))?;

    let ua = match decoded {
        Address::Unified(ua) => ua,
        Address::Sapling(_) => return Err(SidecarError::UnsupportedReceiver("Sapling-only")),
        Address::Transparent(_) | Address::Tex(_) => {
            return Err(SidecarError::UnsupportedReceiver("Transparent-only"));
        }
    };

    let orchard_addr = ua
        .orchard()
        .copied()
        .ok_or(SidecarError::UnsupportedReceiver(
            "Unified address has no Orchard receiver",
        ))?;

    let orchard_fvk = ufvk
        .orchard()
        .ok_or(SidecarError::MissingOrchardViewingKey)?;

    match orchard_fvk.scope_for_address(&orchard_addr) {
        Some(orchard::keys::Scope::External) => Ok(VerifiedMerchantTarget {
            chain_type,
            encoded_address: merchant_address.to_string(),
            orchard_receiver: orchard_addr,
        }),
        Some(orchard::keys::Scope::Internal) => Err(SidecarError::InternalChangeAddressRejected),
        None => Err(SidecarError::AddressNotDerivedFromViewingKey),
    }
}

/// Verifies a Mainnet merchant Unified Address against a Mainnet UFVK fixture.
pub fn verify_mainnet_merchant_address(
    ufvk_material: &UfvkMaterial,
    merchant_address: &str,
) -> Result<VerifiedMerchantTarget, SidecarError> {
    let ufvk = parse_mainnet_ufvk(ufvk_material)?;
    verify_merchant_address(ChainType::Mainnet, &ufvk, merchant_address)
}

/// Returns default continuous-sync settings suitable for a persistent watcher.
#[must_use]
pub fn continuous_watch_wallet_settings(min_confirmations: u32) -> WalletSettings {
    WalletSettings {
        sync_config: SyncConfig {
            performance_level: PerformanceLevel::High,
            shutdown_on_completion: false,
            ..SyncConfig::default()
        },
        min_confirmations: std::num::NonZeroU32::new(min_confirmations.max(1))
            .expect("non-zero by max(1)"),
    }
}

/// Parses and validates an indexer URI strictly from raw string form, rejecting userinfo,
/// queries, fragments, and ambiguous/non-root paths before URI normalization.
pub fn parse_indexer_uri(raw: &str) -> Result<http::Uri, SidecarError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(char::is_whitespace)
        || trimmed.contains(['?', '#', '@'])
    {
        return Err(SidecarError::InsecureIndexerTransport);
    }

    if let Some((_, rest)) = trimmed.split_once("://") {
        let path_part = match rest.find('/') {
            Some(idx) => &rest[idx..],
            None => "",
        };
        if path_part.contains("..") || path_part.contains("//") {
            return Err(SidecarError::InsecureIndexerTransport);
        }
    }

    let uri: http::Uri = trimmed
        .parse()
        .map_err(|_| SidecarError::InsecureIndexerTransport)?;
    validate_indexer_transport(&uri)?;
    Ok(uri)
}

pub fn validate_indexer_transport(uri: &http::Uri) -> Result<(), SidecarError> {
    let Some(authority) = uri.authority() else {
        return Err(SidecarError::InsecureIndexerTransport);
    };
    if authority.as_str().contains('@') || uri.query().is_some() {
        return Err(SidecarError::InsecureIndexerTransport);
    }
    if !matches!(uri.path(), "" | "/") {
        return Err(SidecarError::InsecureIndexerTransport);
    }
    let Some(host) = uri.host() else {
        return Err(SidecarError::InsecureIndexerTransport);
    };
    if host.is_empty() {
        return Err(SidecarError::InsecureIndexerTransport);
    }

    match uri.scheme_str() {
        Some("https") => Ok(()),
        Some("http") => {
            let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
            if is_loopback {
                Ok(())
            } else {
                Err(SidecarError::InsecureIndexerTransport)
            }
        }
        _ => Err(SidecarError::InsecureIndexerTransport),
    }
}

/// Opens a strictly Mainnet watch-only [`LightClient`] backed by a ZIP-316 UFVK.
/// Never reads key material from CLI arguments and rejects spending-capable states.
pub async fn open_mainnet_watch_only_wallet(
    wallet_dir: &Path,
    indexer_uri: Option<http::Uri>,
    birthday: u32,
    ufvk_material: &UfvkMaterial,
    wallet_settings: WalletSettings,
    overwrite: bool,
) -> Result<LightClient, SidecarError> {
    open_watch_only_wallet_for_chain(
        ChainType::Mainnet,
        wallet_dir,
        indexer_uri,
        birthday,
        ufvk_material,
        wallet_settings,
        overwrite,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn open_watch_only_wallet_for_chain(
    chain_type: ChainType,
    wallet_dir: &Path,
    indexer_uri: Option<http::Uri>,
    birthday: u32,
    ufvk_material: &UfvkMaterial,
    wallet_settings: WalletSettings,
    overwrite: bool,
    enforce_mainnet: bool,
) -> Result<LightClient, SidecarError> {
    if enforce_mainnet && chain_type != ChainType::Mainnet {
        return Err(SidecarError::MainnetRequired(chain_type));
    }

    let parsed_ufvk = parse_ufvk_for_chain(chain_type, ufvk_material)?;

    let indexer_choice = match indexer_uri {
        Some(uri) => {
            validate_indexer_transport(&uri)?;
            IndexerChoice::Named(uri)
        }
        None => IndexerChoice::Offline,
    };

    let wallet_file = wallet_dir.join(DEFAULT_WALLET_NAME);
    let wallet_existed = !overwrite && wallet_file.exists();
    let wallet_config = if wallet_existed {
        WalletConfig::Read
    } else {
        WalletConfig::Ufvk {
            ufvk: ufvk_material.expose().to_string(),
            birthday,
            wallet_settings: wallet_settings.clone(),
        }
    };

    let config = ClientConfig::builder()
        .set_chain_type(chain_type)
        .set_indexer_choice(indexer_choice)
        .set_wallet_dir(wallet_dir.to_path_buf())
        .set_wallet_config(wallet_config)
        .build()
        .expect("all required ClientConfig fields provided");

    let mut client = LightClient::new(config, overwrite).await?;
    assert_watch_only_invariants(&client, enforce_mainnet, Some(&parsed_ufvk)).await?;

    if wallet_existed {
        let configured_birthday = zcash_protocol::consensus::BlockHeight::from_u32(birthday);
        let expected_birthday = pepper_sync::wallet::PoolActivation::of(
            &chain_type,
            zcash_protocol::ShieldedPool::Sapling,
        )
        .map_or(configured_birthday, |act| {
            configured_birthday.max(act.height())
        });

        let (persisted_chain, persisted_birthday, persisted_settings) = {
            let wallet = client.wallet().read().await;
            (
                wallet.chain_type(),
                wallet.birthday(),
                wallet.wallet_settings.clone(),
            )
        };

        if persisted_chain != chain_type {
            return Err(SidecarError::PersistedWalletMismatch(format!(
                "persisted chain {:?} does not match configured {:?}",
                persisted_chain, chain_type
            )));
        }
        if persisted_birthday > expected_birthday {
            return Err(SidecarError::PersistedWalletMismatch(format!(
                "persisted birthday {} exceeds configured birthday {}; refusing startup to avoid missing blocks",
                u32::from(persisted_birthday),
                u32::from(expected_birthday)
            )));
        }
        if persisted_birthday < expected_birthday {
            return Err(SidecarError::PersistedWalletMismatch(format!(
                "persisted birthday {} does not match configured birthday {}",
                u32::from(persisted_birthday),
                u32::from(expected_birthday)
            )));
        }
        if persisted_settings.sync_config.transparent_address_discovery
            != wallet_settings.sync_config.transparent_address_discovery
        {
            return Err(SidecarError::PersistedWalletMismatch(
                "persisted transparent address discovery setting differs from configuration and requires a rescan".to_string(),
            ));
        }

        if persisted_settings != wallet_settings {
            client.update_wallet_settings(wallet_settings).await;
        }
    }

    Ok(client)
}

/// Asserts that `client` holds zero spending keys or mnemonics, matches chain expectations,
/// contains exactly account 0, and matches `expected_ufvk` if provided.
pub async fn assert_watch_only_invariants(
    client: &LightClient,
    require_mainnet: bool,
    expected_ufvk: Option<&UnifiedFullViewingKey>,
) -> Result<(), SidecarError> {
    if require_mainnet && client.chain_type() != ChainType::Mainnet {
        return Err(SidecarError::MainnetRequired(client.chain_type()));
    }
    if client.mnemonic_phrase().is_some() {
        return Err(SidecarError::SpendingCapabilityForbidden);
    }

    let wallet = client.wallet().read().await;
    if wallet.unified_key_store.is_empty() {
        return Err(SidecarError::InvalidUfvk(
            "wallet contains no viewing key accounts".to_string(),
        ));
    }
    if wallet.unified_key_store.len() != 1 {
        return Err(SidecarError::PersistedWalletMismatch(format!(
            "expected exactly 1 viewing account (account 0), found {}",
            wallet.unified_key_store.len()
        )));
    }
    let Some(keystore) = wallet.unified_key_store.get(&zip32::AccountId::ZERO) else {
        return Err(SidecarError::PersistedWalletMismatch(
            "persisted wallet missing expected account 0".to_string(),
        ));
    };

    if keystore.is_spending_key() {
        return Err(SidecarError::SpendingCapabilityForbidden);
    }
    let UnifiedKeyStore::View(ufvk) = keystore else {
        return Err(SidecarError::InvalidUfvk(
            "expected watch-only UnifiedKeyStore::View".to_string(),
        ));
    };
    if UnifiedSpendingKey::try_from(keystore).is_ok() {
        return Err(SidecarError::SpendingCapabilityForbidden);
    }
    if let Some(expected) = expected_ufvk {
        match (
            ufvk.encode(&client.chain_type()).ok(),
            expected.encode(&client.chain_type()).ok(),
        ) {
            (Some(actual), Some(expected_encoded)) if actual == expected_encoded => {}
            _ => {
                return Err(SidecarError::InvalidUfvk(
                    "persisted wallet viewing key does not match configured UFVK".to_string(),
                ));
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmingReason {
    InMempool,
    InsufficientConfirmations,
    MissingBlockHeader,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferObservationState {
    Confirmed {
        block_height: u32,
        block_hash: String,
        confirmations: u32,
    },
    Confirming {
        reason: ConfirmingReason,
        block_height: Option<u32>,
        block_hash: Option<String>,
        target_height: Option<u32>,
        confirmations: u32,
    },
    OrphanedOrFailed {
        last_known_height: u32,
        confirmations: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingTransferObservation {
    pub txid: String,
    pub amount_zatoshis: u64,
    pub memos: Vec<String>,
    pub non_text_memo_count: usize,
    pub pools: Vec<ShieldedTransferPool>,
    pub current_height: u32,
    pub state: TransferObservationState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalletObservationSnapshot {
    pub chain_type: ChainType,
    pub watch_only: bool,
    pub current_height: u32,
    pub highest_scanned_height: Option<u32>,
    pub transfers: Vec<IncomingTransferObservation>,
}

fn collect_matching_notes<N>(
    notes: &[N],
    pool: ShieldedTransferPool,
    target_receiver: &orchard::Address,
    total_zatoshis: &mut u64,
    pools: &mut BTreeSet<ShieldedTransferPool>,
    memos: &mut Vec<String>,
    non_text_memo_count: &mut usize,
) -> bool
where
    N: NoteInterface<ZcashNote = orchard::Note>,
{
    let mut matched_any = false;
    for wallet_note in notes {
        if &wallet_note.note().recipient() != target_receiver {
            continue;
        }
        matched_any = true;
        *total_zatoshis = total_zatoshis.saturating_add(wallet_note.value());
        pools.insert(pool);
        match wallet_note.memo() {
            Memo::Text(text) => memos.push(text.to_string()),
            Memo::Empty => {}
            Memo::Future(_) | Memo::Arbitrary(_) => {
                *non_text_memo_count += 1;
            }
        }
    }
    matched_any
}

/// Extracts typed incoming Orchard/Ironwood transfers addressed to `target.orchard_receiver`.
/// Fails closed: mempool, failed/reorged, under-confirmed, and missing-block-hash records never
/// map to [`TransferObservationState::Confirmed`].
pub fn extract_incoming_transfers(
    wallet: &LightWallet,
    target: &VerifiedMerchantTarget,
    min_confirmations: u32,
) -> Result<WalletObservationSnapshot, SidecarError> {
    if min_confirmations == 0 {
        return Err(SidecarError::InvalidMinConfirmations);
    }

    let watch_only = !wallet.unified_key_store.is_empty()
        && wallet.unified_key_store.values().all(|k| {
            !k.is_spending_key()
                && matches!(k, UnifiedKeyStore::View(_))
                && UnifiedSpendingKey::try_from(k).is_err()
        });

    let current_height = wallet
        .sync_state
        .last_known_chain_height()
        .map(u32::from)
        .unwrap_or(0);
    let highest_scanned_height = wallet.sync_state.highest_scanned_height().map(u32::from);

    let mut transfers = Vec::new();
    for tx in wallet.wallet_transactions.values() {
        let mut amount_zatoshis = 0u64;
        let mut pools = BTreeSet::new();
        let mut memos = Vec::new();
        let mut non_text_memo_count = 0usize;

        let matched_orchard = collect_matching_notes(
            tx.orchard_notes(),
            ShieldedTransferPool::Orchard,
            &target.orchard_receiver,
            &mut amount_zatoshis,
            &mut pools,
            &mut memos,
            &mut non_text_memo_count,
        );
        let matched_ironwood = collect_matching_notes(
            tx.ironwood_notes(),
            ShieldedTransferPool::Ironwood,
            &target.orchard_receiver,
            &mut amount_zatoshis,
            &mut pools,
            &mut memos,
            &mut non_text_memo_count,
        );

        if !matched_orchard && !matched_ironwood {
            continue;
        }

        let state = match tx.status() {
            ConfirmationStatus::Confirmed(height) => {
                let block_height = u32::from(height);
                let block_hash = wallet
                    .wallet_blocks
                    .get(&height)
                    .map(|block| block.block_hash().to_string());
                match block_hash {
                    Some(hash) if block_height > 0 && current_height >= block_height => {
                        let confirmations = current_height - block_height + 1;
                        if confirmations >= min_confirmations {
                            TransferObservationState::Confirmed {
                                block_height,
                                block_hash: hash,
                                confirmations,
                            }
                        } else {
                            TransferObservationState::Confirming {
                                reason: ConfirmingReason::InsufficientConfirmations,
                                block_height: Some(block_height),
                                block_hash: Some(hash),
                                target_height: None,
                                confirmations,
                            }
                        }
                    }
                    maybe_hash => TransferObservationState::Confirming {
                        reason: if maybe_hash.is_none() {
                            ConfirmingReason::MissingBlockHeader
                        } else {
                            ConfirmingReason::InsufficientConfirmations
                        },
                        block_height: Some(block_height),
                        block_hash: maybe_hash,
                        target_height: None,
                        confirmations: 0,
                    },
                }
            }
            ConfirmationStatus::Mempool(target_h)
            | ConfirmationStatus::Transmitted(target_h)
            | ConfirmationStatus::Calculated(target_h) => TransferObservationState::Confirming {
                reason: ConfirmingReason::InMempool,
                block_height: None,
                block_hash: None,
                target_height: Some(u32::from(target_h)),
                confirmations: 0,
            },
            ConfirmationStatus::Failed(last_h) => TransferObservationState::OrphanedOrFailed {
                last_known_height: u32::from(last_h),
                confirmations: 0,
            },
        };

        transfers.push(IncomingTransferObservation {
            txid: tx.txid().to_string(),
            amount_zatoshis,
            memos,
            non_text_memo_count,
            pools: pools.into_iter().collect(),
            current_height,
            state,
        });
    }

    transfers.sort_by(|a, b| a.txid.cmp(&b.txid));

    Ok(WalletObservationSnapshot {
        chain_type: wallet.chain_type(),
        watch_only,
        current_height,
        highest_scanned_height,
        transfers,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatchedInvoiceTransfer {
    NotFound,
    Mempool {
        txid: String,
        amount_zatoshis: u64,
        memo: String,
        pools: Vec<ShieldedTransferPool>,
        current_height: u32,
    },
    Confirming {
        txid: String,
        amount_zatoshis: u64,
        memo: String,
        pools: Vec<ShieldedTransferPool>,
        block_height: u32,
        block_hash: String,
        current_height: u32,
        confirmations: u32,
    },
    Confirmed {
        txid: String,
        amount_zatoshis: u64,
        memo: String,
        pools: Vec<ShieldedTransferPool>,
        block_height: u32,
        block_hash: String,
        current_height: u32,
        confirmations: u32,
    },
}

fn sum_exact_invoice_notes<N>(
    notes: &[N],
    pool: ShieldedTransferPool,
    target_receiver: &orchard::Address,
    expected_memo: &str,
    matched_zatoshis: &mut u64,
    pools: &mut BTreeSet<ShieldedTransferPool>,
) where
    N: NoteInterface<ZcashNote = orchard::Note>,
{
    for wallet_note in notes {
        if &wallet_note.note().recipient() != target_receiver {
            continue;
        }
        let Memo::Text(text) = wallet_note.memo() else {
            continue;
        };
        let memo_str: &str = text;
        if memo_str != expected_memo {
            continue;
        }
        *matched_zatoshis = matched_zatoshis.saturating_add(wallet_note.value());
        pools.insert(pool);
    }
}

/// Evaluates whether the synced wallet holds a pure Orchard/Ironwood transfer paid to
/// `target.orchard_receiver` carrying exact `expected_memo` and `expected_zatoshis`.
///
/// Rejects unrelated receivers, under/overpayments, mixed-pool wallet-received transactions
/// (any simultaneous Sapling or Transparent outputs), and failed/reorged transactions.
pub fn match_invoice_transfer(
    wallet: &LightWallet,
    target: &VerifiedMerchantTarget,
    expected_memo: &str,
    expected_zatoshis: u64,
    min_confirmations: u32,
) -> Result<MatchedInvoiceTransfer, SidecarError> {
    if expected_memo.is_empty() || expected_zatoshis == 0 || expected_zatoshis > MAX_ZEC_ZATOSHIS {
        return Err(SidecarError::InvalidConfig(
            "invalid expectedMemo or expectedZatoshis".to_string(),
        ));
    }
    if min_confirmations == 0 {
        return Err(SidecarError::InvalidMinConfirmations);
    }

    let current_height = wallet
        .sync_state
        .last_known_chain_height()
        .map(u32::from)
        .unwrap_or(0);

    let mut best_rank: u8 = 0; // 0 = none, 1 = mempool, 2 = confirming, 3 = confirmed
    let mut best_confirmations: u32 = 0;
    let mut best_txid = String::new();
    let mut best_match = MatchedInvoiceTransfer::NotFound;

    for tx in wallet.wallet_transactions.values() {
        // Mixed-pool protection: never accept a transaction that also delivers wallet outputs
        // in Sapling or Transparent pools alongside Orchard/Ironwood notes.
        if !tx.sapling_notes().is_empty() || !tx.transparent_coins().is_empty() {
            continue;
        }

        let mut matched_zatoshis = 0u64;
        let mut pools = BTreeSet::new();

        sum_exact_invoice_notes(
            tx.orchard_notes(),
            ShieldedTransferPool::Orchard,
            &target.orchard_receiver,
            expected_memo,
            &mut matched_zatoshis,
            &mut pools,
        );
        sum_exact_invoice_notes(
            tx.ironwood_notes(),
            ShieldedTransferPool::Ironwood,
            &target.orchard_receiver,
            expected_memo,
            &mut matched_zatoshis,
            &mut pools,
        );

        if pools.is_empty() || matched_zatoshis != expected_zatoshis {
            continue;
        }

        let txid = tx.txid().to_string();
        let pools_vec: Vec<ShieldedTransferPool> = pools.into_iter().collect();

        let (rank, confs, candidate) = match tx.status() {
            ConfirmationStatus::Failed(_) => continue,
            ConfirmationStatus::Mempool(_)
            | ConfirmationStatus::Transmitted(_)
            | ConfirmationStatus::Calculated(_) => (
                1,
                0,
                MatchedInvoiceTransfer::Mempool {
                    txid: txid.clone(),
                    amount_zatoshis: matched_zatoshis,
                    memo: expected_memo.to_string(),
                    pools: pools_vec,
                    current_height,
                },
            ),
            ConfirmationStatus::Confirmed(height) => {
                let block_height = u32::from(height);
                if block_height == 0 || current_height < block_height {
                    return Err(SidecarError::Wallet(
                        zingolib::wallet::error::WalletError::BlockNotFound(height),
                    ));
                }
                let Some(block) = wallet.wallet_blocks.get(&height) else {
                    return Err(SidecarError::Wallet(
                        zingolib::wallet::error::WalletError::BlockNotFound(height),
                    ));
                };
                let block_hash = block.block_hash().to_string();
                let confirmations = current_height - block_height + 1;
                if confirmations >= min_confirmations {
                    (
                        3,
                        confirmations,
                        MatchedInvoiceTransfer::Confirmed {
                            txid: txid.clone(),
                            amount_zatoshis: matched_zatoshis,
                            memo: expected_memo.to_string(),
                            pools: pools_vec,
                            block_height,
                            block_hash,
                            current_height,
                            confirmations,
                        },
                    )
                } else {
                    (
                        2,
                        confirmations,
                        MatchedInvoiceTransfer::Confirming {
                            txid: txid.clone(),
                            amount_zatoshis: matched_zatoshis,
                            memo: expected_memo.to_string(),
                            pools: pools_vec,
                            block_height,
                            block_hash,
                            current_height,
                            confirmations,
                        },
                    )
                }
            }
        };

        let better = rank > best_rank
            || (rank == best_rank
                && (confs > best_confirmations
                    || (confs == best_confirmations && txid < best_txid)));
        if better {
            best_rank = rank;
            best_confirmations = confs;
            best_txid = txid;
            best_match = candidate;
        }
    }

    Ok(best_match)
}

/// Gracefully stops any active continuous sync loop, drains the background save task, and flushes
/// pending wallet state atomically to disk—even if `await_sync()` returns a sync error.
pub async fn shutdown_sidecar(client: &mut LightClient) -> Result<(), SidecarError> {
    let sync_err: Option<SidecarError> = match client.stop_sync() {
        Ok(()) => match client.await_sync().await {
            Ok(_) | Err(LightClientError::SyncNotRunning) => None,
            Err(err) => Some(SidecarError::Client(err)),
        },
        Err(SyncModeError::SyncNotRunning) => match client.poll_sync() {
            zingolib::data::PollReport::Ready(Err(err)) => {
                Some(SidecarError::Client(LightClientError::SyncError(err)))
            }
            zingolib::data::PollReport::Panicked(text) => {
                Some(SidecarError::Client(LightClientError::SyncPanicked(text)))
            }
            _ => None,
        },
        Err(err) => Some(SidecarError::SyncMode(err)),
    };

    if client.sync_mode() != SyncMode::NotRunning {
        client.wait_for_sync().await;
    }

    let save_res = client.shutdown_save_task().await;
    let flush_res = client.flush().await;
    let persistence_err = match (save_res, flush_res) {
        (Ok(_), Ok(())) => None,
        (Err(e), Ok(())) => Some(std::io::Error::new(
            e.kind(),
            format!("save task failed: {e}"),
        )),
        (Ok(_), Err(e)) => Some(std::io::Error::new(
            e.kind(),
            format!("wallet flush failed: {e}"),
        )),
        (Err(se), Err(fe)) => Some(std::io::Error::new(
            fe.kind(),
            format!("save task failed: {se}; wallet flush failed: {fe}"),
        )),
    };

    match (sync_err, persistence_err) {
        (None, None) => Ok(()),
        (Some(sync_error), None) => Err(sync_error),
        (None, Some(persistence_error)) => Err(SidecarError::Io(persistence_error)),
        (Some(sync_error), Some(persistence_error)) => {
            Err(SidecarError::ShutdownSyncAndPersistence {
                sync_error: Box::new(sync_error),
                persistence_error,
            })
        }
    }
}
