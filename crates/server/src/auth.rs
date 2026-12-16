//! Authentication: password hashing, sessions, API tokens and request extractors.

use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::{HeaderMap, Method, header};
use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::app::AppState;
use crate::error::ApiError;

pub const SESSION_COOKIE: &str = "wc_session";
/// Mutating cookie-authenticated requests must carry this header (CSRF protection: custom
/// headers can't be sent cross-site without a CORS preflight, which we never allow).
pub const CSRF_HEADER: &str = "x-wikicraft";
pub const API_TOKEN_PREFIX: &str = "wct_";

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub email: Option<String>,
    pub name: String,
    pub role: String,
    pub status: String,
    pub avatar_url: Option<String>,
}

impl User {
    pub fn is_admin(&self) -> bool {
        matches!(self.role.as_str(), "owner" | "admin")
    }

    pub fn is_guest(&self) -> bool {
        self.role == "guest"
    }
}

pub const USER_COLUMNS: &str = "id, workspace_id, email, name, role, status, avatar_url";

/// Argon2 uses ~19 MiB and noticeable CPU per hash: bound concurrent hashes (DoS protection).
static HASH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

/// Failed-login throttle (shared by all replicas): per e-mail, 10 failures per 15 minutes.
pub async fn login_allowed(state: &AppState, email: &str) -> bool {
    let failures: Option<i32> = sqlx::query_scalar("SELECT failures FROM login_attempts WHERE email = $1 AND window_start > now() - interval '15 minutes'")
        .bind(email)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    failures.unwrap_or(0) < 10
}

pub async fn record_login_failure(state: &AppState, email: &str) {
    let _ = sqlx::query(
        "INSERT INTO login_attempts (email, failures, window_start) VALUES ($1, 1, now())
         ON CONFLICT (email) DO UPDATE SET failures = CASE WHEN login_attempts.window_start < now() - interval '15 minutes' THEN 1 ELSE login_attempts.failures + 1 END,
                                           window_start = CASE WHEN login_attempts.window_start < now() - interval '15 minutes' THEN now() ELSE login_attempts.window_start END",
    )
    .bind(email)
    .execute(&state.db)
    .await;
}

pub async fn clear_login_failures(state: &AppState, email: &str) {
    let _ = sqlx::query("DELETE FROM login_attempts WHERE email = $1").bind(email).execute(&state.db).await;
}

pub async fn hash_password(password: String) -> anyhow::Result<String> {
    let _slot = HASH_SLOTS.acquire().await?;
    tokio::task::spawn_blocking(move || Argon2::default().hash_password(password.as_bytes()).map(|h| h.to_string()).map_err(|e| anyhow::anyhow!("hash: {e}")))
        .await?
}

pub async fn verify_password(password: String, hash: String) -> bool {
    let Ok(_slot) = HASH_SLOTS.acquire().await else { return false };
    tokio::task::spawn_blocking(move || PasswordHash::new(&hash).map(|h| Argon2::default().verify_password(password.as_bytes(), &h).is_ok()).unwrap_or(false))
        .await
        .unwrap_or(false)
}

pub fn random_token() -> String {
    let mut buf = [0u8; 32];
    rand::fill(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

pub fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

/// Creates a session and returns the `Set-Cookie` header value.
pub async fn create_session(state: &AppState, user_id: Uuid, headers: &HeaderMap) -> Result<String, ApiError> {
    let token = random_token();
    let days = state.config.session_days;
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).map(|s| s.chars().take(300).collect::<String>());
    // shown in the session list only (behind a proxy: the first X-Forwarded-For hop)
    let ip = headers
        .get("x-forwarded-for")
        .or_else(|| headers.get("x-real-ip"))
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().chars().take(64).collect::<String>());
    sqlx::query("INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, ip) VALUES ($1, $2, now() + make_interval(days => $3), $4, $5)")
        .bind(token_hash(&token))
        .bind(user_id)
        .bind(days as i32)
        .bind(ua)
        .bind(ip)
        .execute(&state.db)
        .await?;
    sqlx::query("UPDATE users SET last_login_at = now() WHERE id = $1").bind(user_id).execute(&state.db).await?;
    Ok(session_cookie(&token, days * 86400, state.config.secure_cookies))
}

pub fn session_cookie(token: &str, max_age: i64, secure: bool) -> String {
    format!("{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{}", if secure { "; Secure" } else { "" })
}

pub(crate) fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';')).find_map(|kv| {
        let (k, v) = kv.trim().split_once('=')?;
        (k == name).then_some(v)
    })
}

pub fn session_token(headers: &HeaderMap) -> Option<&str> {
    cookie_value(headers, SESSION_COOKIE)
}

/// Set on requests of people who must set up two-factor authentication before anything else
/// (workspace setting `requireTwoFactor`).
#[derive(Debug, Clone, Copy)]
pub struct MustEnrollTwoFactor;

/// What such a session may still do: see who it is, set up two-factor, sign out.
fn allowed_before_enrollment(method: &Method, path: &str) -> bool {
    let p = path.trim_end_matches('/');
    let p = p.strip_prefix("/api/v1").or_else(|| p.strip_prefix("/api")).unwrap_or(p);
    matches!(p, "/me" | "/features" | "/auth/logout" | "/me/mfa" | "/me/mfa/setup" | "/me/mfa/enable" | "/me/passkeys" | "/me/passkeys/options")
        || (method == Method::GET && matches!(p, "/setup" | "/me/sessions"))
        // These public images are also used by the enrollment screen and its browser tab.
        || ((method == Method::GET || method == Method::HEAD)
            && matches!(p, "/workspace/logo" | "/workspace/favicon" | "/favicon.svg" | "/favicon.png" | "/favicon.ico" | "/workspace-favicon.svg" | "/apple-touch-icon.png" | "/apple-touch-icon-precomposed.png"))
}

async fn user_from_session(state: &AppState, token: &str) -> Result<Option<(User, bool)>, ApiError> {
    type Row = (Uuid, Uuid, Option<String>, String, String, String, Option<String>, bool);
    let row: Option<Row> = sqlx::query_as(
        "SELECT u.id, u.workspace_id, u.email, u.name, u.role, u.status, u.avatar_url,
                u.totp_enabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM passkeys pk WHERE pk.user_id = u.id)
                    AND (COALESCE(w.settings->>'requireTwoFactor', 'off') = 'everyone'
                    OR (COALESCE(w.settings->>'requireTwoFactor', 'off') = 'admins' AND u.role IN ('owner', 'admin'))) AS must_enroll
           FROM sessions s JOIN users u ON u.id = s.user_id JOIN workspaces w ON w.id = u.workspace_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.status = 'active'
            AND ($2 = 0 OR s.last_seen_at > now() - make_interval(mins => $2))",
    )
    .bind(token_hash(token))
    // last_seen_at moves in 5-minute steps, so idle timeouts are accurate to ~5 minutes
    .bind(state.config.session_idle_minutes.min(i32::MAX as u64) as i32)
    .fetch_optional(&state.db)
    .await?;
    let user = row.map(|(id, workspace_id, email, name, role, status, avatar_url, must_enroll)| {
        (User { id, workspace_id, email, name, role, status, avatar_url }, must_enroll)
    });
    if user.is_some() {
        // sliding activity timestamp (cheap, best effort)
        let _ = sqlx::query("UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1 AND last_seen_at < now() - interval '5 minutes'")
            .bind(token_hash(token))
            .execute(&state.db)
            .await;
    }
    Ok(user)
}

/// What the API token of a request may do (in the request extensions for token requests).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenScope {
    Read,
    Write,
}

/// Marks a request whose caller enforces the token scope itself (the MCP server: one POST
/// carries read and write tools alike).
#[derive(Debug, Clone, Copy)]
pub struct ScopeCheckedByCaller;

/// POST endpoints that only read (conversions, questions), open to read-only tokens.
fn reads_only(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    p.ends_with("/markdown") || p.ends_with("/ai/ask") || p.ends_with("/retrieve")
}

async fn user_from_api_token(state: &AppState, token: &str) -> Result<Option<(User, TokenScope)>, ApiError> {
    let row: Option<(Uuid, Uuid, Option<String>, String, String, String, Option<String>, String)> = sqlx::query_as(
        "SELECT u.id, u.workspace_id, u.email, u.name, u.role, u.status, u.avatar_url, t.scope FROM api_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = $1 AND (t.expires_at IS NULL OR t.expires_at > now()) AND u.status = 'active'",
    )
    .bind(token_hash(token))
    .fetch_optional(&state.db)
    .await?;
    let Some((id, workspace_id, email, name, role, status, avatar_url, scope)) = row else { return Ok(None) };
    let _ = sqlx::query("UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1").bind(token_hash(token)).execute(&state.db).await;
    let user = User { id, workspace_id, email, name, role, status, avatar_url };
    Ok(Some((user, if scope == "read" { TokenScope::Read } else { TokenScope::Write })))
}

/// The authenticated user, if any. Never fails for anonymous requests.
#[derive(Debug, Clone)]
pub struct MaybeUser(pub Option<User>);

/// The authenticated user; rejects anonymous requests with 401.
#[derive(Debug, Clone)]
pub struct CurrentUser(pub User);

/// The signed-in person through their browser session, not an API token: for managing sign-in
/// methods (second factors, passkeys), which a leaked token must not be able to change.
#[derive(Debug, Clone)]
pub struct SessionUser(pub User);

impl FromRequestParts<AppState> for SessionUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let CurrentUser(user) = CurrentUser::from_request_parts(parts, state).await?;
        if parts.extensions.get::<TokenScope>().is_some() {
            return Err(ApiError::Denied("sign-in methods are managed in the browser, not with an API token".into()));
        }
        Ok(SessionUser(user))
    }
}

/// How long after signing in sensitive account changes need no password.
pub const RECENT_SIGN_IN_MINUTES: i32 = 15;

/// For changes to sign-in methods: the request's session must belong to `user` and be younger
/// than [`RECENT_SIGN_IN_MINUTES`], or `password` must be theirs (wrong passwords count against
/// a per-user limit).
pub async fn confirm_recent(state: &AppState, user: &User, headers: &HeaderMap, password: Option<&str>) -> Result<(), ApiError> {
    if let Some(t) = session_token(headers) {
        let recent: Option<bool> = sqlx::query_scalar(
            "SELECT created_at > now() - make_interval(mins => $3) FROM sessions WHERE token_hash = $1 AND user_id = $2 AND expires_at > now()",
        )
        .bind(token_hash(t))
        .bind(user.id)
        .bind(RECENT_SIGN_IN_MINUTES)
        .fetch_optional(&state.db)
        .await?;
        if recent == Some(true) {
            return Ok(());
        }
    }
    let Some(password) = password.filter(|p| !p.is_empty()) else {
        return Err(ApiError::Denied("confirm with your password (or sign in again)".into()));
    };
    let key = format!("confirm:{}", user.id);
    if !login_allowed(state, &key).await {
        return Err(ApiError::bad("too many wrong passwords, try again in 15 minutes"));
    }
    let hash: Option<String> = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1").bind(user.id).fetch_one(&state.db).await?;
    let ok = match hash {
        Some(h) => verify_password(password.to_string(), h).await,
        None => false,
    };
    if ok {
        clear_login_failures(state, &key).await;
        Ok(())
    } else {
        record_login_failure(state, &key).await;
        Err(ApiError::Denied("that password isn't right".into()))
    }
}

impl FromRequestParts<AppState> for MaybeUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        if let Some(cached) = parts.extensions.get::<MaybeUser>() {
            return Ok(cached.clone());
        }
        // API token (Authorization: Bearer wct_...) — no CSRF concerns
        if let Some(auth) = parts.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
            && let Some(tok) = auth.strip_prefix("Bearer ").map(str::trim)
        {
            let Some((user, scope)) = user_from_api_token(state, tok).await? else {
                return Err(ApiError::Unauthorized);
            };
            if scope == TokenScope::Read
                && is_mutating(&parts.method)
                && parts.extensions.get::<ScopeCheckedByCaller>().is_none()
                && !reads_only(parts.uri.path())
            {
                return Err(ApiError::Denied("this API token is read-only".into()));
            }
            parts.extensions.insert(scope);
            let mu = MaybeUser(Some(user));
            parts.extensions.insert(mu.clone());
            return Ok(mu);
        }
        let user = match session_token(&parts.headers) {
            Some(tok) => user_from_session(state, tok).await?,
            None => None,
        };
        if user.is_some() && is_mutating(&parts.method) && parts.headers.get(CSRF_HEADER).is_none() && !is_websocket(&parts.headers) {
            return Err(ApiError::BadRequest(format!("missing {CSRF_HEADER} header")));
        }
        let user = match user {
            Some((u, true)) => {
                if !allowed_before_enrollment(&parts.method, parts.uri.path()) {
                    return Err(ApiError::Denied("two-factor authentication is required on this wiki: set it up first".into()));
                }
                parts.extensions.insert(MustEnrollTwoFactor);
                Some(u)
            }
            Some((u, false)) => Some(u),
            None => None,
        };
        let mu = MaybeUser(user);
        parts.extensions.insert(mu.clone());
        Ok(mu)
    }
}

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        match MaybeUser::from_request_parts(parts, state).await?.0 {
            Some(u) => Ok(CurrentUser(u)),
            None => Err(ApiError::Unauthorized),
        }
    }
}

fn is_mutating(m: &Method) -> bool {
    !matches!(*m, Method::GET | Method::HEAD | Method::OPTIONS)
}

fn is_websocket(h: &HeaderMap) -> bool {
    h.get(header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

/// Requires a workspace admin.
pub fn require_admin(user: &User) -> Result<(), ApiError> {
    if user.is_admin() { Ok(()) } else { Err(ApiError::Forbidden) }
}
