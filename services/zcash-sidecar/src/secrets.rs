#![forbid(unsafe_code)]

use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use subtle::ConstantTimeEq;
use zingolib::config::ChainType;

use crate::error::SidecarError;

pub const DEFAULT_SIDECAR_BIND: &str = "127.0.0.1:8099";
pub const DEFAULT_MAX_REQUEST_BYTES: usize = 16 * 1024;
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 64 * 1024;
pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_MAX_SYNC_AGE_MS: u64 = 30_000;
pub const DEFAULT_MAINNET_MIN_CONFIRMATIONS: u32 = 6;
pub const MAX_ZEC_ZATOSHIS: u64 = 2_100_000_000_000_000;

/// Maximum secret file size accepted from `*_FILE` paths or descriptors.
const MAX_SECRET_FILE_BYTES: u64 = 16 * 1024;

fn open_checked_secret_file(path: &Path, env_var: &str) -> Result<File, SidecarError> {
    let file = File::open(path).map_err(|err| {
        SidecarError::InvalidConfig(format!(
            "failed to open secret file from {env_var} ({})",
            err.kind()
        ))
    })?;

    let meta = file.metadata().map_err(|err| {
        SidecarError::InvalidConfig(format!(
            "failed to inspect secret file metadata for {env_var} ({})",
            err.kind()
        ))
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Reject overly permissive regular secret files (e.g. 0644/0640/0666).
        // Non-regular FDs/FIFOs (such as /dev/fd/*) do not expose filesystem ACL bits here.
        if meta.file_type().is_file() && (meta.permissions().mode() & 0o077 != 0) {
            return Err(SidecarError::UnsafeSecretFilePermissions {
                env_var: env_var.to_string(),
            });
        }
    }

    if meta.file_type().is_file() && meta.len() > MAX_SECRET_FILE_BYTES {
        return Err(SidecarError::InvalidConfig(format!(
            "secret file from {env_var} exceeds maximum allowed size"
        )));
    }

    Ok(file)
}

/// Validates the HTTP sidecar bind address. Non-loopback plaintext HTTP binds are forbidden on
/// Mainnet and rejected by default everywhere unless explicitly opted in outside Mainnet.
pub fn validate_bind_addr(
    raw: &str,
    enforce_mainnet: bool,
    allow_insecure_remote_http: bool,
) -> Result<std::net::SocketAddr, SidecarError> {
    if enforce_mainnet && allow_insecure_remote_http {
        return Err(SidecarError::InvalidConfig(
            "CLOAKPAY_ALLOW_INSECURE_REMOTE_HTTP cannot be enabled on Mainnet".to_string(),
        ));
    }
    let trimmed = raw.trim();
    let addr: std::net::SocketAddr = trimmed
        .parse()
        .map_err(|_| SidecarError::InvalidConfig("CLOAKPAY_SIDECAR_BIND".to_string()))?;
    if addr.ip().is_loopback() {
        return Ok(addr);
    }
    if enforce_mainnet || !allow_insecure_remote_http {
        return Err(SidecarError::InsecureBindAddress(trimmed.to_string()));
    }
    Ok(addr)
}

/// Redacted bearer token used for constant-time HTTP authentication.
#[derive(Clone)]
pub struct BearerTokenSecret {
    raw: String,
    digest: [u8; 32],
}

impl fmt::Debug for BearerTokenSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BearerTokenSecret([REDACTED])")
    }
}

impl BearerTokenSecret {
    fn token_digest(bytes: &[u8]) -> [u8; 32] {
        let hash = blake2b_simd::Params::new()
            .hash_length(32)
            .personal(b"cloakpay-tokenv1")
            .hash(bytes);
        let mut out = [0u8; 32];
        out.copy_from_slice(hash.as_bytes());
        out
    }

    pub fn from_raw(raw: impl Into<String>) -> Result<Self, SidecarError> {
        let trimmed = raw.into().trim().to_string();
        if trimmed.is_empty() {
            return Err(SidecarError::EmptyBearerToken);
        }
        let digest = Self::token_digest(trimmed.as_bytes());
        Ok(Self {
            raw: trimmed,
            digest,
        })
    }

    pub fn from_reader<R: Read>(mut reader: R) -> Result<Self, SidecarError> {
        let mut buf = String::new();
        reader.read_to_string(&mut buf)?;
        Self::from_raw(buf)
    }

    pub fn from_file_path(path: impl AsRef<Path>, env_var: &str) -> Result<Self, SidecarError> {
        let file = open_checked_secret_file(path.as_ref(), env_var)?;
        Self::from_reader(file)
    }

    pub fn from_env_or_file(value_var: &str, file_var: &str) -> Result<Self, SidecarError> {
        if let Ok(path) = std::env::var(file_var) {
            let trimmed_path = path.trim();
            if !trimmed_path.is_empty() {
                return Self::from_file_path(trimmed_path, file_var);
            }
        }
        match std::env::var(value_var) {
            Ok(raw) => Self::from_raw(raw),
            Err(_) => Err(SidecarError::MissingEnvSecret(format!(
                "{value_var} or {file_var}"
            ))),
        }
    }

    #[must_use]
    pub fn expose(&self) -> &str {
        &self.raw
    }

    /// Validates an HTTP `Authorization` header value using fixed-length BLAKE2b digests and
    /// constant-time byte comparison so length differences cannot leak expected token length.
    #[must_use]
    pub fn verify_authorization_header(&self, header_value: Option<&str>) -> bool {
        let Some(raw) = header_value else {
            return false;
        };
        let Some((scheme, token)) = raw.trim().split_once(' ') else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case("Bearer") {
            return false;
        }
        let presented_digest = Self::token_digest(token.trim().as_bytes());
        bool::from(presented_digest.ct_eq(&self.digest))
    }
}

/// Wrapper for encoded UFVK material sourced without command-line arguments.
#[derive(Clone, PartialEq, Eq)]
pub struct UfvkMaterial(String);

impl fmt::Debug for UfvkMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("UfvkMaterial([REDACTED])")
    }
}

impl UfvkMaterial {
    /// Reads viewing-key material from an arbitrary stream (e.g. a `0600` secret file or FD).
    pub fn from_reader<R: Read>(mut reader: R) -> Result<Self, SidecarError> {
        let mut buf = String::new();
        reader.read_to_string(&mut buf)?;
        Self::from_raw(buf)
    }

    /// Reads viewing-key material from an environment variable.
    pub fn from_env(var_name: &str) -> Result<Self, SidecarError> {
        let raw = std::env::var(var_name)
            .map_err(|_| SidecarError::MissingEnvSecret(var_name.to_string()))?;
        Self::from_raw(raw)
    }

    /// Reads viewing-key material from `*_FILE` path/FD or fallback environment variable.
    pub fn from_file_path(path: impl AsRef<Path>, env_var: &str) -> Result<Self, SidecarError> {
        let file = open_checked_secret_file(path.as_ref(), env_var)?;
        Self::from_reader(file)
    }

    pub fn from_env_or_file(value_var: &str, file_var: &str) -> Result<Self, SidecarError> {
        if let Ok(path) = std::env::var(file_var) {
            let trimmed_path = path.trim();
            if !trimmed_path.is_empty() {
                return Self::from_file_path(trimmed_path, file_var);
            }
        }
        Self::from_env(value_var)
    }

    /// Wraps raw encoded UFVK material without reading CLI `argv`.
    pub fn from_raw(raw: impl Into<String>) -> Result<Self, SidecarError> {
        let trimmed = raw.into().trim().to_string();
        if trimmed.is_empty() {
            return Err(SidecarError::EmptyViewingKey);
        }
        Ok(Self(trimmed))
    }

    /// Borrows the encoded UFVK string.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

/// Runtime settings for the HTTP sidecar server.
#[derive(Debug, Clone)]
pub struct SidecarServiceConfig {
    pub chain_type: ChainType,
    pub enforce_mainnet: bool,
    pub allow_insecure_remote_http: bool,
    pub bind_addr: String,
    pub wallet_dir: PathBuf,
    pub indexer_uri: http::Uri,
    pub birthday: u32,
    pub merchant_address: String,
    pub ufvk: UfvkMaterial,
    pub bearer_token: BearerTokenSecret,
    pub default_min_confirmations: u32,
    pub request_timeout: Duration,
    pub max_request_bytes: usize,
    pub max_response_bytes: usize,
    pub max_sync_age: Duration,
    pub health_poll_interval: Duration,
    pub info_refresh_interval: Duration,
}

impl SidecarServiceConfig {
    /// Loads production Mainnet configuration strictly from environment variables and/or protected
    /// secret files/FDs. Fails closed on missing secrets, non-Mainnet settings, or insecure remote URIs.
    pub fn from_env_mainnet() -> Result<Self, SidecarError> {
        let network = std::env::var("ZCASH_NETWORK")
            .or_else(|_| std::env::var("CLOAKPAY_NETWORK"))
            .unwrap_or_else(|_| "mainnet".to_string());
        if !network.trim().eq_ignore_ascii_case("mainnet") {
            return Err(SidecarError::InvalidConfig(
                "ZCASH_NETWORK/CLOAKPAY_NETWORK must be mainnet".to_string(),
            ));
        }

        let allow_insecure_remote_http = match std::env::var("CLOAKPAY_ALLOW_INSECURE_REMOTE_HTTP")
        {
            Ok(v) => match v.trim().to_ascii_lowercase().as_str() {
                "" | "false" | "0" | "no" => false,
                _ => true,
            },
            Err(_) => false,
        };

        let bind_addr = std::env::var("CLOAKPAY_SIDECAR_BIND")
            .unwrap_or_else(|_| DEFAULT_SIDECAR_BIND.to_string());
        validate_bind_addr(&bind_addr, true, allow_insecure_remote_http)?;

        let wallet_dir = std::env::var("CLOAKPAY_WALLET_DIR")
            .map(PathBuf::from)
            .map_err(|_| SidecarError::MissingConfig("CLOAKPAY_WALLET_DIR".to_string()))?;

        let raw_indexer = std::env::var("CLOAKPAY_INDEXER_URI")
            .or_else(|_| std::env::var("ZCASH_INDEXER_URI"))
            .map_err(|_| SidecarError::MissingConfig("CLOAKPAY_INDEXER_URI".to_string()))?;
        let indexer_uri = crate::wallet::parse_indexer_uri(&raw_indexer)?;

        let birthday: u32 = std::env::var("CLOAKPAY_WALLET_BIRTHDAY")
            .map_err(|_| SidecarError::MissingConfig("CLOAKPAY_WALLET_BIRTHDAY".to_string()))?
            .trim()
            .parse()
            .map_err(|_| SidecarError::InvalidConfig("CLOAKPAY_WALLET_BIRTHDAY".to_string()))?;

        let merchant_address = std::env::var("ZCASH_MERCHANT_ADDRESS")
            .or_else(|_| std::env::var("MERCHANT_ADDRESS"))
            .map_err(|_| SidecarError::MissingConfig("ZCASH_MERCHANT_ADDRESS".to_string()))?
            .trim()
            .to_string();

        let ufvk = UfvkMaterial::from_env_or_file("CLOAKPAY_UFVK", "CLOAKPAY_UFVK_FILE")?;
        let bearer_token = match BearerTokenSecret::from_env_or_file(
            "ZCASH_SCANNER_TOKEN",
            "ZCASH_SCANNER_TOKEN_FILE",
        ) {
            Ok(tok) => tok,
            Err(SidecarError::MissingEnvSecret(_)) => BearerTokenSecret::from_env_or_file(
                "CLOAKPAY_SIDECAR_TOKEN",
                "CLOAKPAY_SIDECAR_TOKEN_FILE",
            )?,
            Err(err) => return Err(err),
        };

        let default_min_confirmations = match std::env::var("CLOAKPAY_MIN_CONFIRMATIONS") {
            Ok(v) => v
                .trim()
                .parse::<u32>()
                .map_err(|_| SidecarError::InvalidMinConfirmations)?,
            Err(_) => DEFAULT_MAINNET_MIN_CONFIRMATIONS,
        };
        if default_min_confirmations == 0 {
            return Err(SidecarError::InvalidMinConfirmations);
        }

        let max_sync_age_ms = match std::env::var("CLOAKPAY_MAX_SYNC_AGE_MS") {
            Ok(v) => v
                .trim()
                .parse::<u64>()
                .map_err(|_| SidecarError::InvalidConfig("CLOAKPAY_MAX_SYNC_AGE_MS".to_string()))?,
            Err(_) => DEFAULT_MAX_SYNC_AGE_MS,
        };

        let request_timeout_ms = match std::env::var("CLOAKPAY_REQUEST_TIMEOUT_MS") {
            Ok(v) => v.trim().parse::<u64>().map_err(|_| {
                SidecarError::InvalidConfig("CLOAKPAY_REQUEST_TIMEOUT_MS".to_string())
            })?,
            Err(_) => DEFAULT_REQUEST_TIMEOUT_MS,
        };

        Ok(Self {
            chain_type: ChainType::Mainnet,
            enforce_mainnet: true,
            allow_insecure_remote_http: false,
            bind_addr,
            wallet_dir,
            indexer_uri,
            birthday,
            merchant_address,
            ufvk,
            bearer_token,
            default_min_confirmations,
            request_timeout: Duration::from_millis(request_timeout_ms.max(100)),
            max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            max_sync_age: Duration::from_millis(max_sync_age_ms.max(1000)),
            health_poll_interval: Duration::from_secs(2),
            info_refresh_interval: Duration::from_secs(10),
        })
    }

    #[must_use]
    pub fn lock_path(&self) -> PathBuf {
        Path::new(&self.wallet_dir).join("cloakpay-sidecar.lock")
    }
}
