#![forbid(unsafe_code)]

pub mod error;
pub mod http;
pub mod lock;
pub mod secrets;
pub mod service;
pub mod wallet;

pub use error::{SidecarError, format_error_chain, sanitize_error_message};
pub use lock::{WALLET_LOCK_FILENAME, WalletDirLock};
pub use secrets::{
    BearerTokenSecret, DEFAULT_MAINNET_MIN_CONFIRMATIONS, DEFAULT_MAX_REQUEST_BYTES,
    DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_MAX_SYNC_AGE_MS, DEFAULT_REQUEST_TIMEOUT_MS,
    DEFAULT_SIDECAR_BIND, MAX_ZEC_ZATOSHIS, SidecarServiceConfig, UfvkMaterial, validate_bind_addr,
};
pub use service::{
    HealthResponse, ServiceApiError, SidecarService, VerifyTransferRequest, VerifyTransferResponse,
};
pub use wallet::{
    ConfirmingReason, IncomingTransferObservation, MatchedInvoiceTransfer, ShieldedTransferPool,
    TransferObservationState, VerifiedMerchantTarget, WalletObservationSnapshot,
    assert_watch_only_invariants, continuous_watch_wallet_settings, expected_lightd_chain_name,
    extract_incoming_transfers, match_invoice_transfer, network_label,
    open_mainnet_watch_only_wallet, open_watch_only_wallet_for_chain, parse_indexer_uri,
    parse_mainnet_ufvk, parse_ufvk_for_chain, shutdown_sidecar, validate_indexer_transport,
    verify_mainnet_merchant_address, verify_merchant_address,
};
