#![forbid(unsafe_code)]

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};

use crate::error::SidecarError;

pub const WALLET_LOCK_FILENAME: &str = "cloakpay-sidecar.lock";

/// Exclusive non-blocking OS file lock held for the lifetime of a sidecar wallet writer.
#[derive(Debug)]
pub struct WalletDirLock {
    _file: File,
    lock_path: PathBuf,
}

impl WalletDirLock {
    /// Creates `wallet_dir` if absent and acquires an exclusive advisory file lock (`try_lock`).
    /// Fails closed with [`SidecarError::WalletLockContention`] if another writer holds the lock.
    pub fn acquire(wallet_dir: &Path) -> Result<Self, SidecarError> {
        std::fs::create_dir_all(wallet_dir)?;
        let lock_path = wallet_dir.join(WALLET_LOCK_FILENAME);
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&lock_path)?;

        match file.try_lock() {
            Ok(()) => Ok(Self {
                _file: file,
                lock_path,
            }),
            Err(TryLockError::WouldBlock) => Err(SidecarError::WalletLockContention),
            Err(TryLockError::Error(io_err)) => Err(SidecarError::Io(io_err)),
        }
    }

    #[must_use]
    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }
}
