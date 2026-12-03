#![forbid(unsafe_code)]

use std::process::ExitCode;

use tokio::net::TcpListener;
use tracing::{error, info};

use cloakpay_zcash_sidecar::error::{SidecarError, format_error_chain};
use cloakpay_zcash_sidecar::http::build_router;
use cloakpay_zcash_sidecar::secrets::SidecarServiceConfig;
use cloakpay_zcash_sidecar::service::SidecarService;

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // Never allow secrets or viewing keys via process CLI arguments.
    if std::env::args_os().nth(1).is_some() {
        error!("{}", SidecarError::CliSecretsForbidden);
        return ExitCode::FAILURE;
    }

    let config = match SidecarServiceConfig::from_env_mainnet() {
        Ok(cfg) => cfg,
        Err(err) => {
            let msg = format_error_chain(&err, &[]);
            error!("configuration error: {msg}");
            return ExitCode::FAILURE;
        }
    };

    let wallet_dir_redacted = config.wallet_dir.to_string_lossy().into_owned();
    let secrets = [
        config.ufvk.expose().to_string(),
        config.bearer_token.expose().to_string(),
        config.merchant_address.clone(),
        wallet_dir_redacted,
    ];
    let secret_refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    let bind_addr = config.bind_addr.clone();

    let service = match SidecarService::start_mainnet(config).await {
        Ok(svc) => svc,
        Err(err) => {
            let msg = format_error_chain(&err, &secret_refs);
            error!("startup failed closed: {msg}");
            return ExitCode::FAILURE;
        }
    };

    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(err) => {
            error!("failed to bind {bind_addr}: {err}");
            let _ = service.shutdown().await;
            return ExitCode::FAILURE;
        }
    };

    info!("CloakPay Zcash Mainnet watch-only sidecar listening on {bind_addr}");

    let router = build_router(service.clone());
    if let Err(err) = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        let msg = format_error_chain(&err, &secret_refs);
        error!("HTTP server exited with error: {msg}");
    }

    info!("Shutting down sync engine and flushing wallet state...");
    if let Err(err) = service.shutdown().await {
        let msg = format_error_chain(&err, &secret_refs);
        error!("graceful shutdown error: {msg}");
        return ExitCode::FAILURE;
    }

    info!("CloakPay sidecar shutdown complete.");
    ExitCode::SUCCESS
}
