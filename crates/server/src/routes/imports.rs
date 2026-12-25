use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;

use axum::Json;
use axum::extract::{Multipart, Path, State};
use axum::http::StatusCode;
use bytes::Bytes;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;
use wikicraft_doc_model::{Node, markdown, nodes};

use crate::app::{AppState, new_id};
use crate::auth::{CurrentUser, User, require_admin};
use crate::authz::{Perm, Principal, Role};
use crate::error::{ApiError, ApiResult};
use crate::importer::{self, ImportOptions};
use crate::routes::pages::{NewPage, insert_page};
use crate::routes::spaces::load_space_with_access;

/// Streams the uploaded file field to disk. Returns (path, other text fields).
pub(crate) async fn receive_upload(state: &AppState, mp: &mut Multipart) -> ApiResult<(PathBuf, HashMap<String, String>, Option<String>)> {
    let mut fields = HashMap::new();
    let mut path = None;
    let mut filename = None;
    while let Some(mut field) = mp.next_field().await.map_err(|e| ApiError::bad(format!("multipart: {e}")))? {
        let name = field.name().unwrap_or("").to_string();
        if field.file_name().is_some() && path.is_none() {
            filename = field.file_name().map(String::from);
            let p = state.config.upload_dir().join(format!("{}.upload", new_id()));
            let mut f = tokio::fs::File::create(&p).await.map_err(|e| ApiError::Internal(e.into()))?;
            let mut total: u64 = 0;
            let max = state.config.max_upload_mb * 1024 * 1024;
            while let Some(chunk) = field.chunk().await.map_err(|e| ApiError::bad_t("upload failed: {error}", &[("error", &e)]))? {
                total += chunk.len() as u64;
                if total > max {
                    drop(f);
                    let _ = tokio::fs::remove_file(&p).await;
                    return Err(ApiError::TooLarge);
                }
                f.write_all(&chunk).await.map_err(|e| ApiError::Internal(e.into()))?;
            }
            f.flush().await.map_err(|e| ApiError::Internal(e.into()))?;
            path = Some(p);
        } else {
            let v = field.text().await.map_err(|e| ApiError::bad(format!("multipart: {e}")))?;
            fields.insert(name, v);
        }
    }
    let path = path.ok_or(ApiError::bad("no file uploaded"))?;
    Ok((path, fields, filename))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct JobRow {
    id: Uuid,
    kind: String,
    status: String,
    progress: Value,
    result: Option<Value>,
    error: Option<String>,
    created_at: chrono::DateTime<chrono::Utc>,
    started_at: Option<chrono::DateTime<chrono::Utc>>,
    finished_at: Option<chrono::DateTime<chrono::Utc>>,
    /// a running job was asked to stop and will at its next progress update
    cancelling: bool,
    /// how many times it ran (retries count)
    attempts: i32,
    /// failed or cancelled, and what it needs to run again is still there
    retryable: bool,
}

const JOB_COLUMNS: &str = "id, kind, status, progress, error, created_at, started_at, finished_at, cancel_requested AND status = 'running' AS cancelling, attempts,
    status IN ('failed', 'cancelled') AND (kind = 'export.space' OR (kind IN ('import.confluence', 'import.backup') AND COALESCE(input ? 'upload', false))) AS retryable";

/// Jobs that can be retried, and whether they need their upload for it.
const RETRYABLE: &[(&str, bool)] = &[("import.confluence", true), ("import.backup", true), ("export.space", false)];

/// `POST /api/imports/confluence` (multipart: `file`, optional `options` JSON) → job.
pub async fn upload_confluence(State(state): State<AppState>, CurrentUser(user): CurrentUser, mut mp: Multipart) -> ApiResult<(StatusCode, Json<Value>)> {
    require_admin(&user)?;
    let (path, fields, _) = receive_upload(&state, &mut mp).await?;
    let opts: ImportOptions = match fields.get("options") {
        Some(o) if !o.trim().is_empty() => serde_json::from_str(o)?,
        _ => ImportOptions::default(),
    };
    let job = start_confluence_import(&state, &user, path, opts).await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "jobId": job }))))
}

/// Stores the upload in the blob store and queues the job; any replica's worker picks it up.
pub async fn start_confluence_import(state: &AppState, user: &User, path: PathBuf, opts: ImportOptions) -> ApiResult<Uuid> {
    let job = new_id();
    let key = format!("uploads/{job}.zip");
    let stored = state.blobs.put_file(&key, &path).await;
    let _ = tokio::fs::remove_file(&path).await;
    stored.map_err(ApiError::Internal)?;
    sqlx::query("INSERT INTO jobs (id, workspace_id, kind, created_by, progress, input) VALUES ($1, $2, 'import.confluence', $3, $4, $5)")
        .bind(job)
        .bind(user.workspace_id)
        .bind(user.id)
        .bind(json!({"phase": "queued"}))
        .bind(json!({"upload": key, "options": opts}))
        .execute(&state.db)
        .await?;
    Ok(job)
}

/// `POST /api/imports/confluence/analyze` — dry run, nothing is written.
pub async fn analyze_confluence(State(state): State<AppState>, CurrentUser(user): CurrentUser, mut mp: Multipart) -> ApiResult<Json<Value>> {
    require_admin(&user)?;
    let (path, _, _) = receive_upload(&state, &mut mp).await?;
    Ok(Json(analyze_file(&state, &user, path).await?))
}

/// The dry-run report of a Confluence export on disk (removed afterwards), with the spaces an
/// earlier import brought in already.
pub async fn analyze_file(state: &AppState, user: &User, path: PathBuf) -> ApiResult<Value> {
    let p = path.clone();
    let res = tokio::task::spawn_blocking(move || importer::analyze(&p)).await.map_err(|e| ApiError::Internal(e.into()))?;
    let _ = tokio::fs::remove_file(&path).await;
    let mut report = res.map_err(|e| ApiError::bad_t("could not read export: {error}", &[("error", &format!("{e:#}"))]))?;
    // spaces imported before: an update import can bring them up to date instead of duplicating them
    if let Some(spaces) = report["spaces"].as_array_mut() {
        for s in spaces {
            let source_id = s["sourceId"].as_str().unwrap_or_default().to_string();
            let earlier: Option<(Uuid, String, String)> = sqlx::query_as(
                "SELECT s.id, s.key, s.name FROM import_mappings m JOIN spaces s ON s.id = m.target_id
                  WHERE m.workspace_id = $1 AND m.source = 'confluence' AND m.source_type = 'space' AND m.source_id = $2",
            )
            .bind(user.workspace_id)
            .bind(&source_id)
            .fetch_optional(&state.db)
            .await?;
            s["earlierImport"] = earlier.map(|(id, key, name)| json!({"spaceId": id, "key": key, "name": name})).unwrap_or(Value::Null);
        }
    }
    Ok(report)
}

pub async fn list_jobs(State(state): State<AppState>, CurrentUser(user): CurrentUser) -> ApiResult<Json<Vec<JobRow>>> {
    require_admin(&user)?;
    Ok(Json(
        sqlx::query_as::<_, JobRow>(sqlx::AssertSqlSafe(format!(
            "SELECT {JOB_COLUMNS}, NULL::jsonb AS result FROM jobs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 100"
        )))
        .bind(user.workspace_id)
        .fetch_all(&state.db)
        .await?,
    ))
}

async fn load_job(state: &AppState, user: &User, id: Uuid) -> ApiResult<JobRow> {
    sqlx::query_as::<_, JobRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {JOB_COLUMNS}, result FROM jobs WHERE id = $1 AND workspace_id = $2 AND (created_by = $3 OR $4)"
    )))
    .bind(id)
    .bind(user.workspace_id)
    .bind(user.id)
    .bind(user.is_admin())
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound("job"))
}

pub async fn get_job(State(state): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<Uuid>) -> ApiResult<Json<JobRow>> {
    Ok(Json(load_job(&state, &user, id).await?))
}

/// `POST /api/jobs/{id}/cancel`: a queued job stops at once, a running one at its next progress
/// update (cleaning up as on a failure: a restore removes its half-restored space).
pub async fn cancel_job(State(state): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<Uuid>) -> ApiResult<Json<JobRow>> {
    let job = load_job(&state, &user, id).await?;
    if !matches!(job.status.as_str(), "queued" | "running") {
        return Err(ApiError::Conflict("this job has already finished".into()));
    }
    let stopped = sqlx::query(
        "UPDATE jobs SET status = 'cancelled', error = 'cancelled', finished_at = now(), cancel_requested = true WHERE id = $1 AND status = 'queued'",
    )
    .bind(id)
    .execute(&state.db)
    .await?
    .rows_affected();
    if stopped == 0 {
        // it started meanwhile (or was running): it stops at its next progress update
        sqlx::query("UPDATE jobs SET cancel_requested = true WHERE id = $1 AND status = 'running'").bind(id).execute(&state.db).await?;
    }
    crate::audit::log(&state, user.workspace_id, Some(user.id), "job.cancelled", Some("job"), Some(id), json!({"kind": job.kind})).await;
    Ok(Json(load_job(&state, &user, id).await?))
}

/// `POST /api/jobs/{id}/retry`: runs a failed or cancelled job again. A Confluence import runs
/// as an update of what the earlier attempt imported, so it carries on instead of duplicating.
pub async fn retry_job(State(state): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<Uuid>) -> ApiResult<(StatusCode, Json<JobRow>)> {
    let job = load_job(&state, &user, id).await?;
    if !matches!(job.status.as_str(), "failed" | "cancelled") {
        return Err(ApiError::Conflict("only failed or cancelled jobs can be retried".into()));
    }
    let Some(&(_, needs_upload)) = RETRYABLE.iter().find(|(k, _)| *k == job.kind) else {
        return Err(ApiError::bad("this kind of job can't be retried"));
    };
    if job.kind.starts_with("import.") {
        require_admin(&user)?;
    }
    let mut input: Value = sqlx::query_scalar("SELECT input FROM jobs WHERE id = $1").bind(id).fetch_one(&state.db).await?;
    if needs_upload && input.get("upload").and_then(Value::as_str).is_none() {
        return Err(ApiError::conflict_t(
            "the uploaded file is gone (it is kept {days} days after a failure); upload it again",
            &[("days", &crate::jobs::RETRY_UPLOAD_DAYS)],
        ));
    }
    if job.kind == "import.confluence"
        && let Some(o) = input.as_object_mut()
    {
        let opts = o.entry("options").or_insert_with(|| json!({}));
        if let Some(opts) = opts.as_object_mut() {
            opts.insert("update".into(), Value::Bool(true));
        }
    }
    let n = sqlx::query(
        "UPDATE jobs SET status = 'queued', error = NULL, result = NULL, progress = '{}', started_at = NULL, finished_at = NULL, heartbeat_at = NULL,
                cancel_requested = false, attempts = attempts + 1, input = $2
         WHERE id = $1 AND status IN ('failed', 'cancelled')",
    )
    .bind(id)
    .bind(&input)
    .execute(&state.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(ApiError::Conflict("the job changed meanwhile".into()));
    }
    crate::audit::log(&state, user.workspace_id, Some(user.id), "job.retried", Some("job"), Some(id), json!({"kind": job.kind})).await;
    Ok((StatusCode::ACCEPTED, Json(load_job(&state, &user, id).await?)))
}

/// `POST /api/imports/markdown` (multipart: `spaceKey`, optional `parentId`, one `.md` file or a
/// `.zip` of Markdown files/folders with images). Folders become pages; `index.md`/`README.md`
/// inside a folder becomes that folder's page content. Relative images become attachments.
pub async fn upload_markdown(State(state): State<AppState>, CurrentUser(user): CurrentUser, mut mp: Multipart) -> ApiResult<(StatusCode, Json<Value>)> {
    let (path, fields, filename) = receive_upload(&state, &mut mp).await?;
    let res = import_markdown(&state, &user, &path, &fields, filename.as_deref().unwrap_or("import.md")).await;
    let _ = tokio::fs::remove_file(&path).await;
    res.map(|v| (StatusCode::CREATED, Json(v)))
}

/// Markdown imports hold their files in memory: at most two at a time.
static MARKDOWN_IMPORTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

async fn import_markdown(state: &AppState, user: &User, path: &std::path::Path, fields: &HashMap<String, String>, filename: &str) -> ApiResult<Value> {
    let _slot = MARKDOWN_IMPORTS.acquire().await.map_err(|e| ApiError::Internal(e.into()))?;
    let p = Principal::load(state, Some(user.clone())).await?;
    let key = fields.get("spaceKey").ok_or(ApiError::bad("spaceKey is required"))?;
    let (space, a) = load_space_with_access(state, &p, key).await?;
    if a.role < Role::Editor || !a.perms.has(Perm::AddPages) {
        return Err(ApiError::Forbidden);
    }
    let root_parent: Option<Uuid> = fields.get("parentId").and_then(|s| s.parse().ok());
    if let Some(par) = root_parent {
        let (_, ps) = crate::authz::require_page(state, &p, par, crate::authz::Need::Edit).await?;
        if ps != space.id {
            return Err(ApiError::bad("parentId belongs to another space"));
        }
    }
    // collect files: name → bytes
    let mut files: Vec<(String, Bytes)> = Vec::new();
    if filename.to_lowercase().ends_with(".zip") {
        let p = path.to_path_buf();
        let max_entry = state.config.import_max_file_mb.saturating_mul(1024 * 1024);
        let max_total = state.config.import_max_total_mb.saturating_mul(1024 * 1024);
        files = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<(String, Bytes)>> {
            let mut zip = zip::ZipArchive::new(std::fs::File::open(&p)?)?;
            const MAX_FILES: usize = 5_000;
            let mut out = Vec::new();
            let mut total = 0u64;
            if zip.len() > MAX_FILES * 4 {
                anyhow::bail!("too many entries in zip");
            }
            let mut nested: Vec<Vec<u8>> = Vec::new();
            for i in 0..zip.len() {
                let f = zip.by_index(i)?;
                if f.is_dir() {
                    continue;
                }
                let Some(name) = f.enclosed_name().map(|n| n.to_string_lossy().replace('\\', "/")) else { continue };
                if name.starts_with("__MACOSX") || name.split('/').any(|s| s.starts_with('.')) {
                    continue;
                }
                if out.len() >= MAX_FILES {
                    anyhow::bail!("more than {MAX_FILES} files");
                }
                // never trust declared sizes (zip bombs): count the bytes actually read
                let mut buf = Vec::new();
                // (a zip inside is unpacked below: only the total applies to it)
                let is_zip = name.to_lowercase().ends_with(".zip") && !name.contains('/');
                let max_entry = if is_zip { max_total - total } else { max_entry };
                let read = f.take(max_entry.saturating_add(1)).read_to_end(&mut buf)? as u64;
                if read > max_entry && !is_zip {
                    anyhow::bail!("{name} is larger than {} MB", max_entry / 1024 / 1024);
                }
                total += read;
                if total > max_total {
                    anyhow::bail!("zip content larger than {} MB", max_total / 1024 / 1024);
                }
                if is_zip {
                    nested.push(buf);
                    continue;
                }
                out.push((name, Bytes::from(buf)));
            }
            // one level of nesting (Notion: "Export-<id>.zip" inside the download)
            if out.is_empty() {
                for inner in nested {
                    let mut z = zip::ZipArchive::new(std::io::Cursor::new(inner))?;
                    for i in 0..z.len() {
                        let f = z.by_index(i)?;
                        if f.is_dir() {
                            continue;
                        }
                        let Some(name) = f.enclosed_name().map(|n| n.to_string_lossy().replace('\\', "/")) else { continue };
                        if name.starts_with("__MACOSX") || name.split('/').any(|s| s.starts_with('.')) {
                            continue;
                        }
                        if out.len() >= MAX_FILES {
                            anyhow::bail!("more than {MAX_FILES} files");
                        }
                        let mut buf = Vec::new();
                        let read = f.take(max_entry.saturating_add(1)).read_to_end(&mut buf)? as u64;
                        if read > max_entry {
                            anyhow::bail!("{name} is larger than {} MB", max_entry / 1024 / 1024);
                        }
                        total += read;
                        if total > max_total {
                            anyhow::bail!("zip content larger than {} MB", max_total / 1024 / 1024);
                        }
                        out.push((name, Bytes::from(buf)));
                    }
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| ApiError::Internal(e.into()))?
        .map_err(|e| ApiError::bad_t("invalid zip: {error}", &[("error", &e)]))?;
    } else {
        files.push((filename.to_string(), Bytes::from(tokio::fs::read(path).await.map_err(|e| ApiError::Internal(e.into()))?)));
    }
    // Word documents are converted up front; their images become files next to them. With
    // `splitHeadings` (1–3) each heading of that level or above starts a page of its own.
    let split_level: i64 = fields.get("splitHeadings").and_then(|v| v.trim().parse().ok()).filter(|l| (1..=3).contains(l)).unwrap_or(0);
    // A Word file that a Markdown page links to (a file attached in Notion) stays a file: it
    // becomes that page's attachment instead of a page of its own.
    let linked_docx = linked_word_files(&files);
    let is_docx = |n: &str| n.to_lowercase().ends_with(".docx") && !linked_docx.contains(n);
    let mut word: HashMap<String, (Option<String>, Node)> = HashMap::new();
    let docx_files: Vec<(String, Bytes)> = files.iter().filter(|(n, _)| is_docx(n)).cloned().collect();
    // images extracted from Word files count against one budget for the whole import
    const MAX_EXTRACTED: usize = 512 << 20;
    let mut extracted = 0usize;
    for (name, data) in docx_files {
        let file = name.rsplit('/').next().unwrap_or(&name).to_string();
        let prefix = format!("{file}.media/");
        let converted = tokio::task::spawn_blocking(move || crate::docx_import::convert(&data, &prefix))
            .await
            .map_err(|e| ApiError::Internal(e.into()))?
            .map_err(|e| ApiError::bad(format!("{name}: {e}")))?;
        for (img, bytes) in converted.media {
            extracted += bytes.len();
            if extracted > MAX_EXTRACTED {
                return Err(ApiError::bad_t(
                    "the Word files hold more than {mb} MB of images; import them in smaller batches",
                    &[("mb", &(MAX_EXTRACTED >> 20))],
                ));
            }
            files.push((format!("{name}.media/{img}"), Bytes::from(bytes)));
        }
        if split_level > 0 {
            // one page per heading: the sections become pages in a folder named like the
            // document, which the document's own page then holds
            let (intro, sections) = split_sections(converted.doc.content, 1, split_level);
            if !sections.is_empty() {
                let stem = name.strip_suffix(".docx").or_else(|| name.strip_suffix(".DOCX")).unwrap_or(&name).to_string();
                add_sections(&mut files, &mut word, &stem, sections);
                let intro = if intro.is_empty() { vec![Node::paragraph(vec![])] } else { intro };
                word.insert(name, (converted.title, Node::doc(intro)));
                continue;
            }
            word.insert(name, (converted.title, Node::doc(sections_fallback(intro))));
            continue;
        }
        word.insert(name, (converted.title, converted.doc));
    }
    // HTML pages too (plain sites, Notion and Confluence HTML exports); Confluence's export
    // also names each page's parent (breadcrumbs) and its attachments
    let is_html = |n: &str| {
        let l = n.to_lowercase();
        l.ends_with(".html") || l.ends_with(".htm")
    };
    let html_files: Vec<(String, Bytes)> = files.iter().filter(|(n, _)| is_html(n)).cloned().collect();
    let mut html_meta: HashMap<String, (Option<String>, Vec<(String, String)>)> = HashMap::new();
    if !html_files.is_empty() {
        let pages = tokio::task::spawn_blocking(move || {
            html_files.into_iter().map(|(n, d)| (n, crate::html_import::convert(&String::from_utf8_lossy(&d)))).collect::<Vec<_>>()
        })
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
        for (name, p) in pages {
            word.insert(name.clone(), (p.title, p.doc));
            html_meta.insert(name, (p.parent_href, p.attachments));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let is_md = |n: &str| n.to_lowercase().ends_with(".md") || n.to_lowercase().ends_with(".markdown");
    let is_page = |n: &str| is_md(n) || is_docx(n) || is_html(n);
    let assets: HashMap<String, Bytes> = files.iter().filter(|(n, _)| !is_page(n)).cloned().collect();
    // every directory that holds files ("A.md" next to "A/" is that folder's page)
    let dirs: std::collections::HashSet<String> = files
        .iter()
        .flat_map(|(n, _)| {
            let parts: Vec<&str> = n.split('/').collect();
            (1..parts.len()).map(move |i| parts[..i].join("/")).collect::<Vec<_>>()
        })
        .collect();

    let notion_dirs = notion_folders(&files, &dirs);
    let mut page_titles: HashMap<Uuid, String> = HashMap::new();

    // folder pages first (sorted paths guarantee parents first)
    let mut folder_pages: HashMap<String, Uuid> = HashMap::new();
    let mut created = 0;
    let mut title_index: HashMap<String, Uuid> = HashMap::new();
    let mut path_index: HashMap<String, Uuid> = HashMap::new();
    let mut pending_docs: Vec<(Uuid, String, Node)> = Vec::new();
    let mut parent_of: HashMap<Uuid, Option<Uuid>> = HashMap::new();
    let mut pos = 0.0;
    async fn ensure_folder(
        state: &AppState,
        user: &User,
        space: Uuid,
        root: Option<Uuid>,
        folders: &mut HashMap<String, Uuid>,
        dir: &str,
        pos: &mut f64,
        created: &mut usize,
    ) -> ApiResult<Option<Uuid>> {
        if dir.is_empty() {
            return Ok(root);
        }
        if let Some(id) = folders.get(dir) {
            return Ok(Some(*id));
        }
        let (parent_dir, name) = dir.rsplit_once('/').unwrap_or(("", dir));
        let name = clean_name(name);
        let parent = Box::pin(ensure_folder(state, user, space, root, folders, parent_dir, pos, created)).await?;
        *pos += 1.0;
        let id = insert_page(
            &state.db,
            NewPage {
                id: new_id(),
                workspace_id: user.workspace_id,
                space_id: space,
                parent_id: parent,
                kind: "page".into(),
                title: name.to_string(),
                content: Node::doc(vec![Node::new(nodes::CHILD_PAGES)]),
                position: *pos,
                created_by: Some(user.id),
                created_at: None,
                source_ref: None,
                draft: false,
            },
        )
        .await?;
        *created += 1;
        folders.insert(dir.to_string(), id);
        Ok(Some(id))
    }
    for (name, data) in files.iter().filter(|(n, _)| is_page(n)) {
        let (dir, file) = name.rsplit_once('/').unwrap_or(("", name.as_str()));
        let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(file);
        let from_word = word.remove(name.as_str());
        let is_word = from_word.is_some();
        let imported = match from_word {
            Some((title, doc)) => markdown::MarkdownImport { doc, title, front_matter: None },
            None => markdown::markdown_to_pm(&join_table_rows(&String::from_utf8_lossy(data))),
        };
        let own_dir = if dir.is_empty() { stem.to_string() } else { format!("{dir}/{stem}") };
        // README/index inside a folder, or "Page.md" next to "Page/" (Notion, Obsidian, Docusaurus)
        let folder_dir: Option<String> = if matches!(stem.to_lowercase().as_str(), "index" | "readme") && !dir.is_empty() {
            Some(dir.to_string())
        } else if dirs.contains(&own_dir) {
            Some(own_dir.clone())
        } else {
            notion_dirs.get(&own_dir).cloned()
        };
        let (fm_title, fm_labels) = imported.front_matter.as_deref().map(front_matter).unwrap_or_default();
        let title: String =
            fm_title.or_else(|| imported.title.clone()).unwrap_or_else(|| clean_name(stem).replace(['-', '_'], " ")).chars().take(255).collect();
        let mut doc = imported.doc;
        // drop the H1 used as the title
        if !is_word && doc.content.first().is_some_and(|n| n.kind == nodes::HEADING && n.attr_i64("level") == Some(1)) && imported.title.is_some() {
            doc.content.remove(0);
            if doc.content.is_empty() {
                doc.content.push(Node::paragraph(vec![]));
            }
        }
        // files of a Notion database row become links below its text (and so attachments)
        if is_md(name) {
            for href in property_files(&String::from_utf8_lossy(data), dir, |f| assets.contains_key(f)) {
                doc.content.push(Node::paragraph(vec![file_link(dir, href)]));
            }
        }
        let id = if let Some(fd) = &folder_dir {
            let folder =
                ensure_folder(state, user, space.id, root_parent, &mut folder_pages, fd, &mut pos, &mut created).await?.ok_or(ApiError::bad("bad folder"))?;
            sqlx::query("UPDATE pages SET title = $2 WHERE id = $1").bind(folder).bind(&title).execute(&state.db).await?;
            folder
        } else {
            let parent = ensure_folder(state, user, space.id, root_parent, &mut folder_pages, dir, &mut pos, &mut created).await?;
            pos += 1.0;
            let id = insert_page(
                &state.db,
                NewPage {
                    id: new_id(),
                    workspace_id: user.workspace_id,
                    space_id: space.id,
                    parent_id: parent,
                    kind: "page".into(),
                    title: title.clone(),
                    content: Node::empty_doc(),
                    position: pos,
                    created_by: Some(user.id),
                    created_at: None,
                    source_ref: None,
                    draft: false,
                },
            )
            .await?;
            created += 1;
            parent_of.insert(id, parent);
            id
        };
        for l in fm_labels.iter().filter_map(|l| crate::routes::pages::normalize_label(l)).take(50) {
            sqlx::query("INSERT INTO labels (page_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING").bind(id).bind(l).execute(&state.db).await?;
        }
        // other front matter keys become page properties
        let fm_props = imported.front_matter.as_deref().map(crate::routes::properties::from_front_matter).unwrap_or_default();
        if !fm_props.is_empty()
            && let Err(e) = crate::routes::properties::save(state, &p, user.workspace_id, id, fm_props).await
        {
            tracing::warn!("{name}: front matter properties skipped: {e}");
        }
        title_index.insert(title.to_lowercase(), id);
        title_index.insert(stem.to_lowercase(), id);
        title_index.insert(clean_name(stem).to_lowercase(), id);
        page_titles.insert(id, title.to_lowercase());
        path_index.insert(name.clone(), id);
        pending_docs.push((id, dir.to_string(), doc));
    }
    // CSV files (Notion databases) become table pages; a "DB.csv" next to "DB/" is that
    // folder's page, and first-column cells link to the row pages
    let csv_names: Vec<&String> = files.iter().map(|(n, _)| n).filter(|n| n.to_lowercase().ends_with(".csv")).collect();
    for name in csv_names.iter().copied() {
        let lower = name.to_lowercase();
        // Notion writes "DB.csv" and "DB_all.csv" (all properties): prefer the latter
        if !lower.ends_with("_all.csv") && csv_names.iter().any(|o| o.to_lowercase() == format!("{}_all.csv", &lower[..lower.len() - 4])) {
            continue;
        }
        let Some(data) = assets.get(name.as_str()) else { continue };
        let (dir, file) = name.rsplit_once('/').unwrap_or(("", name.as_str()));
        let stem = file[..file.len() - 4].trim_end_matches("_all");
        let rows = parse_csv(&String::from_utf8_lossy(data));
        if rows.is_empty() {
            continue;
        }
        // the database's rows are the pages in its folder: the first column links to them, the
        // other columns become their properties, and the "Key: Value" lines Notion writes under
        // their titles go
        let own_dir = if dir.is_empty() { stem.to_string() } else { format!("{dir}/{stem}") };
        // newer exports name the folder without the id; pages and databases can then share it
        let rows_dir = if dirs.contains(&own_dir) { own_dir.clone() } else { without_id(&own_dir) };
        let prefix = format!("{rows_dir}/");
        let mut row_pages: HashMap<String, Vec<(Uuid, &str)>> = HashMap::new();
        for (path, pid) in &path_index {
            if let Some(rest) = path.strip_prefix(&prefix)
                && !rest.contains('/')
                && is_page(rest)
            {
                let stem = rest.rsplit_once('.').map(|(s, _)| s).unwrap_or(rest);
                // the file name is a shortened title: the page's own title counts too
                let names = std::collections::HashSet::from([clean_name(stem).to_lowercase(), page_titles.get(pid).cloned().unwrap_or_default()]);
                for n in names.into_iter().filter(|n| !n.is_empty()) {
                    row_pages.entry(n).or_default().push((*pid, path));
                }
            }
        }
        // two pages of one title: Notion's property lines tell which row is whose
        let page_of_row =
            pages_of_rows(&rows, &row_pages, |path| files.iter().find(|(n, _)| n == path).map(|(_, data)| String::from_utf8_lossy(data)).unwrap_or_default());
        let cell = |kind: &str, text: &str, link: bool, row_page: Option<Uuid>| {
            // files of a "Files & media" column: links (and so attachments) instead of paths
            let parts = file_parts(text, dir, |f| assets.contains_key(f));
            if parts.iter().any(|p| p.is_ok()) {
                let paragraphs = parts.into_iter().map(|p| match p {
                    Ok(href) => Node::paragraph(vec![file_link(dir, href)]),
                    Err(text) => Node::paragraph(vec![Node::text(text)]),
                });
                return Node::new(kind).with_content(paragraphs.collect());
            }
            let mut t = Node::text(text);
            if link && !text.is_empty() {
                // this database's own row, else any page with that title
                let href = match row_page {
                    Some(pid) => format!("/pages/{pid}"),
                    _ => format!("wikilink:{text}"),
                };
                t.marks.push(wikicraft_doc_model::Mark::new("link").attr("href", href));
            }
            Node::new(kind).with_content(vec![Node::paragraph(if text.is_empty() { vec![] } else { vec![t] })])
        };
        let width = rows[0].len().clamp(1, 30);
        // cells show the names of files, not their paths
        let shown = |v: &String| shown_files(v, dir, |f| assets.contains_key(f)).unwrap_or_else(|| v.clone());
        let shown_rows: Vec<Vec<String>> = rows.iter().take(1001).map(|r| r.iter().map(shown).collect()).collect();
        let widths = column_widths(&shown_rows, width);
        let table_rows: Vec<Node> = rows
            .iter()
            .take(1001)
            .enumerate()
            .map(|(i, r)| {
                let cells = (0..width).map(|c| {
                    let text = r.get(c).map(String::as_str).unwrap_or("").trim();
                    let link = i > 0 && c == 0 && (title_index.contains_key(&text.to_lowercase()) || page_of_row[i].is_some());
                    let cell = cell(if i == 0 { nodes::TABLE_HEADER } else { nodes::TABLE_CELL }, text, link, page_of_row[i]);
                    match &widths {
                        Some(w) => cell.attr("colwidth", json!([w[c]])),
                        None => cell,
                    }
                });
                Node::new(nodes::TABLE_ROW).with_content(cells.collect())
            })
            .collect();
        let doc = Node::doc(vec![Node::new(nodes::TABLE).with_content(table_rows)]);
        let title = clean_name(stem);
        let folder_dir = if dirs.contains(&own_dir) { Some(&own_dir) } else { notion_dirs.get(&own_dir) };
        let id = if let Some(fd) = folder_dir {
            let folder =
                ensure_folder(state, user, space.id, root_parent, &mut folder_pages, fd, &mut pos, &mut created).await?.ok_or(ApiError::bad("bad folder"))?;
            sqlx::query("UPDATE pages SET title = $2 WHERE id = $1").bind(folder).bind(&title).execute(&state.db).await?;
            folder
        } else {
            let parent = ensure_folder(state, user, space.id, root_parent, &mut folder_pages, dir, &mut pos, &mut created).await?;
            pos += 1.0;
            created += 1;
            insert_page(
                &state.db,
                NewPage {
                    id: new_id(),
                    workspace_id: user.workspace_id,
                    space_id: space.id,
                    parent_id: parent,
                    kind: "page".into(),
                    title: title.clone(),
                    content: Node::empty_doc(),
                    position: pos,
                    created_by: Some(user.id),
                    created_at: None,
                    source_ref: None,
                    draft: false,
                },
            )
            .await?
        };
        if !row_pages.is_empty() {
            let headers: Vec<String> = rows[0].iter().map(|h| crate::routes::properties::clean_key(h).chars().take(100).collect()).collect();
            let kinds: Vec<&str> = (0..headers.len()).map(|c| column_kind(rows.iter().skip(1).filter_map(|r| r.get(c)).map(|v| v.trim()))).collect();
            for (r, pid) in rows.iter().zip(&page_of_row).skip(1).take(5000) {
                let Some(pid) = pid else { continue };
                let mut seen = std::collections::HashSet::new();
                let props: Vec<crate::routes::properties::PropertyIn> = headers
                    .iter()
                    .enumerate()
                    .skip(1)
                    .filter(|(_, h)| !h.is_empty() && seen.insert(h.to_lowercase()))
                    .take(50)
                    .map(|(c, h)| {
                        let v = r.get(c).map(|v| v.trim()).unwrap_or("");
                        let files = shown_files(v, dir, |f| assets.contains_key(f));
                        let value = match kinds[c] {
                            _ if v.is_empty() => Value::Null,
                            // files: their names (the page links to them)
                            _ if files.is_some() => Value::String(files.unwrap_or_default().chars().take(5000).collect()),
                            "date" => notion_date(v).map(|d| Value::String(d.to_string())).unwrap_or(Value::Null),
                            _ => Value::String(v.chars().take(5000).collect()),
                        };
                        crate::routes::properties::PropertyIn { key: h.clone(), kind: kinds[c].into(), value }
                    })
                    .collect();
                if props.is_empty() {
                    continue;
                }
                if let Err(e) = crate::routes::properties::save(state, &p, user.workspace_id, *pid, props).await {
                    tracing::warn!("{name}: properties of a row skipped: {e}");
                    continue;
                }
                if let Some((_, _, doc)) = pending_docs.iter_mut().find(|(id, _, _)| id == pid)
                    && doc
                        .content
                        .first()
                        .is_some_and(|n| n.kind == nodes::PARAGRAPH && is_property_lines(&wikicraft_doc_model::text::plain_text(n), &headers[1..]))
                {
                    doc.content.remove(0);
                    if doc.content.is_empty() {
                        doc.content.push(Node::paragraph(vec![]));
                    }
                }
            }
        }
        if widths.is_some() {
            sqlx::query("UPDATE pages SET full_width = true WHERE id = $1").bind(id).execute(&state.db).await?;
        }
        title_index.entry(title.to_lowercase()).or_insert(id);
        path_index.insert(name.to_string(), id);
        if lower.ends_with("_all.csv") {
            path_index.insert(format!("{}.csv", &name[..name.len() - 8]), id);
        }
        pending_docs.push((id, dir.to_string(), doc));
    }

    // Confluence HTML export: all pages sit in one folder, the breadcrumbs give the hierarchy
    for (dir, id) in &folder_pages {
        let pd = dir.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        parent_of.entry(*id).or_insert(if pd.is_empty() { root_parent } else { folder_pages.get(pd).copied() });
    }
    let mut html_names: Vec<&String> = html_meta.keys().collect();
    html_names.sort();
    for name in html_names {
        let Some(href) = &html_meta[name].0 else { continue };
        let dir = name.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        let target = local_target(dir, href);
        let (Some(&child), Some(&parent)) = (path_index.get(name), path_index.get(&target)) else { continue };
        // never create a cycle (hostile or inconsistent breadcrumbs)
        let mut cur = Some(parent);
        let mut cyclic = false;
        for _ in 0..=parent_of.len() {
            match cur {
                Some(c) if c == child => {
                    cyclic = true;
                    break;
                }
                Some(c) if Some(c) == root_parent => break,
                Some(c) => cur = parent_of.get(&c).copied().flatten(),
                None => break,
            }
        }
        if cyclic || cur.is_some_and(|c| Some(c) != root_parent) {
            continue;
        }
        parent_of.insert(child, Some(parent));
        sqlx::query("UPDATE pages SET parent_id = $2 WHERE id = $1").bind(child).bind(parent).execute(&state.db).await?;
    }
    let html_pages: HashMap<Uuid, &String> = html_meta.keys().filter_map(|n| path_index.get(n).map(|id| (*id, n))).collect();

    // second pass: images and linked files → attachments, wiki links → page links
    let mut attachments = 0;
    let mut skipped_files: Vec<String> = Vec::new();
    let find_asset = |joined: &str, decoded: &str| -> Option<(String, Bytes)> {
        assets
            .get_key_value(joined)
            .or_else(|| assets.iter().find(|(k, _)| k.ends_with(&format!("/{decoded}")) || **k == decoded))
            .map(|(k, v)| (k.clone(), v.clone()))
    };
    for (id, dir, mut doc) in pending_docs {
        // file names the page lists for its attachments (Confluence HTML export)
        let listed: Vec<(String, String)> = html_pages.get(&id).map(|n| html_meta[*n].1.clone()).unwrap_or_default();
        let names: HashMap<String, String> = listed.iter().map(|(h, n)| (local_target(&dir, h), n.clone())).collect();
        let mut refs: Vec<String> = Vec::new();
        doc.walk(&mut |n| {
            if n.kind == nodes::IMAGE
                && let Some(src) = n.attr_str("src").filter(|s| is_local_file(s))
            {
                refs.push(src.to_string());
            }
            for m in &n.marks {
                if m.kind == "link"
                    && let Some(href) = m.attr_str("href").filter(|h| is_local_file(h) && !is_page_link(h))
                {
                    refs.push(href.to_string());
                }
            }
        });
        refs.extend(listed.iter().map(|(h, _)| h.clone()).filter(|h| is_local_file(h) && !is_page_link(h)));
        // one attachment per file, however often the page refers to it
        let mut stored: HashMap<String, Uuid> = HashMap::new();
        // different files with the same name (from different folders) must not replace each other
        let mut used_names: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut urls: HashMap<String, String> = HashMap::new();
        for src in refs {
            let decoded = percent_decode(src.split(['?', '#']).next().unwrap_or(&src));
            let joined = normalize_path(&if dir.is_empty() { decoded.clone() } else { format!("{dir}/{decoded}") });
            let Some((key, data)) = find_asset(&joined, &decoded) else { continue };
            let att = match stored.get(&key) {
                Some(a) => *a,
                None => {
                    let fname = names.get(&key).cloned().unwrap_or_else(|| decoded.rsplit('/').next().unwrap_or(&decoded).to_string());
                    // the wiki's upload rules apply: files they refuse stay out (and are reported)
                    let clean = crate::routes::attachments::clean_filename(&fname);
                    if let Err(e) = crate::routes::attachments::check_upload(state, user.workspace_id, space.id, &clean, data.len() as u64).await {
                        if skipped_files.len() < 50 {
                            skipped_files.push(e.to_string());
                        }
                        continue;
                    }
                    if let Some(sig) = crate::antivirus::screen(state, &data).await? {
                        crate::audit::log(
                            state,
                            user.workspace_id,
                            Some(user.id),
                            "upload.infected",
                            Some("page"),
                            Some(id),
                            json!({"file": clean, "signature": sig}),
                        )
                        .await;
                        if skipped_files.len() < 50 {
                            skipped_files.push(format!("{clean}: the virus scanner found {sig}"));
                        }
                        continue;
                    }
                    let fname = unused_name(&clean, &mut used_names);
                    let a = crate::routes::attachments::store_attachment(state, user.workspace_id, id, Some(user.id), &fname, data, None, None).await?;
                    attachments += 1;
                    stored.insert(key, a);
                    a
                }
            };
            urls.insert(src.clone(), format!("/api/attachments/{att}/content"));
        }
        doc.walk_mut(&mut |n| {
            if n.kind == nodes::IMAGE
                && let Some(u) = n.attr_str("src").and_then(|s| urls.get(s)).cloned()
            {
                n.attrs.insert("src".into(), Value::String(u));
            }
            for m in &mut n.marks {
                if m.kind == "link" {
                    let href = m.attr_str("href").unwrap_or("").to_string();
                    let (path, anchor) = href.split_once('#').map(|(a, b)| (a.to_string(), Some(b.to_string()))).unwrap_or((href.clone(), None));
                    let hash = anchor.map(|a| format!("#{a}")).unwrap_or_default();
                    let new = if let Some(u) = urls.get(&href) {
                        Some(u.clone())
                    } else if let Some(t) = href.strip_prefix("wikilink:") {
                        let (t, a) = t.split_once('#').map(|(x, y)| (x, format!("#{y}"))).unwrap_or((t, String::new()));
                        Some(match title_index.get(&t.to_lowercase()) {
                            Some(pid) => format!("/pages/{pid}{a}"),
                            None => format!("/missing?space={}&title={}", space.key, t),
                        })
                    } else if is_local_file(&path) && is_page_link(&path) {
                        let decoded = percent_decode(path.split('?').next().unwrap_or(&path));
                        // the exact file first (relative to this page), then by file name / title
                        let joined = normalize_path(&if dir.is_empty() { decoded.clone() } else { format!("{dir}/{decoded}") });
                        let stem = decoded.rsplit('/').next().unwrap_or(&decoded).rsplit_once('.').map(|(s, _)| s).unwrap_or(&decoded).to_string();
                        // Notion links to a database as "DB <id>.md", but exports it as a CSV file only
                        let database = || joined.strip_suffix(".md").and_then(|s| path_index.get(&format!("{s}.csv")));
                        Some(match path_index.get(&joined).or_else(database).or_else(|| title_index.get(&stem.to_lowercase())) {
                            Some(pid) => format!("/pages/{pid}{hash}"),
                            None => format!("/missing?space={}&title={}", space.key, stem),
                        })
                    } else {
                        None
                    };
                    if let Some(new) = new {
                        m.attrs.insert("href".into(), Value::String(new));
                    }
                }
            }
        });
        sqlx::query("UPDATE pages SET content = $2, text_content = $3 WHERE id = $1")
            .bind(id)
            .bind(doc.to_json())
            .bind(wikicraft_doc_model::text::plain_text(&doc))
            .execute(&state.db)
            .await?;
        sqlx::query("UPDATE page_versions SET content = $2 WHERE page_id = $1 AND version = 1").bind(id).bind(doc.to_json()).execute(&state.db).await?;
        state.search.enqueue(id);
    }
    for id in folder_pages.values() {
        state.search.enqueue(*id);
    }
    Ok(json!({ "pages": created, "attachments": attachments, "skippedFiles": skipped_files }))
}

/// The files in the "Files & media" properties of a Notion database row. Notion writes them as
/// plain paths, not links: `Files: ../DB/<id>/a.pdf, ../DB/<id>/b.pdf`. Returned as link targets.
fn property_files(text: &str, dir: &str, exists: impl Fn(&str) -> bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines().filter(|l| !l.contains("](")) {
        let Some((_, value)) = line.split_once(": ") else { continue };
        for href in listed_files(value, dir, &exists) {
            if !out.contains(&href) {
                out.push(href);
            }
        }
    }
    out
}

/// The files of the import in a comma-separated property value, as link targets.
fn listed_files(value: &str, dir: &str, exists: impl Fn(&str) -> bool) -> Vec<String> {
    file_parts(value, dir, exists).into_iter().flatten().collect()
}

/// A comma-separated property value: files of the import as link targets (`Ok`), and what is
/// between them, such as links to other sites, as it is (`Err`).
fn file_parts(value: &str, dir: &str, exists: impl Fn(&str) -> bool) -> Vec<Result<String, String>> {
    let mut parts: Vec<Result<String, String>> = Vec::new();
    for part in value.split(", ").map(str::trim).filter(|p| !p.is_empty()) {
        let href = part.replace('#', "%23").replace('?', "%3F");
        if is_local_file(&href) && exists(&local_target(dir, &href)) {
            parts.push(Ok(href));
        } else if let Some(Err(text)) = parts.last_mut() {
            text.push_str(", ");
            text.push_str(part);
        } else {
            parts.push(Err(part.to_string()));
        }
    }
    parts
}

/// A property value with the names of its files instead of their paths. `None` without files.
fn shown_files(value: &str, dir: &str, exists: impl Fn(&str) -> bool) -> Option<String> {
    let parts = file_parts(value, dir, exists);
    if !parts.iter().any(|p| p.is_ok()) {
        return None;
    }
    let names: Vec<String> = parts.into_iter().map(|p| p.map_or_else(|text| text, |href| file_name(dir, &href))).collect();
    Some(names.join(", "))
}

/// The name of the file a link target leads to.
fn file_name(dir: &str, href: &str) -> String {
    let target = local_target(dir, href);
    target.rsplit('/').next().unwrap_or(&target).to_string()
}

/// A link to a file of the import, labelled with the file's name.
fn file_link(dir: &str, href: String) -> Node {
    let mut link = Node::text(file_name(dir, &href));
    link.marks.push(wikicraft_doc_model::Mark::new("link").attr("href", href));
    link
}

/// `name`, or `name (2)`, `name (3)` … when the page already has a file called that.
fn unused_name(name: &str, used: &mut std::collections::HashSet<String>) -> String {
    let (stem, ext) = name.rsplit_once('.').filter(|(s, _)| !s.is_empty()).map(|(s, e)| (s, format!(".{e}"))).unwrap_or((name, String::new()));
    let mut candidate = name.to_string();
    let mut n = 2;
    while !used.insert(candidate.to_lowercase()) {
        candidate = format!("{stem} ({n}){ext}");
        n += 1;
    }
    candidate
}

/// The Word files of an import that its Markdown pages link to.
fn linked_word_files(files: &[(String, Bytes)]) -> std::collections::HashSet<String> {
    let mut linked = std::collections::HashSet::new();
    if !files.iter().any(|(n, _)| n.to_lowercase().ends_with(".docx")) {
        return linked;
    }
    let word: std::collections::HashSet<&str> = files.iter().map(|(n, _)| n.as_str()).filter(|n| n.to_lowercase().ends_with(".docx")).collect();
    for (name, data) in files {
        let lower = name.to_lowercase();
        if !(lower.ends_with(".md") || lower.ends_with(".markdown")) {
            continue;
        }
        let dir = name.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        let text = String::from_utf8_lossy(data);
        linked.extend(property_files(&text, dir, |f| word.contains(f)).iter().map(|h| local_target(dir, h)));
        markdown::markdown_to_pm(&text).doc.walk(&mut |n| {
            for m in n.marks.iter().filter(|m| m.kind == "link") {
                if let Some(href) = m.attr_str("href").filter(|h| is_local_file(h)) {
                    let target = local_target(dir, href);
                    if target.to_lowercase().ends_with(".docx") {
                        linked.insert(target);
                    }
                }
            }
        });
    }
    linked
}

/// A relative reference to a file of the import (not a URL, absolute path, anchor or `data:`).
fn is_local_file(href: &str) -> bool {
    let h = href.trim();
    let scheme = h.split_once(':').is_some_and(|(s, _)| !s.is_empty() && !s.contains('/') && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)));
    !h.is_empty() && !scheme && !h.starts_with('/') && !h.starts_with('#') && !h.starts_with('?')
}

/// A link to another page of the import (Markdown, Notion database CSV, HTML).
fn is_page_link(href: &str) -> bool {
    let p = href.split(['?', '#']).next().unwrap_or(href).to_lowercase();
    [".md", ".markdown", ".csv", ".html", ".htm"].iter().any(|e| p.ends_with(e))
}

/// The import path a relative reference from a file in `dir` points to.
fn local_target(dir: &str, href: &str) -> String {
    let decoded = percent_decode(href.split(['?', '#']).next().unwrap_or(href));
    normalize_path(&if dir.is_empty() { decoded } else { format!("{dir}/{decoded}") })
}

/// The most lines a table row can take in `join_table_rows`, so that its work stays in
/// proportion to the size of the file.
const MAX_ROW_LINES: usize = 50;

/// Notion writes a line break inside a table cell as it is, which ends the table row (and often
/// the table) in Markdown. Such lines are joined with `<br>`: a row goes on until it has as many
/// cells as the line below the header (`| --- | --- |`), for at most `MAX_ROW_LINES` lines.
/// Everything else stays as it is.
fn join_table_rows(text: &str) -> std::borrow::Cow<'_, str> {
    // cell borders: `|`, but not `\|`
    let pipes = |l: &str| {
        let mut escaped = false;
        l.chars()
            .filter(|&c| {
                let border = c == '|' && !escaped;
                escaped = c == '\\' && !escaped;
                border
            })
            .count()
    };
    let starts = |l: &str| l.trim_start().starts_with('|');
    let ends = |l: &str| l.trim_end().ends_with('|');
    let delimiter = |l: &str| {
        let l = l.trim();
        l.len() > 2
            && l.starts_with('|')
            && l.ends_with('|')
            && l[1..l.len() - 1].split('|').all(|c| c.contains('-') && c.trim().trim_matches(':').chars().all(|c| c == '-'))
    };
    // the end of the row that starts at `from`, if it takes more than one line
    let row_end = |lines: &[&str], from: usize, borders: usize| -> Option<usize> {
        let mut n = pipes(lines[from]);
        for to in from + 1..lines.len().min(from + MAX_ROW_LINES) {
            let l = lines[to];
            // two short rows, or a complete one, are rows of their own
            if n >= borders || l.trim().is_empty() || (starts(l) && (ends(lines[to - 1]) || pipes(l) >= borders)) {
                return None;
            }
            n += pipes(l);
            if n == borders && ends(l) {
                return Some(to);
            }
        }
        None
    };

    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<std::borrow::Cow<str>> = Vec::with_capacity(lines.len());
    let (mut changed, mut fence, mut i) = (false, None, 0);
    // where the current block of lines without a blank one starts in `lines` and `out`
    let mut block = (0, 0);
    while i < lines.len() {
        let l = lines[i];
        let mark = ["```", "~~~"].into_iter().find(|m| l.trim_start().starts_with(m));
        if mark.is_some() && (fence.is_none() || fence == mark) {
            fence = if fence.is_none() { mark } else { None };
        }
        if fence.is_some() || mark.is_some() || l.trim().is_empty() {
            out.push(l.into());
            i += 1;
            block = (i, out.len());
            continue;
        }
        if !delimiter(l) {
            out.push(l.into());
            i += 1;
            continue;
        }
        let borders = pipes(l);
        // the header's own lines
        if let Some(h) = (block.0.max(i.saturating_sub(MAX_ROW_LINES))..i.saturating_sub(1))
            .rev()
            .find(|&h| starts(lines[h]) && row_end(&lines[..i], h, borders) == Some(i - 1))
        {
            out.truncate(block.1 + (h - block.0));
            out.push(lines[h..i].iter().map(|l| l.trim()).collect::<Vec<_>>().join("<br>").into());
            changed = true;
        }
        out.push(l.into());
        i += 1;
        while i < lines.len() && starts(lines[i]) {
            let end = row_end(&lines, i, borders);
            match end {
                Some(e) => {
                    out.push(lines[i..=e].iter().map(|l| l.trim()).collect::<Vec<_>>().join("<br>").into());
                    changed = true;
                }
                None => out.push(lines[i].into()),
            }
            i = end.unwrap_or(i) + 1;
        }
        block = (i, out.len());
    }
    if changed { (out.join("\n") + "\n").into() } else { text.into() }
}

/// Removes the 32-hex-digit id Notion appends to every file and folder name.
fn clean_name(name: &str) -> String {
    let n = name.trim();
    match n.rsplit_once(' ') {
        Some((base, id)) if id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit()) && !base.trim().is_empty() => base.trim().to_string(),
        _ => n.to_string(),
    }
}

/// A path whose last part has lost its Notion id.
fn without_id(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((dir, name)) => format!("{dir}/{}", clean_name(name)),
        None => clean_name(path),
    }
}

/// Newer Notion exports keep the id in file names only: the pages below `Projects <id>.csv` are
/// in `Projects/`. Maps such a page or database (its path without the extension) to its folder.
/// Several can have the same name and so share a folder: it goes to the one that refers to most
/// of its content.
fn notion_folders(files: &[(String, Bytes)], dirs: &std::collections::HashSet<String>) -> HashMap<String, String> {
    // files that have the folder's exact name, whatever their type: the import gives it to them
    let plain: std::collections::HashSet<&str> = files
        .iter()
        .filter_map(|(n, _)| n.rsplit_once('.'))
        .filter_map(|(stem, ext)| match ext.to_lowercase().as_str() {
            "md" | "markdown" | "html" | "htm" | "docx" => Some(stem),
            "csv" => Some(stem.trim_end_matches("_all")),
            _ => None,
        })
        .collect();
    let mut sharing: HashMap<String, Vec<(String, &str, &Bytes)>> = HashMap::new();
    for (name, data) in files {
        let Some((stem, ext)) = name.rsplit_once('.') else { continue };
        let stem = match ext.to_lowercase().as_str() {
            "md" | "markdown" => stem,
            "csv" => stem.trim_end_matches("_all"),
            _ => continue,
        };
        let folder = without_id(stem);
        // (an exact `Projects <id>/`, `Projects.md` or `Projects.csv` comes first)
        if folder == stem || dirs.contains(stem) || !dirs.contains(&folder) || plain.contains(folder.as_str()) {
            continue;
        }
        let same = sharing.entry(folder).or_default();
        match same.iter_mut().find(|(s, _, _)| s == stem) {
            // "DB_all.csv" and "DB.csv" are one database
            Some(known) if name.to_lowercase().ends_with("_all.csv") => *known = (stem.to_string(), name, data),
            Some(_) => {}
            None => same.push((stem.to_string(), name, data)),
        }
    }
    let mut owners = HashMap::new();
    for (folder, mut same) in sharing {
        same.sort_by(|a, b| a.0.cmp(&b.0));
        if same.len() > 1 {
            let prefix = format!("{folder}/");
            let mut children = std::collections::HashSet::new();
            for (n, data) in files {
                let Some(rest) = n.strip_prefix(&prefix) else { continue };
                let child = rest.split('/').next().unwrap_or(rest);
                let (stem, ext) = child.rsplit_once('.').unwrap_or((child, ""));
                children.insert(clean_name(stem).to_lowercase());
                // the file name is a shortened title: the page's own title counts too
                if child == rest
                    && matches!(ext.to_lowercase().as_str(), "md" | "markdown")
                    && let Some(title) = markdown::markdown_to_pm(&String::from_utf8_lossy(data)).title
                {
                    children.insert(title.to_lowercase());
                }
            }
            let refers = |name: &str, data: &Bytes| {
                let text = String::from_utf8_lossy(data);
                if name.to_lowercase().ends_with(".csv") {
                    return parse_csv(&text).iter().skip(1).filter_map(|r| r.first()).filter(|t| children.contains(&t.trim().to_lowercase())).count();
                }
                let dir = name.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                let mut found = 0;
                markdown::markdown_to_pm(&text).doc.walk(&mut |n| {
                    let hrefs = n.marks.iter().filter(|m| m.kind == "link").filter_map(|m| m.attr_str("href")).chain(n.attr_str("src"));
                    found += hrefs.filter(|h| is_local_file(h) && local_target(dir, h).starts_with(&prefix)).count();
                });
                found
            };
            // the first of those with the most references
            let counts: Vec<usize> = same.iter().map(|(_, name, data)| refers(name, data)).collect();
            let most = counts.iter().copied().max().unwrap_or(0);
            let first = counts.iter().position(|c| *c == most).unwrap_or(0);
            same.swap(0, first);
        }
        owners.insert(same.swap_remove(0).0, folder);
    }
    owners
}

/// Column widths (px) for a table that can't fit a page of normal width without breaking words:
/// by the longest text; long texts wrap. `None` when wrapping between words is enough.
fn column_widths(rows: &[Vec<String>], columns: usize) -> Option<Vec<u32>> {
    const PAGE: u32 = 800;
    let px = |chars: usize| chars.min(30) as u32 * 9 + 24;
    let cells = |c: usize| rows.iter().take(1001).filter_map(move |r| r.get(c)).map(|v| v.trim());
    let words = |c: usize| px(cells(c).flat_map(str::split_whitespace).map(|w| w.chars().count()).max().unwrap_or(0));
    if (0..columns).map(words).sum::<u32>() <= PAGE {
        return None;
    }
    Some((0..columns).map(|c| px(cells(c).map(|v| v.chars().count()).max().unwrap_or(0)).max(90)).collect())
}

/// Minimal RFC 4180 CSV reader (quoted fields, escaped quotes, newlines in quotes, BOM).
fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let (mut rows, mut row, mut field) = (Vec::new(), Vec::new(), String::new());
    let mut chars = text.chars().peekable();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    field.push('"');
                    chars.next();
                }
                '"' => quoted = false,
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.is_empty() => quoted = true,
            ',' => row.push(std::mem::take(&mut field)),
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            _ => field.push(c),
        }
        if rows.len() > 5000 {
            break;
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows.retain(|r: &Vec<String>| r.iter().any(|f| !f.trim().is_empty()));
    rows
}

/// `%XX` escapes → bytes (invalid sequences are kept as they are).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `title` and `labels` from simple front matter (`key: value`, values as YAML/JSON scalars or
/// flow lists).
fn front_matter(fm: &str) -> (Option<String>, Vec<String>) {
    let scalar = |v: &str| -> String {
        let v = v.trim();
        serde_json::from_str::<String>(v).unwrap_or_else(|_| v.trim_matches(['\'', '"']).to_string())
    };
    let mut title = None;
    let mut labels = Vec::new();
    for line in fm.lines() {
        let Some((k, v)) = line.split_once(':') else { continue };
        match k.trim().to_lowercase().as_str() {
            "title" => title = Some(scalar(v)).filter(|t| !t.is_empty()),
            "labels" | "tags" => {
                let v = v.trim();
                labels = serde_json::from_str::<Vec<String>>(v)
                    .unwrap_or_else(|_| v.trim_start_matches('[').trim_end_matches(']').split(',').map(scalar).filter(|l| !l.is_empty()).collect());
            }
            _ => {}
        }
    }
    (title, labels)
}

/// A date as Notion writes it (`December 1, 2026`, `2026/12/01`, ISO, with a time, or the start
/// of a range `… → …`).
fn notion_date(v: &str) -> Option<chrono::NaiveDate> {
    let v = v.split('→').next().unwrap_or(v).trim();
    for f in ["%Y-%m-%d", "%B %d, %Y", "%b %d, %Y", "%Y/%m/%d"] {
        if let Ok(d) = chrono::NaiveDate::parse_from_str(v, f) {
            return Some(d);
        }
    }
    for f in ["%B %d, %Y %I:%M %p", "%B %d, %Y %H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S%.fZ"] {
        if let Ok(d) = chrono::NaiveDateTime::parse_from_str(v, f) {
            return Some(d.date());
        }
    }
    None
}

/// The property type a database column's values fit: number, date, web address, select
/// (a few short values that repeat), multi-select (lists of them) or text.
fn column_kind<'a>(values: impl Iterator<Item = &'a str>) -> &'static str {
    let values: Vec<&str> = values.filter(|v| !v.is_empty()).collect();
    if values.is_empty() {
        return "text";
    }
    if values.iter().all(|v| v.parse::<f64>().is_ok_and(f64::is_finite)) {
        return "number";
    }
    if values.iter().all(|v| notion_date(v).is_some()) {
        return "date";
    }
    if values.iter().all(|v| (v.starts_with("https://") || v.starts_with("http://")) && !v.contains(char::is_whitespace)) {
        return "url";
    }
    let are_labels = |values: &[&str], most: usize| {
        let distinct: std::collections::HashSet<String> = values.iter().map(|v| v.to_lowercase()).collect();
        values.len() >= 2 && distinct.len() < values.len() && distinct.len() <= most && values.iter().all(|v| v.chars().count() <= 40 && !v.contains(','))
    };
    if are_labels(&values, 20) {
        return "select";
    }
    // Notion writes the labels of a multi-select and the names of several people as `Ann, Ben`
    let labels: Vec<&str> = values.iter().flat_map(|v| v.split(", ")).collect();
    if are_labels(&labels, 50) && !values.iter().any(|v| notion_date(v).is_some()) {
        return "multiselect";
    }
    "text"
}

/// How many pairs of rows and pages with the same title `pages_of_rows` compares. Above it, those
/// that don't have the same values take their pages in order.
const MAX_ROW_PAIRS: usize = 500 * 500;

/// The page of each row of a Notion database (`None`: no page, or not known which). Rows are
/// matched by their title; pages of the same title by the `Key: value` lines Notion writes below
/// it. `pages` has the pages of each title (lowercase) with their files, `text` reads a file.
fn pages_of_rows<'a>(rows: &[Vec<String>], pages: &HashMap<String, Vec<(Uuid, &str)>>, text: impl Fn(&str) -> std::borrow::Cow<'a, str>) -> Vec<Option<Uuid>> {
    let mut out = vec![None; rows.len()];
    let mut same_title: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, r) in rows.iter().enumerate().skip(1) {
        let title = r.first().map(|t| t.trim().to_lowercase()).unwrap_or_default();
        match pages.get(&title).map(Vec::as_slice) {
            Some([(pid, _)]) => out[i] = Some(*pid),
            Some(_) => same_title.entry(title).or_default().push(i),
            None => {}
        }
    }
    for (title, mut same) in same_title {
        let pages = &pages[&title];
        // each page's values in the order of the columns
        let values: Vec<Vec<String>> = pages
            .iter()
            .map(|(_, file)| {
                let text = text(file);
                let lines: Vec<&str> = text
                    .lines()
                    .skip_while(|l| !l.starts_with("# "))
                    .skip(1)
                    .skip_while(|l| l.trim().is_empty())
                    .take_while(|l| !l.trim().is_empty())
                    .collect();
                let value = |key: &str| lines.iter().find_map(|l| l.strip_prefix(key.trim())?.strip_prefix(':')).unwrap_or("").trim().to_string();
                rows[0].iter().skip(1).map(|key| value(key)).collect()
            })
            .collect();
        let row_values =
            |i: usize| -> Vec<&str> { (1..rows[0].len()).map(|c| rows[i].get(c).and_then(|v| v.trim().lines().next()).unwrap_or("").trim()).collect() };
        // rows and pages with the same values belong together; several of them in their order
        let mut exact: HashMap<Vec<&str>, std::collections::VecDeque<usize>> = HashMap::new();
        for (p, v) in values.iter().enumerate() {
            exact.entry(v.iter().map(String::as_str).collect()).or_default().push_back(p);
        }
        same.retain(|&i| {
            let page = exact.get_mut(&row_values(i)).and_then(|p| p.pop_front());
            out[i] = page.map(|p| pages[p].0);
            page.is_none()
        });
        let mut left: Vec<usize> = exact.into_values().flatten().collect();
        left.sort_unstable();
        if same.len() * left.len() > MAX_ROW_PAIRS {
            for (i, p) in same.into_iter().zip(left) {
                out[i] = Some(pages[p].0);
            }
            continue;
        }
        // the others by how many of their columns have the same value, the best pairs first
        let mut pairs: Vec<(usize, usize, usize)> = Vec::with_capacity(same.len() * left.len());
        for &i in &same {
            let row = row_values(i);
            pairs.extend(left.iter().map(|&p| (row.iter().zip(&values[p]).filter(|(a, b)| *a == b).count(), i, p)));
        }
        pairs.sort_by_key(|&(score, i, p)| (std::cmp::Reverse(score), i, p));
        let mut taken = std::collections::HashSet::new();
        for (_, i, p) in pairs {
            if out[i].is_none() && taken.insert(p) {
                out[i] = Some(pages[p].0);
            }
        }
    }
    out
}

/// Whether a paragraph is only `Key: value` pairs for the given keys (Notion's property lines
/// under a database row's title; soft line breaks became spaces).
fn is_property_lines(text: &str, keys: &[String]) -> bool {
    let keys: Vec<&String> = keys.iter().filter(|k| !k.is_empty()).collect();
    let mut rest = text.trim();
    let mut found = 0;
    while !rest.is_empty() {
        let Some(k) = keys.iter().filter(|k| rest.strip_prefix(k.as_str()).is_some_and(|r| r.starts_with(':'))).max_by_key(|k| k.len()) else { return false };
        rest = rest[k.len() + 1..].trim_start();
        found += 1;
        // the value runs to the next " Key:"
        let next = keys.iter().filter_map(|k| rest.find(&format!(" {k}:"))).min();
        rest = next.map(|i| &rest[i + 1..]).unwrap_or("");
    }
    found > 0
}

/// A Word section: its heading text, content and the sections below it.
struct Section {
    title: String,
    content: Vec<Node>,
    children: Vec<Section>,
}

/// Splits blocks at headings of `level` (recursing to `max`): the blocks before the first one,
/// and the sections.
fn split_sections(blocks: Vec<Node>, level: i64, max: i64) -> (Vec<Node>, Vec<Section>) {
    let is_cut = |n: &Node| n.kind == nodes::HEADING && n.attr_i64("level") == Some(level);
    if level > max || !blocks.iter().any(is_cut) {
        // no heading of this level: try the next one down for this part
        if level < max && blocks.iter().any(|n| n.kind == nodes::HEADING && n.attr_i64("level").is_some_and(|l| l > level && l <= max)) {
            return split_sections(blocks, level + 1, max);
        }
        return (blocks, vec![]);
    }
    let mut intro = Vec::new();
    let mut sections: Vec<(String, Vec<Node>)> = Vec::new();
    for b in blocks {
        if is_cut(&b) {
            let title = wikicraft_doc_model::text::plain_text(&b).split_whitespace().collect::<Vec<_>>().join(" ");
            sections.push((if title.is_empty() { "Untitled".into() } else { title.chars().take(255).collect() }, vec![]));
        } else if let Some((_, c)) = sections.last_mut() {
            c.push(b);
        } else {
            intro.push(b);
        }
    }
    let out = sections
        .into_iter()
        .map(|(title, content)| {
            let (content, children) = if level < max { split_sections(content, level + 1, max) } else { (content, vec![]) };
            Section { title, content, children }
        })
        .collect();
    (intro, out)
}

fn sections_fallback(intro: Vec<Node>) -> Vec<Node> {
    if intro.is_empty() { vec![Node::paragraph(vec![])] } else { intro }
}

/// Adds sections as Word "files" in a folder `dir`: `dir/01 Title.docx` (+ `dir/01 Title/` for
/// their own sections), numbered so they keep the document's order.
fn add_sections(files: &mut Vec<(String, Bytes)>, word: &mut HashMap<String, (Option<String>, Node)>, dir: &str, sections: Vec<Section>) {
    for (i, s) in sections.into_iter().enumerate().take(500) {
        let safe: String = s
            .title
            .chars()
            .map(|c| if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { ' ' } else { c })
            .take(80)
            .collect();
        let stem = format!("{dir}/{:03} {}", i + 1, safe.trim());
        let name = format!("{stem}.docx");
        files.push((name.clone(), Bytes::new()));
        word.insert(name, (Some(s.title), Node::doc(sections_fallback(s.content))));
        if !s.children.is_empty() {
            add_sections(files, word, &stem, s.children);
        }
    }
}

fn normalize_path(p: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            s => out.push(s),
        }
    }
    out.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_with_the_same_title() {
        let ids: Vec<Uuid> = (0..6).map(|_| Uuid::now_v7()).collect();
        let files = HashMap::from([
            ("b1", "# Order\n\nStatus: Open\nCity: Rome\n\nCity: Oslo\n"),
            ("b2", "# Order\n\nStatus: Open\nCity: Oslo\n"),
            ("b3", "# Order\n\nStatus: Done\n\nText\n"),
            ("t1", "# Twin\n\nStatus: Open\n"),
            ("t2", "# Twin\n\nStatus: Open\n"),
        ]);
        let pages = HashMap::from([
            ("paint".to_string(), vec![(ids[0], "a")]),
            ("order".to_string(), vec![(ids[1], "b1"), (ids[2], "b2"), (ids[3], "b3")]),
            ("twin".to_string(), vec![(ids[4], "t1"), (ids[5], "t2")]),
        ]);
        let csv = "Name,Status,City\nOrder,Done,\nTwin,Open,\nOrder,Open,Oslo\nPaint,Open,\nOrder,Open,Rome\nTwin,Open,\nOther,Open,\nOrder,Late,Bern\n";
        let got = pages_of_rows(&parse_csv(csv), &pages, |f| files[f].into());
        assert_eq!(got, [None, Some(ids[3]), Some(ids[4]), Some(ids[2]), Some(ids[0]), Some(ids[1]), Some(ids[5]), None, None]);
    }

    /// Comparing every row with every page would take minutes and gigabytes here.
    #[test]
    fn many_rows_with_the_same_title() {
        let n = 20_000;
        let ids: Vec<Uuid> = (0..n).map(|_| Uuid::now_v7()).collect();
        let names: Vec<String> = (0..n).map(|i| i.to_string()).collect();
        let pages = HashMap::from([("untitled".to_string(), ids.iter().copied().zip(names.iter().map(String::as_str)).collect::<Vec<_>>())]);
        let row = |values: [String; 2]| vec!["Untitled".to_string(), values[0].clone(), values[1].clone()];
        let header = vec!["Name".to_string(), "Number".to_string(), "City".to_string()];
        // the rows in the opposite order of their pages
        let rows: Vec<Vec<String>> = std::iter::once(header.clone()).chain((0..n).rev().map(|i| row([i.to_string(), "Oslo".into()]))).collect();
        let got = pages_of_rows(&rows, &pages, |f| format!("# Untitled\n\nNumber: {f}\nCity: Oslo\n").into());
        assert!(got[0].is_none() && got[1..].iter().zip(ids.iter().rev()).all(|(a, b)| a.as_ref() == Some(b)));
        // no row has the values of a page
        let got = pages_of_rows(&rows, &pages, |f| format!("# Untitled\n\nNumber: {f}\nCity: Rome\n").into());
        assert!(got[1..].iter().zip(&ids).all(|(a, b)| a.as_ref() == Some(b)));
    }

    #[test]
    fn line_breaks_in_table_cells() {
        let j = |s: &str| join_table_rows(s).into_owned();
        // in a row, in several cells, and right after a cell border
        assert_eq!(
            j("| A | B |\n| --- | --- |\n| one\ntwo | x |\n| y | three\nfour |\n| z |\nfive |\n\nText\n"),
            "| A | B |\n| --- | --- |\n| one<br>two | x |\n| y | three<br>four |\n| z |<br>five |\n\nText\n"
        );
        // in the header, below a line of text
        assert_eq!(j("Text\n| A\n(mm) | B |\n| --- | --- |\n| 1 | 2 |\n"), "Text\n| A<br>(mm) | B |\n| --- | --- |\n| 1 | 2 |\n");
        // escaped borders don't count
        assert_eq!(j("| A | B |\n| --- | --- |\n| a \\| b\nc | d |\n"), "| A | B |\n| --- | --- |\n| a \\| b<br>c | d |\n");
        for same in [
            "| A | B |\n| --- | --- |\n| 1 | 2 |\nText | with | borders |\n",
            // short rows and rows without the last border
            "| A | B | C |\n| --- | --- | --- |\n| 1 |\n| 2 |\n| 3 | 4\n| 5 | 6 | 7 |\n",
            "```\n| A | B |\n| --- | --- |\n| one\ntwo | x |\n```\n",
            "| A | B |\n| --- | --- |\n| never closed\n\nText | x |\n",
            "A | B\n--- | ---\n1 | 2\n",
            "No table | here\n",
        ] {
            assert_eq!(j(same), same);
        }
        // a row can take 50 lines, not more
        let row = |lines: usize| format!("| A | B |\n| --- | --- |\n| a{} | x |\n", "\na".repeat(lines - 1));
        assert_eq!(j(&row(50)).lines().count(), 3);
        assert_eq!(j(&row(51)), row(51));
    }

    /// Without `MAX_ROW_LINES`, the time for these grows with the square of their length: this
    /// test would take hours.
    #[test]
    fn long_blocks_of_open_table_rows() {
        let n = 500_000;
        let (open, delimiter) = ("| a\n".repeat(n), "|-".repeat(2 * n) + "|\n");
        for text in [format!("{open}{delimiter}"), format!("{delimiter}{open}")] {
            assert!(join_table_rows(&text) == text);
        }
    }

    #[test]
    fn notion_names_and_csv() {
        assert_eq!(clean_name("Project plan 0123456789abcdef0123456789abcdef"), "Project plan");
        assert_eq!(clean_name("Plain name"), "Plain name");
        assert_eq!(clean_name("0123456789abcdef0123456789abcdef"), "0123456789abcdef0123456789abcdef");
        let rows = parse_csv("\u{feff}Name,Status,Notes\r\nAlpha,Done,\"multi\nline, with comma\"\r\n\"Quote \"\"x\"\"\",Open,\n\n");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1][2], "multi\nline, with comma");
        assert_eq!(rows[2][0], "Quote \"x\"");
        assert_eq!(rows[2][2], "");
    }

    #[test]
    fn wide_tables_get_column_widths() {
        let row = |cells: &[&str]| cells.iter().map(|c| c.to_string()).collect::<Vec<_>>();
        assert_eq!(column_widths(&[row(&["Name", "Status"]), row(&["Apollo", "Active"])], 2), None);
        let long = "x".repeat(200);
        let rows = [row(&["Name", "A", "B", "C", "D"]), row(&["Apollo mission", &long, &long, &long])];
        assert_eq!(column_widths(&rows, 5), Some(vec![150, 294, 294, 294, 90]));
        // sentences wrap: no need for more room
        let sentence = "a sentence of ordinary words that simply wraps in its column";
        assert_eq!(column_widths(&[row(&[sentence; 3])], 3), None);
        // many narrow columns fit as well
        assert_eq!(column_widths(&[row(&["yes"; 12])], 12), None);
    }

    #[test]
    fn notion_database_columns() {
        assert_eq!(column_kind(["3", "4.5", ""].into_iter()), "number");
        assert_eq!(column_kind(["December 1, 2026", "2026/12/03", "January 5, 2027 3:00 PM"].into_iter()), "date");
        assert_eq!(column_kind(["https://a.example", "http://b.example/x"].into_iter()), "url");
        assert_eq!(column_kind(["Active", "Paused", "Active"].into_iter()), "select");
        assert_eq!(column_kind(["Active", "Paused"].into_iter()), "text", "no value repeats");
        assert_eq!(column_kind(["Ben, Bo", "Ann", "Ann"].into_iter()), "multiselect");
        assert_eq!(column_kind(["Ben, Bo", "Ann"].into_iter()), "text", "no label repeats");
        let people: Vec<String> = (0..60).map(|i| format!("Person {}, Person {}", i % 30, (i + 1) % 30)).collect();
        assert_eq!(column_kind(people.iter().map(String::as_str)), "multiselect", "a team has more names than a select has states");
        assert_eq!(column_kind(["December 1, 2026", "open", "December 1, 2026"].into_iter()), "text", "a date is no list");
        assert_eq!(notion_date("December 1, 2026 → December 5, 2026"), chrono::NaiveDate::from_ymd_opt(2026, 12, 1));
        let keys = vec!["Status".to_string(), "Owner".to_string(), "Due date".to_string()];
        assert!(is_property_lines("Status: Active Owner: Ann Lee Due date: December 1, 2026", &keys));
        assert!(is_property_lines("Owner:", &keys));
        assert!(!is_property_lines("Status: Active and then some prose. Details: more", &keys[1..]));
        assert!(!is_property_lines("Details follow.", &keys));
    }

    #[test]
    fn decoding_and_front_matter() {
        assert_eq!(percent_decode("Setup-%20step%201-2.md"), "Setup- step 1-2.md");
        assert_eq!(percent_decode("%C3%A4rger%"), "ärger%");
        assert_eq!(percent_decode("ä%2"), "ä%2");
        let (t, l) = front_matter("title: \"A: b/c\"\nlabels: [\"x\", \"y\"]\nother: 1");
        assert_eq!(t.as_deref(), Some("A: b/c"));
        assert_eq!(l, vec!["x", "y"]);
        let (t, l) = front_matter("title: Plain title\ntags: a, b");
        assert_eq!(t.as_deref(), Some("Plain title"));
        assert_eq!(l, vec!["a", "b"]);
    }
}
