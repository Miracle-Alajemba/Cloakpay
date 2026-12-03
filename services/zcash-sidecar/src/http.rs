#![forbid(unsafe_code)]

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Serialize;

use crate::error::sanitize_error_message;
use crate::secrets::SidecarServiceConfig;
use crate::service::{
    HealthResponse, ServiceApiError, SidecarService, VerifyTransferRequest, VerifyTransferResponse,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Backend abstraction exercised by the Axum HTTP layer (`/v1/health` and `/v1/verify-transfer`).
pub trait SidecarHttpBackend: Send + Sync + 'static {
    fn config(&self) -> &SidecarServiceConfig;
    fn health_snapshot(&self) -> BoxFuture<'_, HealthResponse>;
    fn verify_transfer(
        &self,
        req: VerifyTransferRequest,
    ) -> BoxFuture<'_, Result<VerifyTransferResponse, ServiceApiError>>;
}

impl SidecarHttpBackend for SidecarService {
    fn config(&self) -> &SidecarServiceConfig {
        SidecarService::config(self)
    }

    fn health_snapshot(&self) -> BoxFuture<'_, HealthResponse> {
        Box::pin(SidecarService::health_snapshot(self))
    }

    fn verify_transfer(
        &self,
        req: VerifyTransferRequest,
    ) -> BoxFuture<'_, Result<VerifyTransferResponse, ServiceApiError>> {
        Box::pin(SidecarService::verify_transfer(self, req))
    }
}

#[derive(Debug, Serialize)]
struct SanitizedHttpError {
    error: &'static str,
    message: String,
}

#[derive(Clone)]
pub struct HttpAppState {
    pub backend: Arc<dyn SidecarHttpBackend>,
}

/// Builds the authenticated Axum router exposing `/v1/health` and `/v1/verify-transfer`
/// matching `packages/cloakpay-express/src/sidecar-client.mjs`.
pub fn build_router(service: Arc<SidecarService>) -> Router {
    build_router_with_backend(service)
}

/// Builds the authenticated Axum router for any [`SidecarHttpBackend`] implementation.
pub fn build_router_with_backend(backend: Arc<dyn SidecarHttpBackend>) -> Router {
    let max_req_bytes = backend.config().max_request_bytes;
    let state = HttpAppState { backend };

    Router::new()
        .route("/v1/health", get(handle_health))
        .route("/v1/verify-transfer", post(handle_verify_transfer))
        .fallback(handle_not_found)
        .layer(DefaultBodyLimit::max(max_req_bytes))
        .with_state(state)
}

fn json_response_bounded(
    status: StatusCode,
    payload: &impl Serialize,
    max_response_bytes: usize,
) -> Response {
    let encoded = match serde_json::to_vec(payload) {
        Ok(bytes) => bytes,
        Err(_) => {
            return sanitized_error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "serialization_error",
                "Failed to serialize response payload.",
            );
        }
    };
    if encoded.len() > max_response_bytes {
        return sanitized_error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "response_too_large",
            "Sidecar response exceeded configured byte limit.",
        );
    }

    let mut resp = Response::new(axum::body::Body::from(encoded));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn sanitized_error_response(status: StatusCode, error: &'static str, message: &str) -> Response {
    let body = serde_json::to_vec(&SanitizedHttpError {
        error,
        message: message.to_string(),
    })
    .unwrap_or_else(|_| b"{\"error\":\"internal_error\",\"message\":\"error\"}".to_vec());

    let mut resp = Response::new(axum::body::Body::from(body));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn authenticate(headers: &HeaderMap, state: &HttpAppState) -> Result<(), Response> {
    let raw_auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if state
        .backend
        .config()
        .bearer_token
        .verify_authorization_header(raw_auth)
    {
        Ok(())
    } else {
        Err(sanitized_error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Missing or invalid bearer token.",
        ))
    }
}

async fn handle_health(State(state): State<HttpAppState>, headers: HeaderMap) -> Response {
    if let Err(resp) = authenticate(&headers, &state) {
        return resp;
    }

    let timeout = state.backend.config().request_timeout;
    let max_resp = state.backend.config().max_response_bytes;

    match tokio::time::timeout(timeout, state.backend.health_snapshot()).await {
        Ok(snapshot) => json_response_bounded(StatusCode::OK, &snapshot, max_resp),
        Err(_) => sanitized_error_response(
            StatusCode::GATEWAY_TIMEOUT,
            "request_timeout",
            "Sidecar health check timed out.",
        ),
    }
}

async fn handle_verify_transfer(
    State(state): State<HttpAppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authenticate(&headers, &state) {
        return resp;
    }

    let max_req = state.backend.config().max_request_bytes;
    if body.len() > max_req {
        return sanitized_error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Request body exceeded maximum allowed byte limit.",
        );
    }

    let mut content_types = headers.get_all(header::CONTENT_TYPE).iter();
    let (Some(raw_content_type), None) = (content_types.next(), content_types.next()) else {
        return sanitized_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json.",
        );
    };
    let Ok(content_type) = raw_content_type.to_str() else {
        return sanitized_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json.",
        );
    };
    let media = content_type.split(';').next().unwrap_or("").trim();
    if !media.eq_ignore_ascii_case("application/json") {
        return sanitized_error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Content-Type must be application/json.",
        );
    }

    let req: VerifyTransferRequest = match serde_json::from_slice(&body) {
        Ok(parsed) => parsed,
        Err(_) => {
            return sanitized_error_response(
                StatusCode::BAD_REQUEST,
                "malformed_json",
                "Request body must be valid JSON matching the verify-transfer schema.",
            );
        }
    };

    let timeout = state.backend.config().request_timeout;
    let max_resp = state.backend.config().max_response_bytes;
    let secrets = [
        state.backend.config().ufvk.expose(),
        state.backend.config().bearer_token.expose(),
    ];

    match tokio::time::timeout(timeout, state.backend.verify_transfer(req)).await {
        Ok(Ok(verified)) => json_response_bounded(StatusCode::OK, &verified, max_resp),
        Ok(Err(api_err)) => sanitized_error_response(
            api_err.status,
            api_err.code,
            &sanitize_error_message(&api_err.message, &secrets),
        ),
        Err(_) => sanitized_error_response(
            StatusCode::GATEWAY_TIMEOUT,
            "request_timeout",
            "Sidecar transfer verification timed out.",
        ),
    }
}

async fn handle_not_found() -> impl IntoResponse {
    sanitized_error_response(
        StatusCode::NOT_FOUND,
        "not_found",
        "Unknown sidecar endpoint.",
    )
}
