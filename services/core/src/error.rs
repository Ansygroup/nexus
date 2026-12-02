//! RFC 9457 problem responses with stable codes (03_CORE_API.md "Errors").
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub detail: String,
    pub retry_after: Option<u64>,
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, detail: impl Into<String>) -> Self {
        ApiError { status, code, detail: detail.into(), retry_after: None }
    }
    pub fn bad(code: &'static str, d: impl Into<String>) -> Self { Self::new(StatusCode::BAD_REQUEST, code, d) }
    pub fn unauth(code: &'static str, d: impl Into<String>) -> Self { Self::new(StatusCode::UNAUTHORIZED, code, d) }
    pub fn forbidden(code: &'static str, d: impl Into<String>) -> Self { Self::new(StatusCode::FORBIDDEN, code, d) }
    pub fn not_found() -> Self { Self::new(StatusCode::NOT_FOUND, "NOT_FOUND", "not found") }
    pub fn conflict(code: &'static str, d: impl Into<String>) -> Self { Self::new(StatusCode::CONFLICT, code, d) }
    pub fn unprocessable(code: &'static str, d: impl Into<String>) -> Self { Self::new(StatusCode::UNPROCESSABLE_ENTITY, code, d) }

    pub fn body(&self) -> serde_json::Value {
        json!({
            "type": format!("https://nexus.local/problems/{}", self.code.to_lowercase()),
            "title": self.code,
            "status": self.status.as_u16(),
            "detail": self.detail,
            "code": self.code,
        })
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = (self.status, axum::Json(self.body())).into_response();
        r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/problem+json"));
        if let Some(s) = self.retry_after {
            r.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(s));
        }
        r
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        let msg = match &e {
            sqlx::Error::Database(d) => d.message().to_string(),
            sqlx::Error::RowNotFound => return ApiError::not_found(),
            other => other.to_string(),
        };
        if msg.contains("illegal task transition") {
            ApiError::conflict("ILLEGAL_TRANSITION", msg)
        } else if msg.contains("provider cannot verify") {
            ApiError::forbidden("SELF_VERIFICATION", msg)
        } else if msg.contains("would go negative") {
            ApiError::forbidden("BUDGET_EXCEEDED", "insufficient sandbox credits")
        } else if msg.contains("state_version must increment") {
            ApiError::new(StatusCode::PRECONDITION_FAILED, "STALE_STATE_VERSION", msg)
        } else if msg.contains("append-only") {
            ApiError::forbidden("APPEND_ONLY", msg)
        } else if msg.contains("duplicate key") {
            ApiError::conflict("DUPLICATE", "already exists")
        } else if matches!(&e, sqlx::Error::Database(d) if matches!(d.code().as_deref(), Some("40001") | Some("40P01") | Some("55P03"))) {
            // Serialization failure (40001), deadlock (40P01) or lock timeout (55P03) under a racing writer is
            // a conflict by nature, never an internal error: the loser of the race hears 409, not 500.
            ApiError::conflict("CONCURRENT_UPDATE", "a racing write won; retry the request")
        } else {
            // Never echo request bodies or key material; the DB message is enough for local debugging.
            eprintln!("db error: {}", msg);
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL", "internal error")
        }
    }
}
