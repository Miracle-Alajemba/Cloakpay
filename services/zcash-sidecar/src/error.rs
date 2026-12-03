#![forbid(unsafe_code)]

use pepper_sync::error::SyncModeError;
use thiserror::Error;
use zingolib::config::ChainType;
use zingolib::lightclient::error::LightClientError;
use zingolib::wallet::error::{KeyError, WalletError};

/// Maximum length for sanitized external error messages returned over HTTP or health fields.
const MAX_SANITIZED_ERROR_LEN: usize = 240;
/// Maximum number of nested `std::error::Error::source()` links included in diagnostics.
const MAX_ERROR_CHAIN_DEPTH: usize = 8;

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
    #[error(
        "shutdown encountered sync error ({sync_error}) and persistence error ({persistence_error})"
    )]
    ShutdownSyncAndPersistence {
        #[source]
        sync_error: Box<SidecarError>,
        persistence_error: std::io::Error,
    },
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

/// Formats a bounded, sanitized `std::error::Error` source chain (up to 8 levels) so opaque
/// wrapper errors such as `zingolib`'s `gRPC client error.` preserve root causes while redacting
/// UFVKs, bearer tokens, merchant addresses, and sensitive paths.
#[must_use]
pub fn format_error_chain(err: &dyn std::error::Error, secrets_to_redact: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut current: Option<&dyn std::error::Error> = Some(err);
    let mut depth = 0usize;

    while let Some(node) = current {
        if depth >= MAX_ERROR_CHAIN_DEPTH {
            break;
        }
        let text = node.to_string();
        let trimmed = text.trim();
        if !trimmed.is_empty() && parts.last().is_none_or(|prev| prev != trimmed) {
            parts.push(trimmed.to_string());
        }
        current = node.source();
        depth += 1;
    }

    let joined = parts.join(": ");
    sanitize_error_message(&joined, secrets_to_redact)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt;

    #[derive(Debug)]
    struct TestNestedError {
        msg: String,
        source: Option<Box<dyn std::error::Error + Send + Sync>>,
    }

    impl fmt::Display for TestNestedError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(&self.msg)
        }
    }

    impl std::error::Error for TestNestedError {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.source
                .as_deref()
                .map(|e| e as &(dyn std::error::Error + 'static))
        }
    }

    #[test]
    fn format_error_chain_surfaces_nested_causes_while_redacting_secrets_and_bounding_length() {
        let fake_ufvk = "uview1syntheticufvksecret000";
        let fake_token = "synthetic-bearer-token-999";
        let fake_addr = "u1syntheticmerchantaddr000";
        let fake_wallet_dir = "/tmp/private-wallet-dir-000";

        let root = TestNestedError {
            msg: format!(
                "tls handshake failed for {fake_addr} at {fake_wallet_dir} with Bearer {fake_token}"
            ),
            source: None,
        };
        let mid = TestNestedError {
            msg: format!("transport error using {fake_ufvk}"),
            source: Some(Box::new(root)),
        };
        let top = TestNestedError {
            msg: "gRPC client error.".to_string(),
            source: Some(Box::new(mid)),
        };

        let formatted =
            format_error_chain(&top, &[fake_ufvk, fake_token, fake_addr, fake_wallet_dir]);

        assert!(formatted.contains("gRPC client error."));
        assert!(formatted.contains("transport error"));
        assert!(formatted.contains("tls handshake failed"));
        assert!(!formatted.contains(fake_ufvk));
        assert!(!formatted.contains(fake_token));
        assert!(!formatted.contains(fake_addr));
        assert!(!formatted.contains(fake_wallet_dir));
        assert!(formatted.chars().count() <= MAX_SANITIZED_ERROR_LEN + 3);
    }
}
