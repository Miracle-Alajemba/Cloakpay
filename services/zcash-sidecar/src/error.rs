#![forbid(unsafe_code)]

use pepper_sync::error::SyncModeError;
use thiserror::Error;
use zingolib::config::ChainType;
use zingolib::lightclient::error::LightClientError;
use zingolib::wallet::error::{KeyError, WalletError};

/// Maximum length for sanitized external error messages returned over HTTP or health fields.
const MAX_SANITIZED_ERROR_LEN: usize = 240;

#[derive(Debug, Error)]
pub enum SidecarError {
    #[error("viewing key input is empty")]
    EmptyViewingKey,
    #[error("bearer token is empty")]
    EmptyBearerToken,
    #[error("missing required secret environment variable {0}")]
    MissingEnvSecret(String),
    #[error("missing required configuration environment variable {0}")]
    MissingConfig(String),
    #[error("invalid configuration value for {0}")]
    InvalidConfig(String),
    #[error(
        "CLI arguments are forbidden for key/token configuration; use env vars or protected files"
    )]
    CliSecretsForbidden,
    #[error("Mainnet chain binding required; found {0:?}")]
    MainnetRequired(ChainType),
    #[error("indexer reported chain \"{found}\" does not match expected \"{expected}\"")]
    IndexerChainMismatch { expected: String, found: String },
    #[error(
        "indexer URI must use https (or http for loopback) with no userinfo, query, fragment, or non-root path"
    )]
    InsecureIndexerTransport,
    #[error("insecure bind address {0}: non-loopback plaintext HTTP is forbidden")]
    InsecureBindAddress(String),
    #[error(
        "unsafe permissions on secret file configured by {env_var}: regular files must restrict group/other access (chmod 0600)"
    )]
    UnsafeSecretFilePermissions { env_var: String },
    #[error("persisted wallet configuration mismatch: {0}")]
    PersistedWalletMismatch(String),
    #[error("invalid Unified Full Viewing Key: {0}")]
    InvalidUfvk(String),
    #[error("key derivation invariant failed: spend capability is forbidden in watch-only mode")]
    SpendingCapabilityForbidden,
    #[error("invalid merchant address: {0}")]
    InvalidMerchantAddress(String),
    #[error("merchant address lacks a permitted Orchard receiver: {0}")]
    UnsupportedReceiver(&'static str),
    #[error("UFVK lacks an Orchard viewing key")]
    MissingOrchardViewingKey,
    #[error("merchant address is an internal change address, not an external payout address")]
    InternalChangeAddressRejected,
    #[error("merchant address is not derived from the configured viewing key")]
    AddressNotDerivedFromViewingKey,
    #[error("minimum confirmations must be at least 1")]
    InvalidMinConfirmations,
    #[error("wallet directory is already locked by another sidecar writer")]
    WalletLockContention,
    #[error("wallet error: {0}")]
    Wallet(#[from] WalletError),
    #[error("key error: {0}")]
    Key(#[from] KeyError),
    #[error("lightclient error: {0}")]
    Client(#[from] LightClientError),
    #[error("sync mode error: {0}")]
    SyncMode(#[from] SyncModeError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Scrubs bearer tokens, UFVK prefixes, URLs with userinfo, and control chars from error strings.
#[must_use]
pub fn sanitize_error_message(raw: &str, secrets_to_redact: &[&str]) -> String {
    let mut cleaned = raw.replace(['\r', '\n', '\t'], " ");
    for secret in secrets_to_redact {
        if !secret.is_empty() {
            cleaned = cleaned.replace(secret, "<redacted>");
        }
    }

    // Redact Bearer <token> phrases regardless of secret list.
    let lower = cleaned.to_ascii_lowercase();
    if let Some(pos) = lower.find("bearer ") {
        let after = &cleaned[pos + 7..];
        let token_len = after
            .find(|c: char| c.is_whitespace())
            .unwrap_or(after.len());
        cleaned.replace_range(pos..pos + 7 + token_len, "Bearer <redacted>");
    }

    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "unexpected sidecar error".to_string();
    }

    if trimmed.chars().count() > MAX_SANITIZED_ERROR_LEN {
        let prefix: String = trimmed.chars().take(MAX_SANITIZED_ERROR_LEN).collect();
        format!("{prefix}...")
    } else {
        trimmed.to_string()
    }
}
