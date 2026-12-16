//! Workspace branding: the workspace name and a logo shown in the header, on sign-in pages and
//! on shared pages. The logo lives in blob storage; `workspaces.settings.logo` points to it.

use std::io::Cursor;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Multipart, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use base64::Engine;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::app::AppState;
use crate::audit;
use crate::auth::{CurrentUser, MaybeUser, User, require_admin};
use crate::error::{ApiError, ApiResult};

const MAX_LOGO: usize = 1024 * 1024;

/// PNG, JPEG or WebP by their magic bytes (no SVG: it can carry scripts).
fn logo_type(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if data.starts_with(b"\xFF\xD8\xFF") {
        Some("image/jpeg")
    } else if data.len() > 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUpdate {
    name: Option<String>,
    /// `#rrggbb`, or "" for the built-in colour
    accent_color: Option<String>,
    /// one of [`DATE_FORMATS`]
    date_format: Option<String>,
    /// IANA name used for people without their own time zone; "" = their browser's
    time_zone: Option<String>,
    /// interface language for people without their own (one of [`LANGUAGES`]); "" = their browser's
    default_language: Option<String>,
    default_page_open_mode: Option<String>,
}

/// A page opening preference; an empty profile value inherits the workspace default.
pub fn clean_page_open_mode(mode: &str) -> ApiResult<Option<String>> {
    match mode {
        "" => Ok(None),
        "read" | "edit" => Ok(Some(mode.into())),
        _ => Err(ApiError::bad("page open mode must be read or edit")),
    }
}

/// The languages the interface is available in.
pub const LANGUAGES: &[&str] = &["en", "de", "de-x-sie", "fr", "es", "pt", "it", "nl", "pl", "ja", "zh", "ko", "ar", "he"];

/// A supported language code, `Ok(None)` for "" (the browser decides).
pub fn clean_language(s: &str) -> ApiResult<Option<String>> {
    let s = s.trim().to_ascii_lowercase();
    if s.is_empty() {
        return Ok(None);
    }
    if LANGUAGES.contains(&s.as_str()) { Ok(Some(s)) } else { Err(ApiError::bad_t("language must be one of {known}", &[("known", &LANGUAGES.join(", "))])) }
}

/// How dates are written: the reader's browser locale, or a fixed pattern.
pub const DATE_FORMATS: &[&str] = &["auto", "yyyy-mm-dd", "dd.mm.yyyy", "dd/mm/yyyy", "mm/dd/yyyy", "d mmm yyyy"];

/// `#rrggbb` (lower-cased), or None.
pub fn clean_color(s: &str) -> Option<String> {
    let s = s.trim();
    (s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())).then(|| s.to_ascii_lowercase())
}

/// `PUT /api/admin/workspace` `{name?, accentColor?, dateFormat?, timeZone?}` — renames the
/// workspace and sets its look and date conventions (admins).
pub async fn rename(State(state): State<AppState>, CurrentUser(admin): CurrentUser, Json(req): Json<WorkspaceUpdate>) -> ApiResult<Json<Value>> {
    require_admin(&admin)?;
    let ws = admin.workspace_id;
    let mut changed = serde_json::Map::new();
    if let Some(name) = &req.name {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() || name.chars().count() > 80 {
            return Err(ApiError::bad("the workspace name needs 1 to 80 characters"));
        }
        sqlx::query("UPDATE workspaces SET name = $2 WHERE id = $1").bind(ws).bind(&name).execute(&state.db).await?;
        audit::log(&state, ws, Some(admin.id), "workspace.renamed", None, None, json!({ "name": name })).await;
    }
    if let Some(c) = &req.accent_color {
        let c = if c.trim().is_empty() { String::new() } else { clean_color(c).ok_or_else(|| ApiError::bad("accentColor must look like #1f6feb"))? };
        changed.insert("accentColor".into(), json!(c));
    }
    if let Some(f) = &req.date_format {
        if !DATE_FORMATS.contains(&f.as_str()) {
            return Err(ApiError::bad_t("dateFormat must be one of {known}", &[("known", &DATE_FORMATS.join(", "))]));
        }
        changed.insert("dateFormat".into(), json!(f));
    }
    if let Some(tz) = &req.time_zone {
        let tz = tz.trim();
        if !tz.is_empty() {
            let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)").bind(tz).fetch_one(&state.db).await?;
            if !ok || tz.len() > 64 {
                return Err(ApiError::bad("timeZone must be an IANA time zone name such as Europe/Zurich"));
            }
        }
        changed.insert("timeZone".into(), json!(tz));
    }
    if let Some(l) = &req.default_language {
        changed.insert("defaultLanguage".into(), json!(clean_language(l)?.unwrap_or_default()));
    }
    if let Some(mode) = &req.default_page_open_mode {
        changed.insert("defaultPageOpenMode".into(), json!(clean_page_open_mode(mode)?.unwrap_or_else(|| "edit".into())));
    }
    if !changed.is_empty() {
        sqlx::query("UPDATE workspaces SET settings = settings || $2 WHERE id = $1").bind(ws).bind(Value::Object(changed.clone())).execute(&state.db).await?;
        // search stems words in the workspace's language
        if let Some(l) = changed.get("defaultLanguage").and_then(Value::as_str) {
            state.search.workspace_language_changed(l);
        }
        audit::log(&state, ws, Some(admin.id), "workspace.settings", None, None, Value::Object(changed)).await;
    }
    let mut out = look(&state, ws).await?;
    let name: String = sqlx::query_scalar("SELECT name FROM workspaces WHERE id = $1").bind(ws).fetch_one(&state.db).await?;
    out.insert("name".into(), json!(name));
    Ok(Json(Value::Object(out)))
}

/// Writes a calendar day the way the workspace wants dates written (server-rendered tables and
/// exports; "auto" gives `5 Mar 2026`).
pub fn format_day(format: &str, d: chrono::NaiveDate) -> String {
    let pattern = match format {
        "yyyy-mm-dd" => "%Y-%m-%d",
        "dd.mm.yyyy" => "%d.%m.%Y",
        "dd/mm/yyyy" => "%d/%m/%Y",
        "mm/dd/yyyy" => "%m/%d/%Y",
        _ => "%-d %b %Y",
    };
    d.format(pattern).to_string()
}

/// The workspace's date format (see [`DATE_FORMATS`]).
pub async fn date_format(state: &AppState, ws: Uuid) -> ApiResult<String> {
    let f: Option<String> =
        sqlx::query_scalar("SELECT settings->>'dateFormat' FROM workspaces WHERE id = $1").bind(ws).fetch_optional(&state.db).await?.flatten();
    Ok(f.unwrap_or_else(|| "auto".into()))
}

/// The workspace's look and date conventions as the client applies them (`accentColor`,
/// `dateFormat`, `timeZone`, `defaultLanguage`; unset ones are null).
pub async fn look(state: &AppState, ws: Uuid) -> ApiResult<serde_json::Map<String, Value>> {
    let (color, format, tz, lang, mode): (Option<String>, Option<String>, Option<String>, Option<String>, String) = sqlx::query_as(
        "SELECT NULLIF(settings->>'accentColor', ''), settings->>'dateFormat', NULLIF(settings->>'timeZone', ''), NULLIF(settings->>'defaultLanguage', ''),
                COALESCE(settings->>'defaultPageOpenMode', 'edit') FROM workspaces WHERE id = $1",
    )
    .bind(ws)
    .fetch_optional(&state.db)
    .await?
    .unwrap_or_default();
    let mut out = serde_json::Map::new();
    out.insert("defaultLanguage".into(), json!(lang));
    out.insert("defaultPageOpenMode".into(), json!(if mode == "read" { "read" } else { "edit" }));
    out.insert("accentColor".into(), json!(color));
    out.insert("dateFormat".into(), json!(format.unwrap_or_else(|| "auto".into())));
    out.insert("timeZone".into(), json!(tz));
    Ok(out)
}

/// `POST /api/admin/workspace/logo` (multipart `file`): PNG, JPEG or WebP up to 1 MB.
pub async fn upload_logo(State(state): State<AppState>, CurrentUser(admin): CurrentUser, mut mp: Multipart) -> ApiResult<Json<Value>> {
    require_admin(&admin)?;
    let mut data = None;
    while let Some(field) = mp.next_field().await.map_err(|e| ApiError::bad(format!("multipart: {e}")))? {
        if field.file_name().is_some() {
            data = Some(field.bytes().await.map_err(|_| ApiError::bad("the logo is limited to 1 MB"))?);
            break;
        }
    }
    let data = data.ok_or_else(|| ApiError::bad("no file in request"))?;
    if data.len() > MAX_LOGO {
        return Err(ApiError::bad("the logo is limited to 1 MB"));
    }
    let Some(kind) = logo_type(&data) else {
        return Err(ApiError::bad("use a PNG, JPEG or WebP image"));
    };
    let key = state.blobs.put(&state.db, data).await.map_err(ApiError::Internal)?;
    let logo = json!({ "key": key, "type": kind, "v": chrono::Utc::now().timestamp_millis().to_string() });
    sqlx::query("UPDATE workspaces SET settings = jsonb_set(settings, '{logo}', $2) WHERE id = $1")
        .bind(admin.workspace_id)
        .bind(&logo)
        .execute(&state.db)
        .await?;
    audit::log(&state, admin.workspace_id, Some(admin.id), "workspace.logo", None, None, json!({ "type": kind })).await;
    Ok(Json(json!({ "logoVersion": logo["v"] })))
}

/// `DELETE /api/admin/workspace/logo` — back to the WikiCraft mark.
pub async fn delete_logo(State(state): State<AppState>, CurrentUser(admin): CurrentUser) -> ApiResult<StatusCode> {
    require_admin(&admin)?;
    sqlx::query("UPDATE workspaces SET settings = settings - 'logo' WHERE id = $1").bind(admin.workspace_id).execute(&state.db).await?;
    audit::log(&state, admin.workspace_id, Some(admin.id), "workspace.logo", None, None, json!({ "removed": true })).await;
    Ok(StatusCode::NO_CONTENT)
}

/// The logo version of a workspace (for cache-busting URLs), if it has one.
pub async fn logo_version(state: &AppState, ws: Uuid) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar("SELECT settings->'logo'->>'v' FROM workspaces WHERE id = $1").bind(ws).fetch_optional(&state.db).await?.flatten())
}

async fn logo_data(state: &AppState, user: Option<&User>) -> ApiResult<(&'static str, Bytes)> {
    let row: Option<(Option<String>, Option<String>)> = match user {
        Some(u) => sqlx::query_as("SELECT settings->'logo'->>'key', settings->'logo'->>'type' FROM workspaces WHERE id = $1").bind(u.workspace_id),
        None => sqlx::query_as("SELECT settings->'logo'->>'key', settings->'logo'->>'type' FROM workspaces ORDER BY created_at LIMIT 1"),
    }
    .fetch_optional(&state.db)
    .await?;
    let Some((Some(key), Some(kind))) = row else { return Err(ApiError::NotFound("logo")) };
    // only types we accepted on upload are ever served
    let kind = ["image/png", "image/jpeg", "image/webp"].into_iter().find(|k| *k == kind).ok_or(ApiError::NotFound("logo"))?;
    let data = state.blobs.get(&key).await.map_err(ApiError::Internal)?;
    Ok((kind, data))
}

/// `GET /api/workspace/logo` — the logo image (public: sign-in and shared pages show it too).
pub async fn logo(State(state): State<AppState>, MaybeUser(user): MaybeUser) -> ApiResult<Response> {
    let (kind, data) = logo_data(&state, user.as_ref()).await?;
    Ok(([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "public, max-age=300"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], data).into_response())
}

/// The API's unversioned address redirects to the cacheable versioned one.
pub async fn favicon(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(query): Query<FaviconQuery>) -> ApiResult<Response> {
    if query.v.is_none() {
        let version: Option<String> = match &user {
            Some(u) => logo_version(&state, u.workspace_id).await?,
            None => sqlx::query_scalar("SELECT settings->'logo'->>'v' FROM workspaces ORDER BY created_at LIMIT 1").fetch_optional(&state.db).await?.flatten(),
        };
        return Ok(match version {
            Some(v) if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) => {
                ([(header::CACHE_CONTROL, "no-cache")], Redirect::temporary(&format!("/api/workspace/favicon?v={v}"))).into_response()
            }
            _ => default_favicon(),
        });
    }
    render_favicon(&state, user.as_ref(), "private, max-age=86400").await
}

/// The browser tab loads the workspace image directly, even before the web app starts.
pub async fn favicon_image(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(query): Query<FaviconQuery>) -> ApiResult<Response> {
    render_favicon(&state, user.as_ref(), query.cache_control()).await
}

/// `/favicon.svg` and its older alias `/workspace-favicon.svg` serve the same workspace icon.
pub async fn favicon_svg(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(query): Query<FaviconQuery>) -> ApiResult<Response> {
    let Some(png) = load_favicon_png(&state, user.as_ref()).await? else {
        return Ok(([(header::CONTENT_TYPE, "image/svg+xml"), (header::CACHE_CONTROL, "private, no-cache")], include_str!("../../assets/default-favicon.svg"))
            .into_response());
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(png);
    // Only a server-encoded raster image is embedded, never uploaded SVG markup.
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><image width="64" height="64" href="data:image/png;base64,{encoded}" /></svg>"#
    );
    Ok(([(header::CONTENT_TYPE, "image/svg+xml"), (header::CACHE_CONTROL, query.cache_control()), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], svg)
        .into_response())
}

/// Browsers can request `/favicon.ico` without consulting the HTML icon links.
pub async fn favicon_ico(State(state): State<AppState>, MaybeUser(user): MaybeUser) -> ApiResult<Response> {
    use image::codecs::ico::{IcoEncoder, IcoFrame};
    let Some(png) = load_favicon_png(&state, user.as_ref()).await? else { return Ok(default_favicon()) };
    let frame = IcoFrame::with_encoded(png, 64, 64, image::ExtendedColorType::Rgba8).map_err(anyhow::Error::from)?;
    let mut ico = Vec::new();
    IcoEncoder::new(&mut ico).encode_images(&[frame]).map_err(anyhow::Error::from)?;
    Ok(([(header::CONTENT_TYPE, "image/x-icon"), (header::CACHE_CONTROL, "private, no-cache")], ico).into_response())
}

fn default_favicon() -> Response {
    ([(header::CACHE_CONTROL, "no-cache")], Redirect::temporary("/favicon.svg")).into_response()
}

async fn render_favicon(state: &AppState, user: Option<&User>, cache: &'static str) -> ApiResult<Response> {
    Ok(match load_favicon_png(state, user).await? {
        Some(data) => {
            ([(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, cache), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], data).into_response()
        }
        None => default_favicon(),
    })
}

async fn load_favicon_png(state: &AppState, user: Option<&User>) -> ApiResult<Option<Vec<u8>>> {
    let data = match logo_data(state, user).await {
        Ok((_, data)) => data,
        Err(ApiError::NotFound(_)) => return Ok(None),
        Err(err) => return Err(err),
    };
    // A configured but unreadable logo must not silently turn back into the product mark.
    let png = tokio::task::spawn_blocking(move || favicon_png(&data)).await.map_err(|err| ApiError::Internal(err.into()))?;
    png.map(Some).ok_or(ApiError::NotFound("logo"))
}

#[derive(Deserialize)]
pub struct FaviconQuery {
    v: Option<String>,
}

impl FaviconQuery {
    fn cache_control(&self) -> &'static str {
        if self.v.is_some() { "private, max-age=86400" } else { "private, no-cache" }
    }
}

fn favicon_png(data: &[u8]) -> Option<Vec<u8>> {
    const SIZE: u32 = 64;
    let mut reader = image::ImageReader::new(Cursor::new(data)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(10_000);
    limits.max_image_height = Some(10_000);
    limits.max_alloc = Some(64 << 20);
    reader.limits(limits);
    let logo = reader.decode().ok()?.resize(SIZE, SIZE, image::imageops::FilterType::Lanczos3).into_rgba8();
    let mut icon = image::RgbaImage::new(SIZE, SIZE);
    image::imageops::replace(&mut icon, &logo, i64::from((SIZE - logo.width()) / 2), i64::from((SIZE - logo.height()) / 2));
    let mut out = Cursor::new(Vec::new());
    icon.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_in_each_format() {
        let d = chrono::NaiveDate::from_ymd_opt(2026, 3, 5).unwrap();
        let shown: Vec<String> = DATE_FORMATS.iter().map(|f| format_day(f, d)).collect();
        assert_eq!(shown, ["5 Mar 2026", "2026-03-05", "05.03.2026", "05/03/2026", "03/05/2026", "5 Mar 2026"]);
        assert_eq!(clean_color("#AbCdEf").as_deref(), Some("#abcdef"));
        assert_eq!(clean_color("#abc"), None);
    }
}
