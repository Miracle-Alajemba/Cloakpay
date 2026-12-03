#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use pepper_sync::error::SyncRecoveryObservables;
use pepper_sync::sync::ScanPriority;
use pepper_sync::wallet::SyncMode;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, watch};
use tokio::task::JoinHandle;
use zingolib::config::ChainType;
use zingolib::lightclient::LightClient;
use zingolib::wallet::LightWallet;

use crate::error::{SidecarError, format_error_chain, sanitize_error_message};
use crate::lock::WalletDirLock;
use crate::secrets::{MAX_ZEC_ZATOSHIS, SidecarServiceConfig, validate_bind_addr};
use crate::wallet::{
    MatchedInvoiceTransfer, VerifiedMerchantTarget, assert_watch_only_invariants,
    continuous_watch_wallet_settings, expected_lightd_chain_name, match_invoice_transfer,
    network_label, open_watch_only_wallet_for_chain, parse_ufvk_for_chain, shutdown_sidecar,
    validate_indexer_transport, verify_merchant_address,
};

#[derive(Debug, Clone, Default)]
struct RuntimeHealthState {
    initial_sync_completed: bool,
    last_synced_at: Option<DateTime<Utc>>,
    sync_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub ready: bool,
    pub network: String,
    pub merchant_address: String,
    pub watch_only: bool,
    pub current_height: u32,
    pub last_synced_at: Option<String>,
    pub sync_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifyTransferRequest {
    pub expected_memo: String,
    pub expected_zatoshis: u64,
    pub network: String,
    pub merchant_address: String,
    #[serde(default)]
    pub min_confirmations: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyTransferResponse {
    pub network: String,
    pub merchant_address: String,
    pub watch_only: bool,
    pub sync_error: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub txid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount_zatoshis: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pools: Option<Vec<String>>,
    pub block_height: Option<u32>,
    pub block_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmations: Option<u32>,
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct ServiceApiError {
    pub status: http::StatusCode,
    pub code: &'static str,
    pub message: String,
}

use thiserror::Error;

impl ServiceApiError {
    #[must_use]
    pub fn bad_request(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            status: http::StatusCode::BAD_REQUEST,
            code,
            message: msg.into(),
        }
    }

    #[must_use]
    pub fn unavailable(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            status: http::StatusCode::SERVICE_UNAVAILABLE,
            code,
            message: msg.into(),
        }
    }
}

/// Supervised watch-only Zcash scanner service managing a single locked wallet writer.
pub struct SidecarService {
    config: SidecarServiceConfig,
    target: VerifiedMerchantTarget,
    wallet: Arc<RwLock<LightWallet>>,
    client: Arc<Mutex<Option<LightClient>>>,
    wallet_lock: Mutex<Option<WalletDirLock>>,
    health: Arc<RwLock<RuntimeHealthState>>,
    stop_tx: watch::Sender<bool>,
    supervisor_handle: Mutex<Option<JoinHandle<()>>>,
}

impl SidecarService {
    /// Starts a strictly Mainnet sidecar service from `config`.
    pub async fn start_mainnet(config: SidecarServiceConfig) -> Result<Arc<Self>, SidecarError> {
        if !config.enforce_mainnet || config.chain_type != ChainType::Mainnet {
            return Err(SidecarError::MainnetRequired(config.chain_type));
        }
        Self::start_with_config(config).await
    }

    /// Starts the sidecar service, binding wallet lock, UFVK derivation proof, indexer chain
    /// check, continuous sync loop, background save task, and health supervisor.
    pub async fn start_with_config(
        config: SidecarServiceConfig,
    ) -> Result<Arc<Self>, SidecarError> {
        Self::start_with_config_and_backoff(config, INITIAL_RECOVERY_BACKOFF, MAX_RECOVERY_BACKOFF)
            .await
    }

    async fn start_with_config_and_backoff(
        config: SidecarServiceConfig,
        recovery_base_backoff: Duration,
        recovery_max_backoff: Duration,
    ) -> Result<Arc<Self>, SidecarError> {
        if config.enforce_mainnet && config.chain_type != ChainType::Mainnet {
            return Err(SidecarError::MainnetRequired(config.chain_type));
        }
        if config.default_min_confirmations == 0 {
            return Err(SidecarError::InvalidMinConfirmations);
        }
        validate_bind_addr(
            &config.bind_addr,
            config.enforce_mainnet,
            config.allow_insecure_remote_http,
        )?;
        validate_indexer_transport(&config.indexer_uri)?;

        let parsed_ufvk = parse_ufvk_for_chain(config.chain_type, &config.ufvk)?;
        let target =
            verify_merchant_address(config.chain_type, &parsed_ufvk, &config.merchant_address)?;

        let lock = WalletDirLock::acquire(&config.wallet_dir)?;

        let wallet_settings = continuous_watch_wallet_settings(config.default_min_confirmations);
        let mut client = open_watch_only_wallet_for_chain(
            config.chain_type,
            &config.wallet_dir,
            Some(config.indexer_uri.clone()),
            config.birthday,
            &config.ufvk,
            wallet_settings,
            false,
            config.enforce_mainnet,
        )
        .await?;

        // Startup indexer chain verification before syncing.
        let expected_chain = expected_lightd_chain_name(config.chain_type);
        let server_info = tokio::time::timeout(config.request_timeout, client.info())
            .await
            .map_err(|_| {
                SidecarError::InvalidConfig(
                    "timed out querying indexer GetLightdInfo at startup".to_string(),
                )
            })??;
        if server_info.chain_name != expected_chain {
            return Err(SidecarError::IndexerChainMismatch {
                expected: expected_chain.to_string(),
                found: server_info.chain_name,
            });
        }

        assert_watch_only_invariants(&client, config.enforce_mainnet, Some(&parsed_ufvk)).await?;

        client.save_task().await;
        client.sync().await?;
        let sync_rx = client.subscribe_sync_status();
        let wallet = client.wallet().clone();

        let health = Arc::new(RwLock::new(RuntimeHealthState::default()));
        let client_arc = Arc::new(Mutex::new(Some(client)));
        let (stop_tx, stop_rx) = watch::channel(false);

        let service = Arc::new(Self {
            config: config.clone(),
            target,
            wallet: wallet.clone(),
            client: client_arc.clone(),
            wallet_lock: Mutex::new(Some(lock)),
            health: health.clone(),
            stop_tx,
            supervisor_handle: Mutex::new(None),
        });

        let handle = tokio::spawn(run_supervisor_with_backoff(
            config,
            wallet,
            client_arc,
            health,
            sync_rx,
            stop_rx,
            recovery_base_backoff,
            recovery_max_backoff,
        ));
        *service.supervisor_handle.lock().await = Some(handle);

        Ok(service)
    }

    #[must_use]
    pub fn config(&self) -> &SidecarServiceConfig {
        &self.config
    }

    #[must_use]
    pub fn target(&self) -> &VerifiedMerchantTarget {
        &self.target
    }

    /// Evaluates current health snapshot using live wallet state + runtime sync freshness.
    pub async fn health_snapshot(&self) -> HealthResponse {
        let (watch_only, current_height) = {
            let guard = self.wallet.read().await;
            let watch_only = !guard.unified_key_store.is_empty()
                && guard
                    .unified_key_store
                    .values()
                    .all(|k| !k.is_spending_key());
            let current_height = guard
                .sync_state
                .last_known_chain_height()
                .map(u32::from)
                .unwrap_or(0);
            (watch_only, current_height)
        };

        let rt = self.health.read().await.clone();
        let now = Utc::now();
        let fresh = rt.last_synced_at.is_some_and(|ts| {
            now.signed_duration_since(ts)
                .to_std()
                .is_ok_and(|age| age <= self.config.max_sync_age)
        });

        let ready = rt.initial_sync_completed
            && rt.sync_error.is_none()
            && watch_only
            && current_height > 0
            && fresh;

        HealthResponse {
            ok: ready,
            ready,
            network: network_label(self.config.chain_type).to_string(),
            merchant_address: self.target.encoded_address.clone(),
            watch_only,
            current_height,
            last_synced_at: rt
                .last_synced_at
                .map(|ts| ts.to_rfc3339_opts(SecondsFormat::Millis, true)),
            sync_error: rt.sync_error,
        }
    }

    /// Verifies a transfer against the synced watch-only wallet and enforces the exact
    /// CloakPay `/v1/verify-transfer` contract.
    pub async fn verify_transfer(
        &self,
        req: VerifyTransferRequest,
    ) -> Result<VerifyTransferResponse, ServiceApiError> {
        let expected_network = network_label(self.config.chain_type);
        if req.network.trim().to_ascii_lowercase() != expected_network {
            return Err(ServiceApiError::bad_request(
                "network_mismatch",
                format!(
                    "Requested network \"{}\" does not match sidecar network \"{expected_network}\".",
                    req.network
                ),
            ));
        }

        if req.merchant_address.trim() != self.target.encoded_address {
            return Err(ServiceApiError::bad_request(
                "address_mismatch",
                "Requested merchantAddress does not match configured sidecar merchantAddress.",
            ));
        }

        if req.expected_memo.is_empty() {
            return Err(ServiceApiError::bad_request(
                "invalid_memo",
                "expectedMemo must be a non-empty string.",
            ));
        }

        if req.expected_zatoshis == 0 || req.expected_zatoshis > MAX_ZEC_ZATOSHIS {
            return Err(ServiceApiError::bad_request(
                "invalid_amount",
                "expectedZatoshis must be a positive integer within valid ZEC bounds.",
            ));
        }

        let min_confirmations = req
            .min_confirmations
            .unwrap_or(self.config.default_min_confirmations);
        if min_confirmations == 0 {
            return Err(ServiceApiError::bad_request(
                "invalid_confirmations",
                "minConfirmations must be at least 1.",
            ));
        }

        let health = self.health_snapshot().await;
        if !health.ready {
            let reason = health
                .sync_error
                .unwrap_or_else(|| "scanner initial sync or freshness check not ready".to_string());
            return Err(ServiceApiError::unavailable("scanner_not_ready", reason));
        }

        let wallet_guard = self.wallet.read().await;
        if wallet_guard
            .unified_key_store
            .values()
            .any(|k| k.is_spending_key())
        {
            return Err(ServiceApiError::unavailable(
                "not_watch_only",
                "Wallet violated watch-only invariant.",
            ));
        }

        let matched = match_invoice_transfer(
            &wallet_guard,
            &self.target,
            &req.expected_memo,
            req.expected_zatoshis,
            min_confirmations,
        )
        .map_err(|err| {
            ServiceApiError::unavailable(
                "verification_unavailable",
                sanitize_error_message(
                    &err.to_string(),
                    &[self.config.ufvk.expose(), self.config.bearer_token.expose()],
                ),
            )
        })?;

        let response = match matched {
            MatchedInvoiceTransfer::NotFound => VerifyTransferResponse {
                network: expected_network.to_string(),
                merchant_address: self.target.encoded_address.clone(),
                watch_only: true,
                sync_error: None,
                status: "not_found".to_string(),
                txid: None,
                memo: None,
                amount_zatoshis: None,
                pools: None,
                block_height: None,
                block_hash: None,
                current_height: Some(health.current_height),
                confirmations: None,
            },
            MatchedInvoiceTransfer::Mempool {
                txid,
                amount_zatoshis,
                memo,
                pools,
                current_height,
            } => VerifyTransferResponse {
                network: expected_network.to_string(),
                merchant_address: self.target.encoded_address.clone(),
                watch_only: true,
                sync_error: None,
                status: "mempool".to_string(),
                txid: Some(txid),
                memo: Some(memo),
                amount_zatoshis: Some(amount_zatoshis),
                pools: Some(
                    pools
                        .into_iter()
                        .map(|p| p.as_protocol_str().to_string())
                        .collect(),
                ),
                block_height: None,
                block_hash: None,
                current_height: Some(current_height),
                confirmations: Some(0),
            },
            MatchedInvoiceTransfer::Confirming {
                txid,
                amount_zatoshis,
                memo,
                pools,
                block_height,
                block_hash,
                current_height,
                confirmations,
            } => VerifyTransferResponse {
                network: expected_network.to_string(),
                merchant_address: self.target.encoded_address.clone(),
                watch_only: true,
                sync_error: None,
                status: "confirming".to_string(),
                txid: Some(txid),
                memo: Some(memo),
                amount_zatoshis: Some(amount_zatoshis),
                pools: Some(
                    pools
                        .into_iter()
                        .map(|p| p.as_protocol_str().to_string())
                        .collect(),
                ),
                block_height: Some(block_height),
                block_hash: Some(block_hash),
                current_height: Some(current_height),
                confirmations: Some(confirmations),
            },
            MatchedInvoiceTransfer::Confirmed {
                txid,
                amount_zatoshis,
                memo,
                pools,
                block_height,
                block_hash,
                current_height,
                confirmations,
            } => VerifyTransferResponse {
                network: expected_network.to_string(),
                merchant_address: self.target.encoded_address.clone(),
                watch_only: true,
                sync_error: None,
                status: "confirmed".to_string(),
                txid: Some(txid),
                memo: Some(memo),
                amount_zatoshis: Some(amount_zatoshis),
                pools: Some(
                    pools
                        .into_iter()
                        .map(|p| p.as_protocol_str().to_string())
                        .collect(),
                ),
                block_height: Some(block_height),
                block_hash: Some(block_hash),
                current_height: Some(current_height),
                confirmations: Some(confirmations),
            },
        };

        Ok(response)
    }

    /// Gracefully stops background supervision, stops continuous sync, drains save task, flushes
    /// atomic wallet state to disk, and finally releases the single-writer directory lock.
    pub async fn shutdown(&self) -> Result<(), SidecarError> {
        let _ = self.stop_tx.send(true);
        if let Some(handle) = self.supervisor_handle.lock().await.take() {
            let _ = handle.await;
        }

        let mut shutdown_res = Ok(());
        if let Some(mut client) = self.client.lock().await.take() {
            shutdown_res = shutdown_sidecar(&mut client).await;
            drop(client);
        }

        // Release exclusive file lock strictly after sync & persistence flush complete.
        let _lock = self.wallet_lock.lock().await.take();
        shutdown_res
    }
}

const MAX_SYNC_RECOVERY_ATTEMPTS: u32 = 5;
const INITIAL_RECOVERY_BACKOFF: Duration = Duration::from_secs(2);
const MAX_RECOVERY_BACKOFF: Duration = Duration::from_secs(60);

fn compute_recovery_backoff(attempt: u32, base: Duration, max: Duration) -> Duration {
    let shift = attempt.min(10);
    let factor = 1u32 << shift;
    base.saturating_mul(factor).min(max)
}

/// Treats `MaybeRecoverableServer` and transient gRPC/stream drops misclassified by
/// `pepper_sync` as `ServerUnavailable` (such as HTTP/2 `Internal error: unexpected EOF`)
/// as retryable under bounded backoff, while keeping local/wallet/config/data errors fatal.
fn is_recoverable_sync_failure(action: SyncRecoveryObservables, sanitized_desc: &str) -> bool {
    match action {
        SyncRecoveryObservables::MaybeRecoverableServer => true,
        SyncRecoveryObservables::Abort => false,
        SyncRecoveryObservables::ServerUnavailable => {
            let lower = sanitized_desc.to_ascii_lowercase();
            lower.contains("server request failed")
                && (lower.contains("unexpected eof")
                    || lower.contains("internal error")
                    || lower.contains("unavailable")
                    || lower.contains("connection reset")
                    || lower.contains("broken pipe")
                    || lower.contains("timed out")
                    || lower.contains("timeout")
                    || lower.contains("connection refused"))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_supervisor_with_backoff(
    config: SidecarServiceConfig,
    wallet: Arc<RwLock<LightWallet>>,
    client_arc: Arc<Mutex<Option<LightClient>>>,
    health: Arc<RwLock<RuntimeHealthState>>,
    mut sync_rx: watch::Receiver<Option<pepper_sync::sync::SyncStatus>>,
    mut stop_rx: watch::Receiver<bool>,
    recovery_base_backoff: Duration,
    recovery_max_backoff: Duration,
) {
    let expected_chain = expected_lightd_chain_name(config.chain_type);
    let wallet_dir_redacted = config.wallet_dir.to_string_lossy().into_owned();
    let secrets = [
        config.ufvk.expose(),
        config.bearer_token.expose(),
        config.merchant_address.as_str(),
        wallet_dir_redacted.as_str(),
    ];
    let mut ticker =
        tokio::time::interval(config.health_poll_interval.min(Duration::from_millis(500)));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_info_check = Instant::now();
    // Each `LightClient::sync()` starts with a fresh `watch::channel(None)`, so `is_some()` at
    // supervisor entry proves this sync session already emitted at least one `SyncStatus`.
    let mut sync_event_observed = sync_rx.borrow().is_some();
    let mut sync_rx_closed = false;
    let mut recovery_attempts: u32 = 0;
    let mut next_retry_at: Option<tokio::time::Instant> = None;
    let mut recovery_exhausted = false;

    loop {
        if *stop_rx.borrow() {
            break;
        }

        if !sync_rx_closed && sync_rx.has_changed().unwrap_or(false) {
            let _ = sync_rx.borrow_and_update();
            sync_event_observed = true;
        }

        let mut error_msg: Option<String> = None;
        let mut sync_is_running = false;
        let retry_due =
            next_retry_at.is_some_and(|deadline| tokio::time::Instant::now() >= deadline);

        {
            let mut guard = client_arc.lock().await;
            if let Some(client) = guard.as_mut() {
                // Poll `sync_handle` even while `sync_mode()` is `Running`, because `zingolib`
                // keeps `sync_mode == Running` after `pepper_sync::sync` exits until polled.
                if let Some((action, desc)) = client.poll_sync_recovery() {
                    let sanitized = sanitize_error_message(&desc, &secrets);
                    if is_recoverable_sync_failure(action, &sanitized)
                        && !recovery_exhausted
                        && recovery_attempts < MAX_SYNC_RECOVERY_ATTEMPTS
                    {
                        if next_retry_at.is_none() {
                            let delay = compute_recovery_backoff(
                                recovery_attempts,
                                recovery_base_backoff,
                                recovery_max_backoff,
                            );
                            tracing::warn!(
                                attempt = recovery_attempts + 1,
                                max_attempts = MAX_SYNC_RECOVERY_ATTEMPTS,
                                delay_ms = delay.as_millis() as u64,
                                "transient sync failure ({sanitized}); scheduling backoff retry"
                            );
                            next_retry_at = Some(tokio::time::Instant::now() + delay);
                        }
                    } else {
                        if !recovery_exhausted {
                            tracing::error!("sync recovery stopped permanently: {sanitized}");
                        }
                        recovery_exhausted = true;
                        next_retry_at = None;
                    }
                    error_msg = Some(sanitized);
                } else {
                    match client.sync_mode() {
                        SyncMode::NotRunning => {
                            if retry_due && !recovery_exhausted {
                                next_retry_at = None;
                                if recovery_attempts >= MAX_SYNC_RECOVERY_ATTEMPTS {
                                    recovery_exhausted = true;
                                } else {
                                    recovery_attempts += 1;
                                    match client.sync().await {
                                        Ok(()) => {
                                            sync_rx = client.subscribe_sync_status();
                                            sync_rx_closed = false;
                                            sync_event_observed = sync_rx.borrow().is_some();
                                            sync_is_running = true;
                                        }
                                        Err(err) => {
                                            let sanitized = format_error_chain(&err, &secrets);
                                            if recovery_attempts < MAX_SYNC_RECOVERY_ATTEMPTS {
                                                let delay = compute_recovery_backoff(
                                                    recovery_attempts,
                                                    recovery_base_backoff,
                                                    recovery_max_backoff,
                                                );
                                                tracing::warn!(
                                                    attempt = recovery_attempts,
                                                    max_attempts = MAX_SYNC_RECOVERY_ATTEMPTS,
                                                    delay_ms = delay.as_millis() as u64,
                                                    "sync restart failed ({sanitized}); scheduling backoff retry"
                                                );
                                                next_retry_at =
                                                    Some(tokio::time::Instant::now() + delay);
                                            } else {
                                                tracing::error!(
                                                    "sync recovery exhausted after {recovery_attempts} attempts: {sanitized}"
                                                );
                                                recovery_exhausted = true;
                                            }
                                            error_msg = Some(sanitized);
                                        }
                                    }
                                }
                            } else if !recovery_exhausted && next_retry_at.is_none() {
                                tracing::error!("continuous sync task stopped unexpectedly");
                                recovery_exhausted = true;
                                error_msg =
                                    Some("continuous sync task stopped unexpectedly".to_string());
                            }
                        }
                        SyncMode::Paused => {
                            error_msg = Some("continuous sync task is paused".to_string());
                        }
                        SyncMode::Shutdown => {
                            error_msg = Some("continuous sync task is shutting down".to_string());
                        }
                        SyncMode::Running => {
                            sync_is_running = true;
                            if last_info_check.elapsed() >= config.info_refresh_interval {
                                match tokio::time::timeout(config.request_timeout, client.info())
                                    .await
                                {
                                    Ok(Ok(info)) if info.chain_name == expected_chain => {
                                        last_info_check = Instant::now();
                                    }
                                    Ok(Ok(info)) => {
                                        error_msg = Some(format!(
                                            "indexer chain mismatch: expected \"{expected_chain}\", got \"{}\"",
                                            info.chain_name
                                        ));
                                    }
                                    Ok(Err(err)) => {
                                        error_msg = Some(format_error_chain(&err, &secrets));
                                    }
                                    Err(_) => {
                                        error_msg =
                                            Some("indexer health check timed out".to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(err_str) = error_msg {
            let mut h = health.write().await;
            h.sync_error = Some(err_str);
            sync_event_observed = false;
        } else if sync_is_running && sync_event_observed {
            sync_event_observed = false;
            let caught_up = {
                let w = wallet.read().await;
                is_wallet_caught_up(&w)
            };

            let status_complete = sync_rx
                .borrow()
                .as_ref()
                .is_some_and(pepper_sync::sync::SyncStatus::is_complete);

            if caught_up && status_complete {
                recovery_attempts = 0;
                next_retry_at = None;
                recovery_exhausted = false;
                let mut h = health.write().await;
                h.initial_sync_completed = true;
                h.last_synced_at = Some(Utc::now());
                h.sync_error = None;
            }
        }

        tokio::select! {
            _ = stop_rx.changed() => {
                break;
            }
            changed = sync_rx.changed(), if !sync_rx_closed => {
                match changed {
                    Ok(()) => {
                        sync_event_observed = true;
                    }
                    Err(_) => {
                        // Sync session dropped its progress sender (e.g. transient SyncError).
                        // Keep supervisor alive so the next loop tick polls recovery / backoff.
                        sync_rx_closed = true;
                    }
                }
            }
            _ = async {
                if let Some(deadline) = next_retry_at {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = ticker.tick() => {}
        }
    }
}

fn is_wallet_caught_up(wallet: &LightWallet) -> bool {
    let last_known = wallet.sync_state.last_known_chain_height();
    let highest_scanned = wallet.sync_state.highest_scanned_height();
    let scan_ranges = wallet.sync_state.scan_ranges();
    let all_scanned = !scan_ranges.is_empty()
        && scan_ranges
            .iter()
            .all(|r| r.priority() == ScanPriority::Scanned);
    let tip_ok = last_known.is_some_and(|h| u32::from(h) > 0);
    tip_ok && highest_scanned == last_known && all_scanned
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::BearerTokenSecret;
    use crate::wallet::parse_ufvk_for_chain;
    use bip0039::{English, Mnemonic};
    use orchard::keys::Scope;
    use zcash_keys::keys::UnifiedSpendingKey;
    use zingo_test_vectors::seeds::CHIMNEY_BETTER_SEED;
    use zingolib::testutils::mock_indexer::MockNet;

    fn test_service_config(
        net: &MockNet,
        wallet_dir: &std::path::Path,
        max_sync_age: Duration,
    ) -> SidecarServiceConfig {
        let mnemonic = Mnemonic::<English>::from_phrase(CHIMNEY_BETTER_SEED).unwrap();
        let seed = mnemonic.to_seed("");
        let usk = UnifiedSpendingKey::from_seed(&net.chain_type(), &seed, zip32::AccountId::ZERO)
            .unwrap();
        let ufvk = usk.to_unified_full_viewing_key();
        let ufvk_str = ufvk.encode(&net.chain_type()).unwrap();
        let ufvk_mat = crate::secrets::UfvkMaterial::from_raw(ufvk_str).unwrap();
        let parsed = parse_ufvk_for_chain(net.chain_type(), &ufvk_mat).unwrap();
        let orchard_fvk = parsed.orchard().unwrap();
        let orchard_addr = orchard_fvk.address_at(0u32, Scope::External);
        let ua = zcash_keys::address::UnifiedAddress::from_receivers(
            Some(orchard_addr),
            None,
            None,
            None,
            None,
        )
        .unwrap()
        .encode(&net.chain_type());

        SidecarServiceConfig {
            chain_type: net.chain_type(),
            enforce_mainnet: false,
            allow_insecure_remote_http: false,
            bind_addr: "127.0.0.1:0".to_string(),
            wallet_dir: wallet_dir.to_path_buf(),
            indexer_uri: net.indexer_uri(),
            birthday: MockNet::DEFAULT_BIRTHDAY,
            merchant_address: ua,
            ufvk: ufvk_mat,
            bearer_token: BearerTokenSecret::from_raw("unit-test-token").unwrap(),
            default_min_confirmations: 6,
            request_timeout: Duration::from_secs(2),
            max_request_bytes: 16 * 1024,
            max_response_bytes: 64 * 1024,
            max_sync_age,
            health_poll_interval: Duration::from_millis(40),
            info_refresh_interval: Duration::from_millis(80),
        }
    }

    #[tokio::test]
    async fn incomplete_scan_and_paused_sync_fail_closed_despite_healthy_lightd_info() {
        let net = MockNet::launch().await;
        net.chain.write().await.mine_empty_blocks(2);
        let wallet_dir = tempfile::tempdir().unwrap();
        let cfg = test_service_config(&net, wallet_dir.path(), Duration::from_millis(450));
        let service = SidecarService::start_with_config(cfg.clone())
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(20), async {
            while !service.health_snapshot().await.ready {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("service became ready initially");

        {
            let w = service.wallet.read().await;
            assert!(is_wallet_caught_up(&w));
        }

        // Pause sync engine: GetLightdInfo may no longer keep service ready; readiness fails closed.
        {
            let guard = service.client.lock().await;
            guard.as_ref().unwrap().pause_sync().unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let h = service.health_snapshot().await;
                if !h.ready && h.sync_error.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("paused sync reported error and ready=false");

        // Clearing sync state proves incomplete ranges are never considered caught up and
        // last_synced_at does not advance even while ticker/info interval runs.
        {
            let mut w = service.wallet.write().await;
            w.sync_state = pepper_sync::wallet::SyncState::new();
            assert!(!is_wallet_caught_up(&w));
        }
        let before_ts = service.health_snapshot().await.last_synced_at;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let after = service.health_snapshot().await;
        assert!(!after.ready);
        assert_eq!(after.last_synced_at, before_ts);

        // Resume before shutdown so stop_sync succeeds cleanly.
        {
            let guard = service.client.lock().await;
            let _ = guard.as_ref().unwrap().resume_sync();
        }
        service.shutdown().await.unwrap();
    }

    #[test]
    fn recovery_backoff_doubles_and_caps() {
        let base = Duration::from_secs(2);
        let max = Duration::from_secs(60);
        assert_eq!(
            compute_recovery_backoff(0, base, max),
            Duration::from_secs(2)
        );
        assert_eq!(
            compute_recovery_backoff(1, base, max),
            Duration::from_secs(4)
        );
        assert_eq!(
            compute_recovery_backoff(2, base, max),
            Duration::from_secs(8)
        );
        assert_eq!(
            compute_recovery_backoff(3, base, max),
            Duration::from_secs(16)
        );
        assert_eq!(
            compute_recovery_backoff(4, base, max),
            Duration::from_secs(32)
        );
        assert_eq!(
            compute_recovery_backoff(5, base, max),
            Duration::from_secs(60)
        );
        assert_eq!(
            compute_recovery_backoff(99, base, max),
            Duration::from_secs(60)
        );
    }

    #[tokio::test]
    async fn transient_sync_failure_recovers_with_backoff_without_overwriting_wallet_state_and_reaches_ready()
     {
        let net = MockNet::launch().await;
        net.chain.write().await.mine_empty_blocks(3);
        let wallet_dir = tempfile::tempdir().unwrap();
        let cfg = test_service_config(&net, wallet_dir.path(), Duration::from_secs(30));

        let service = SidecarService::start_with_config_and_backoff(
            cfg,
            Duration::from_millis(250),
            Duration::from_secs(2),
        )
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(20), async {
            while !service.health_snapshot().await.ready {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("service became ready initially at height 3");
        assert_eq!(service.health_snapshot().await.current_height, 3);

        // Mine block 4, then force a transient gRPC connection drop via a closed loopback port.
        net.chain.write().await.mine_empty_blocks(1);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_uri: http::Uri = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        drop(listener);

        {
            let mut guard = service.client.lock().await;
            let client = guard.as_mut().unwrap();
            client.stop_sync().unwrap();
            client.await_sync().await.unwrap();
            client.set_indexer_uri_lazy(dead_uri).unwrap();
            client.sync().await.unwrap();
        }

        // Wait for supervisor to observe the transient failure and mark readiness false.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let h = service.health_snapshot().await;
                if !h.ready && h.sync_error.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("transient failure set ready=false and syncError");

        // Verify previously scanned wallet progress (blocks 1..=3) is preserved, not overwritten.
        {
            let w = service.wallet.read().await;
            assert_eq!(
                w.sync_state.highest_scanned_height().map(u32::from),
                Some(3)
            );
        }

        // Restore live MockNet URI; backoff retry must resume sync cleanly without concurrent tasks
        // and reach ready=true at height 4.
        {
            let mut guard = service.client.lock().await;
            let client = guard.as_mut().unwrap();
            client.set_indexer_uri_lazy(net.indexer_uri()).unwrap();
        }

        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let h = service.health_snapshot().await;
                if h.ready && h.sync_error.is_none() && h.current_height >= 4 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("bounded backoff recovery reached ready=true at height 4");

        service.shutdown().await.unwrap();
        assert!(wallet_dir.path().join("zingo-wallet.dat").exists());
        let lock_after = WalletDirLock::acquire(wallet_dir.path())
            .expect("lock released cleanly after recovery shutdown");
        drop(lock_after);
    }

    #[tokio::test]
    async fn repeated_sync_failures_exhaust_backoff_stay_unready_and_shutdown_cleanly() {
        let net = MockNet::launch().await;
        net.chain.write().await.mine_empty_blocks(2);
        let wallet_dir = tempfile::tempdir().unwrap();
        let cfg = test_service_config(&net, wallet_dir.path(), Duration::from_secs(30));

        let service = SidecarService::start_with_config_and_backoff(
            cfg,
            Duration::from_millis(20),
            Duration::from_millis(80),
        )
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(20), async {
            while !service.health_snapshot().await.ready {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("service became ready initially");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_uri: http::Uri = format!("http://{}", listener.local_addr().unwrap())
            .parse()
            .unwrap();
        drop(listener);

        {
            let mut guard = service.client.lock().await;
            let client = guard.as_mut().unwrap();
            client.stop_sync().unwrap();
            client.await_sync().await.unwrap();
            client.set_indexer_uri_lazy(dead_uri).unwrap();
            client.sync().await.unwrap();
        }

        // Wait long enough for MAX_SYNC_RECOVERY_ATTEMPTS (20+40+80+80+80 = 300ms) to exhaust,
        // plus extra supervisor ticks to verify the real error is NOT overwritten by generic text.
        tokio::time::sleep(Duration::from_millis(900)).await;
        let h = service.health_snapshot().await;
        assert!(!h.ready);
        let err_msg = h.sync_error.as_deref().expect("sync_error must be present");
        assert_ne!(err_msg, "continuous sync task stopped unexpectedly");
        assert!(
            err_msg.contains("server error") || err_msg.contains("Connection refused"),
            "expected preserved real sync error across ticks, got: {err_msg}"
        );

        // Wait additional supervisor ticks and confirm the preserved error remains intact.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let h2 = service.health_snapshot().await;
        assert!(!h2.ready);
        assert_eq!(h2.sync_error.as_deref(), Some(err_msg));

        {
            let mut guard = service.client.lock().await;
            let client = guard.as_mut().unwrap();
            assert_eq!(client.sync_mode(), SyncMode::NotRunning);
            client
                .update_wallet_settings(continuous_watch_wallet_settings(8))
                .await;
            assert!(client.is_save_required().await);
        }

        // Graceful shutdown still saves dirty wallet state and releases lock.
        let shutdown_res = service.shutdown().await;
        assert!(
            shutdown_res.is_ok()
                || matches!(
                    shutdown_res,
                    Err(SidecarError::Client(
                        zingolib::lightclient::error::LightClientError::SyncError(_)
                    ))
                ),
            "unexpected shutdown result: {shutdown_res:?}"
        );
        assert!(wallet_dir.path().join("zingo-wallet.dat").exists());
        let lock_after = WalletDirLock::acquire(wallet_dir.path())
            .expect("lock released cleanly after exhausted recovery shutdown");
        drop(lock_after);
    }

    #[tokio::test]
    async fn clean_unexpected_sync_exit_reports_message_and_stays_unready() {
        let net = MockNet::launch().await;
        net.chain.write().await.mine_empty_blocks(2);
        let wallet_dir = tempfile::tempdir().unwrap();
        let cfg = test_service_config(&net, wallet_dir.path(), Duration::from_secs(30));

        let service = SidecarService::start_with_config_and_backoff(
            cfg,
            Duration::from_millis(20),
            Duration::from_millis(80),
        )
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(20), async {
            while !service.health_snapshot().await.ready {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("service became ready initially");

        // Stop sync cleanly without going through SidecarService::shutdown() so
        // poll_sync_recovery() returns None while SyncMode is NotRunning.
        {
            let mut guard = service.client.lock().await;
            let client = guard.as_mut().unwrap();
            client.stop_sync().unwrap();
            client.await_sync().await.unwrap();
            assert_eq!(client.sync_mode(), SyncMode::NotRunning);
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let h = service.health_snapshot().await;
                if !h.ready
                    && h.sync_error.as_deref() == Some("continuous sync task stopped unexpectedly")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("unexpected clean exit reported and stayed unready");

        service.shutdown().await.unwrap();
    }

    #[test]
    fn is_recoverable_sync_failure_classifies_unexpected_eof_as_retryable_and_fatal_as_non_recoverable()
    {
        // Exact upstream error string observed on zec.rocks:443 mid-sync drop:
        let eof_msg = "server error: server request failed: code: 'Internal error', message: \"unexpected EOF\"";
        assert!(is_recoverable_sync_failure(
            SyncRecoveryObservables::ServerUnavailable,
            eof_msg
        ));

        for transient in [
            "server error: server request failed: code: 'Unavailable', message: \"upstream reset\"",
            "server error: server request failed: connection reset by peer",
            "server error: server request failed: request timed out",
        ] {
            assert!(
                is_recoverable_sync_failure(SyncRecoveryObservables::ServerUnavailable, transient),
                "expected retryable for {transient}"
            );
        }

        // Non-transient ServerUnavailable or local/Abort errors must NOT retry:
        for fatal in [
            "server error: invalid frontier",
            "server error: chain verification error",
            "server error: tree state not served",
            "indexer chain mismatch: expected \"main\", got \"test\"",
        ] {
            assert!(
                !is_recoverable_sync_failure(SyncRecoveryObservables::ServerUnavailable, fatal),
                "expected non-retryable for {fatal}"
            );
        }

        assert!(!is_recoverable_sync_failure(
            SyncRecoveryObservables::Abort,
            eof_msg
        ));
    }

    #[tokio::test]
    async fn abort_sync_failure_stops_immediately_without_retrying() {
        // MockNet at genesis height 0 causes pepper_sync to return ServerError::GenesisBlockOnly,
        // which maps to SyncRecoveryObservables::Abort and must stop immediately on attempt 0.
        let net = MockNet::launch().await;
        let wallet_dir = tempfile::tempdir().unwrap();
        let cfg = test_service_config(&net, wallet_dir.path(), Duration::from_secs(30));

        let service = SidecarService::start_with_config_and_backoff(
            cfg,
            Duration::from_millis(20),
            Duration::from_millis(40),
        )
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let h = service.health_snapshot().await;
                if !h.ready && h.sync_error.is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("Abort sync error reported immediately");

        // Wait well past backoff window and verify it stayed NotRunning and preserved error.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let h = service.health_snapshot().await;
        assert!(!h.ready);
        let err_msg = h.sync_error.as_deref().unwrap();
        assert_ne!(err_msg, "continuous sync task stopped unexpectedly");

        {
            let guard = service.client.lock().await;
            assert_eq!(guard.as_ref().unwrap().sync_mode(), SyncMode::NotRunning);
        }
        let _ = service.shutdown().await;
    }
}
