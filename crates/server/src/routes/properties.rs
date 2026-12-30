//! Page properties: typed key/value fields (text, number, date, person, select, multi-select, URL,
//! page link, files) shown in a panel above the page body. They are searchable, copied with the page,
//! exported as Markdown front matter, and properties reports can show and filter by them.

use std::collections::{BTreeMap, HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, Query, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{CurrentUser, MaybeUser};
use crate::authz::{Need, Principal, Role, archived_among, editable_among, require_page};
use crate::error::{ApiError, ApiResult};
use crate::routes::search::{filter_visible, visible_spaces};
use crate::routes::spaces::load_space;

pub const KINDS: &[&str] = &["text", "number", "date", "user", "select", "multiselect", "url", "page", "file"];
const MAX_PROPERTIES: usize = 50;
/// Persons in one property.
const MAX_PEOPLE: usize = 50;
/// Files in one property.
const MAX_FILES: usize = 50;
/// The longest value of a select property or label of a multi-select.
const MAX_LABEL: usize = 200;
/// The colours a value of a select or multi-select property can have.
pub const COLORS: &[&str] = &["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Property {
    #[serde(skip)]
    #[sqlx(default)]
    pub page_id: Uuid,
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub value: Option<Value>,
    #[serde(skip)]
    pub text_value: String,
    /// the person's name or the linked page's title (null when gone or not visible); for several
    /// persons their names in one text
    #[sqlx(default)]
    pub label: Option<String>,
    /// the name of each person when there are several (null: gone)
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<Option<String>>,
    /// the files of a file property
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<PropertyFile>,
    /// the colours chosen in the space for the value of a select property or the labels of a
    /// multi-select
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
}

/// An attachment of the page in a file property.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PropertyFile {
    pub id: Uuid,
    pub filename: String,
    pub media_type: String,
}

impl Property {
    /// The value as report text: names and titles for people and pages.
    pub fn display(&self) -> String {
        match self.kind.as_str() {
            "user" | "page" => self.label.clone().unwrap_or_default(),
            "file" => self.labels().join(LABEL_SEPARATOR),
            _ => self.text_value.clone(),
        }
    }

    /// Can it hold several values: a multi-select, files, or several persons?
    pub fn is_list(&self) -> bool {
        self.kind == "multiselect" || self.kind == "file" || !self.people.is_empty()
    }

    /// The labels of a multi-select, the value of a select, or the names of files or several persons.
    pub fn labels(&self) -> Vec<&str> {
        match self.kind.as_str() {
            "multiselect" => self.text_value.split(LABEL_SEPARATOR).filter(|l| !l.is_empty()).collect(),
            "file" => self.files.iter().map(|f| f.filename.as_str()).collect(),
            "select" => Some(self.text_value.as_str()).filter(|v| !v.is_empty()).into_iter().collect(),
            _ => self.people.iter().flatten().map(String::as_str).collect(),
        }
    }
}

/// Between the labels of a multi-select in its text. Labels have no commas, so the text can be
/// taken apart again.
const LABEL_SEPARATOR: &str = ", ";

/// The labels of a multi-select from a list or from text with commas, without blanks and
/// repeated ones, and their text. `None`: not a list of labels.
pub fn label_list(value: &Value) -> Option<(Vec<String>, String)> {
    let texts: Vec<&str> = match value {
        Value::String(s) => vec![s],
        Value::Array(a) => a.iter().map(Value::as_str).collect::<Option<_>>()?,
        _ => return None,
    };
    let mut seen = HashSet::new();
    let labels: Vec<String> = texts.iter().flat_map(|t| t.split(',')).map(clean_key).filter(|l| !l.is_empty() && seen.insert(l.to_lowercase())).collect();
    let text = labels.join(LABEL_SEPARATOR);
    Some((labels, text))
}

/// The ids of a person, page or file property: one as text, several persons and files as a list.
pub fn ids_in(value: Option<&Value>) -> Vec<Uuid> {
    let id = |v: &Value| v.as_str().and_then(|s| Uuid::parse_str(s.trim()).ok());
    match value {
        Some(Value::Array(a)) => a.iter().filter_map(id).collect(),
        Some(v) => id(v).into_iter().collect(),
        None => vec![],
    }
}

/// The value and text of a person property: one id stays plain text, several are a list.
pub fn people_value(people: &[(Uuid, String)]) -> (Option<Value>, String) {
    let value = match people {
        [] => None,
        [(id, _)] => Some(json!(id)),
        _ => Some(json!(people.iter().map(|(id, _)| id).collect::<Vec<_>>())),
    };
    (value, people.iter().map(|(_, name)| name.as_str()).collect::<Vec<_>>().join(LABEL_SEPARATOR))
}

/// Gives a file property these attachments of its page.
pub async fn set_files(state: &AppState, page: Uuid, key: &str, ids: &[Uuid]) -> sqlx::Result<()> {
    let (value, text) = files_value(state, page, ids).await?;
    sqlx::query("UPDATE page_properties SET value = $3, text_value = $4 WHERE page_id = $1 AND key = $2 AND kind = 'file'")
        .bind(page)
        .bind(key)
        .bind(value)
        .bind(text)
        .execute(&state.db)
        .await?;
    Ok(())
}

/// The file properties of a page and the ids of their files.
pub async fn file_lists(state: &AppState, page: Uuid) -> sqlx::Result<Vec<(String, Vec<Uuid>)>> {
    let rows: Vec<(String, Value)> = sqlx::query_as("SELECT key, value FROM page_properties WHERE page_id = $1 AND kind = 'file' AND value IS NOT NULL")
        .bind(page)
        .fetch_all(&state.db)
        .await?;
    Ok(rows.into_iter().map(|(key, value)| (key, ids_in(Some(&value)))).collect())
}

/// The value and text of a file property, without files that were deleted.
async fn files_value(state: &AppState, page: Uuid, ids: &[Uuid]) -> sqlx::Result<(Option<Value>, String)> {
    let files: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, filename FROM attachments WHERE id = ANY($1) AND page_id = $2 AND deleted_at IS NULL ORDER BY array_position($1, id)")
            .bind(ids)
            .bind(page)
            .fetch_all(&state.db)
            .await?;
    let (ids, names): (Vec<Uuid>, Vec<String>) = files.into_iter().unzip();
    Ok(((!ids.is_empty()).then(|| json!(ids)), names.join(LABEL_SEPARATOR)))
}

/// The properties of several pages, with names and titles resolved for `p` (pages `p`
/// can't see keep a null label).
pub async fn load_many(state: &AppState, p: &Principal, pages: &[Uuid]) -> ApiResult<HashMap<Uuid, Vec<Property>>> {
    let mut rows =
        sqlx::query_as::<_, Property>("SELECT page_id, key, kind, value, text_value FROM page_properties WHERE page_id = ANY($1) ORDER BY page_id, position")
            .bind(pages)
            .fetch_all(&state.db)
            .await?;
    let ids_of = |kind: &str| -> Vec<Uuid> { rows.iter().filter(|r| r.kind == kind).flat_map(|r| ids_in(r.value.as_ref())).collect() };
    let (user_ids, page_ids, file_ids) = (ids_of("user"), ids_of("page"), ids_of("file"));
    let mut files: HashMap<Uuid, PropertyFile> = HashMap::new();
    if !file_ids.is_empty() {
        let found: Vec<PropertyFile> = sqlx::query_as("SELECT id, filename, media_type FROM attachments WHERE id = ANY($1) AND deleted_at IS NULL")
            .bind(&file_ids)
            .fetch_all(&state.db)
            .await?;
        files.extend(found.into_iter().map(|f| (f.id, f)));
    }
    let mut names: HashMap<Uuid, String> = HashMap::new();
    if !user_ids.is_empty() {
        let found: Vec<(Uuid, String)> = sqlx::query_as("SELECT id, name FROM users WHERE id = ANY($1)").bind(&user_ids).fetch_all(&state.db).await?;
        names.extend(found);
    }
    if !page_ids.is_empty() {
        let found: Vec<(Uuid, Uuid, String)> = sqlx::query_as("SELECT id, space_id, title FROM pages WHERE id = ANY($1) AND deleted_at IS NULL AND NOT draft")
            .bind(&page_ids)
            .fetch_all(&state.db)
            .await?;
        let spaces = visible_spaces(state, p).await?;
        let pairs: Vec<(Uuid, Uuid)> = found.iter().map(|(id, space, _)| (*id, *space)).collect();
        let visible = filter_visible(state, p, &spaces, &pairs).await?;
        names.extend(found.into_iter().filter(|(id, _, _)| visible.contains(id)).map(|(id, _, title)| (id, title)));
    }
    let labelled: Vec<Uuid> = rows.iter().filter(|r| r.kind == "select" || r.kind == "multiselect").map(|r| r.page_id).collect();
    if !labelled.is_empty() {
        let spaces: HashMap<Uuid, Uuid> =
            sqlx::query_as("SELECT id, space_id FROM pages WHERE id = ANY($1)").bind(&labelled).fetch_all(&state.db).await?.into_iter().collect();
        let colors = colors_in(state, &spaces.values().copied().collect::<HashSet<_>>().into_iter().collect::<Vec<_>>()).await?;
        for r in rows.iter_mut().filter(|r| r.kind == "select" || r.kind == "multiselect") {
            if let Some(of_key) = spaces.get(&r.page_id).and_then(|space| colors.get(&(*space, r.key.to_lowercase()))) {
                r.colors = r.labels().into_iter().filter_map(|l| Some((l.to_string(), of_key.get(&l.to_lowercase())?.clone()))).collect();
            }
        }
    }
    let mut out: HashMap<Uuid, Vec<Property>> = HashMap::new();
    for r in &mut rows {
        if r.kind == "file" {
            r.files = ids_in(r.value.as_ref()).iter().filter_map(|id| files.get(id).cloned()).collect();
        }
        if r.kind == "user" || r.kind == "page" {
            let found: Vec<Option<String>> = ids_in(r.value.as_ref()).iter().map(|id| names.get(id).cloned()).collect();
            let known: Vec<&str> = found.iter().flatten().map(String::as_str).collect();
            r.label = (!known.is_empty()).then(|| known.join(LABEL_SEPARATOR));
            if found.len() > 1 {
                r.people = found;
            }
        }
    }
    for r in rows {
        out.entry(r.page_id).or_default().push(r);
    }
    Ok(out)
}

/// The colours chosen in these spaces: (space, name of the property) → value → colour. Names and
/// values are in lower case.
async fn colors_in(state: &AppState, spaces: &[Uuid]) -> sqlx::Result<HashMap<(Uuid, String), HashMap<String, String>>> {
    let rows: Vec<(Uuid, String, String, String)> =
        sqlx::query_as("SELECT space_id, key, value, color FROM property_colors WHERE space_id = ANY($1)").bind(spaces).fetch_all(&state.db).await?;
    let mut out: HashMap<(Uuid, String), HashMap<String, String>> = HashMap::new();
    for (space, key, value, color) in rows {
        out.entry((space, key)).or_default().insert(value, color);
    }
    Ok(out)
}

/// Gives a copy of a space the colours of the values its pages have.
pub async fn copy_colors(state: &AppState, from: Uuid, to: Uuid) -> sqlx::Result<()> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT DISTINCT pp.key, pp.kind, pp.text_value FROM page_properties pp JOIN pages pg ON pg.id = pp.page_id
         WHERE pg.space_id = $1 AND pp.kind IN ('select', 'multiselect') AND pp.text_value <> ''",
    )
    .bind(to)
    .fetch_all(&state.db)
    .await?;
    let colors = colors_in(state, &[from]).await?;
    for (key, kind, text) in rows {
        let key = key.to_lowercase();
        let Some(of_key) = colors.get(&(from, key.clone())) else { continue };
        for value in labels_of(&kind, &text).into_iter().map(str::to_lowercase) {
            let Some(color) = of_key.get(&value) else { continue };
            sqlx::query("INSERT INTO property_colors (space_id, key, value, color) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING")
                .bind(to)
                .bind(&key)
                .bind(&value)
                .bind(color)
                .execute(&state.db)
                .await?;
        }
    }
    Ok(())
}

/// The labels in the text of a multi-select, or the one value of a select.
fn labels_of<'a>(kind: &str, text: &'a str) -> Vec<&'a str> {
    if kind == "multiselect" { text.split(LABEL_SEPARATOR).filter(|l| !l.is_empty()).collect() } else { vec![text] }
}

pub async fn load(state: &AppState, p: &Principal, page: Uuid) -> ApiResult<Vec<Property>> {
    Ok(load_many(state, p, &[page]).await?.remove(&page).unwrap_or_default())
}

#[derive(Deserialize)]
pub struct PropertyIn {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub value: Value,
}

#[derive(Deserialize)]
pub struct PutProperties {
    properties: Vec<PropertyIn>,
}

/// Collapses whitespace in a key.
pub fn clean_key(k: &str) -> String {
    k.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Numbers as people write them: `3`, not `3.0`.
fn number_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", n as i64) } else { n.to_string() }
}

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::BadRequest(msg.into())
}

/// Checks a value against its type: `(stored value, searchable text)`; empty values are null.
async fn normalize(state: &AppState, p: &Principal, ws: Uuid, page: Uuid, key: &str, kind: &str, value: Value) -> ApiResult<(Option<Value>, String)> {
    if !KINDS.contains(&kind) {
        return Err(bad(format!("unknown property type \"{kind}\"")));
    }
    if kind == "multiselect" && !value.is_null() {
        let (labels, text) = label_list(&value).ok_or_else(|| bad(format!("\"{key}\": not a valid {kind} value")))?;
        if labels.iter().any(|l| l.chars().count() > MAX_LABEL) || text.chars().count() > 5000 {
            return Err(bad(format!("\"{key}\" is too long")));
        }
        return Ok(((!labels.is_empty()).then(|| json!(labels)), text));
    }
    if kind == "user"
        && let Value::Array(list) = &value
    {
        if list.len() > MAX_PEOPLE {
            return Err(ApiError::bad_t("\"{key}\" can have at most {count} people", &[("key", &key), ("count", &MAX_PEOPLE)]));
        }
        let mut ids: Vec<Uuid> = Vec::new();
        for v in list {
            let id = v.as_str().and_then(|s| Uuid::parse_str(s.trim()).ok()).ok_or_else(|| bad(format!("\"{key}\" must be a person")))?;
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        let names: HashMap<Uuid, String> = sqlx::query_as("SELECT id, name FROM users WHERE id = ANY($1) AND workspace_id = $2")
            .bind(&ids)
            .bind(ws)
            .fetch_all(&state.db)
            .await?
            .into_iter()
            .collect();
        let people: Option<Vec<(Uuid, String)>> = ids.into_iter().map(|id| Some((id, names.get(&id)?.clone()))).collect();
        return Ok(people_value(&people.ok_or_else(|| bad(format!("\"{key}\": unknown person")))?));
    }
    if kind == "file" && !value.is_null() {
        let list = match &value {
            Value::Array(list) => list.as_slice(),
            one => std::slice::from_ref(one),
        };
        let mut ids: Vec<Uuid> = Vec::new();
        for v in list {
            let id = v.as_str().and_then(|s| Uuid::parse_str(s.trim()).ok());
            let id = id.ok_or_else(|| ApiError::bad_t("\"{key}\" must be files attached to the page", &[("key", &key)]))?;
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.len() > MAX_FILES {
            return Err(ApiError::bad_t("\"{key}\" can have at most {count} files", &[("key", &key), ("count", &MAX_FILES)]));
        }
        // one that was deleted in the meantime is left out, one of another page is a mistake
        let known: i64 =
            sqlx::query_scalar("SELECT count(*) FROM attachments WHERE id = ANY($1) AND page_id = $2").bind(&ids).bind(page).fetch_one(&state.db).await?;
        if known != ids.len() as i64 {
            return Err(ApiError::bad_t("\"{key}\" must be files attached to the page", &[("key", &key)]));
        }
        return Ok(files_value(state, page, &ids).await?);
    }
    let s = match &value {
        Value::Null => return Ok((None, String::new())),
        Value::String(s) if s.trim().is_empty() => return Ok((None, String::new())),
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) if kind == "number" || kind == "text" || kind == "select" => n.to_string(),
        _ => return Err(bad(format!("\"{key}\": not a valid {kind} value"))),
    };
    Ok(match kind {
        "text" => {
            if s.chars().count() > 5000 {
                return Err(bad(format!("\"{key}\" is too long")));
            }
            (Some(Value::String(s.clone())), s)
        }
        "select" => {
            if s.chars().count() > MAX_LABEL {
                return Err(bad(format!("\"{key}\" is too long")));
            }
            (Some(Value::String(s.clone())), s)
        }
        "number" => {
            let n: f64 = s.replace(['\'', '_'], "").parse().ok().filter(|n: &f64| n.is_finite()).ok_or_else(|| bad(format!("\"{key}\" must be a number")))?;
            let v = if n.fract() == 0.0 && n.abs() < 1e15 { json!(n as i64) } else { json!(n) };
            (Some(v), number_text(n))
        }
        "date" => {
            let d = chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d").map_err(|_| bad(format!("\"{key}\" must be a date (YYYY-MM-DD)")))?;
            let t = d.format("%Y-%m-%d").to_string();
            (Some(Value::String(t.clone())), t)
        }
        "url" => {
            let lower = s.to_lowercase();
            if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:"))
                || s.chars().any(char::is_whitespace)
                || s.len() > 2000
            {
                return Err(bad(format!("\"{key}\" must be a web address (https://…)")));
            }
            (Some(Value::String(s.clone())), s)
        }
        "user" => {
            let id = Uuid::parse_str(&s).map_err(|_| bad(format!("\"{key}\" must be a person")))?;
            let name: Option<String> =
                sqlx::query_scalar("SELECT name FROM users WHERE id = $1 AND workspace_id = $2").bind(id).bind(ws).fetch_optional(&state.db).await?;
            let name = name.ok_or_else(|| bad(format!("\"{key}\": unknown person")))?;
            (Some(Value::String(id.to_string())), name)
        }
        "page" => {
            let id = Uuid::parse_str(&s).map_err(|_| bad(format!("\"{key}\" must be a page")))?;
            if require_page(state, p, id, Need::View).await.is_err() {
                return Err(bad(format!("\"{key}\": unknown page")));
            }
            // no title in the search text: readers of this page may not see the other one
            (Some(Value::String(id.to_string())), String::new())
        }
        _ => unreachable!(),
    })
}

/// Validates and stores a page's properties (replacing all of them). Shared by the API, page
/// copies and imports.
pub async fn save(state: &AppState, p: &Principal, ws: Uuid, page: Uuid, props: Vec<PropertyIn>) -> ApiResult<()> {
    if props.len() > MAX_PROPERTIES {
        return Err(bad(format!("a page can have at most {MAX_PROPERTIES} properties")));
    }
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for prop in props {
        let key = clean_key(&prop.key);
        if key.is_empty() || key.chars().count() > 100 {
            return Err(bad("property names need 1 to 100 characters"));
        }
        if !seen.insert(key.to_lowercase()) {
            return Err(bad(format!("\"{key}\" appears twice")));
        }
        let (value, text) = normalize(state, p, ws, page, &key, &prop.kind, prop.value).await?;
        rows.push((key, prop.kind, value, text));
    }
    let mut tx = state.db.begin().await?;
    sqlx::query("DELETE FROM page_properties WHERE page_id = $1").bind(page).execute(&mut *tx).await?;
    for (i, (key, kind, value, text)) in rows.into_iter().enumerate() {
        sqlx::query("INSERT INTO page_properties (page_id, position, key, kind, value, text_value) VALUES ($1, $2, $3, $4, $5, $6)")
            .bind(page)
            .bind(i as i32)
            .bind(key)
            .bind(kind)
            .bind(value)
            .bind(text)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    state.search.enqueue(page);
    Ok(())
}

/// `GET /api/pages/{id}/properties`
pub async fn get(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(id): Path<Uuid>) -> ApiResult<Json<Value>> {
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, id, Need::View).await?;
    Ok(Json(json!({ "properties": load(&state, &p, id).await? })))
}

/// `PUT /api/pages/{id}/properties` `{properties: [{key, type, value}]}` (replaces all)
pub async fn put(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<Uuid>,
    Json(req): Json<PutProperties>,
) -> ApiResult<Json<Value>> {
    let ws = user.workspace_id;
    let p = Principal::load(&state, Some(user)).await?;
    require_page(&state, &p, id, Need::Edit).await?;
    save(&state, &p, ws, id, req.properties).await?;
    Ok(Json(json!({ "properties": load(&state, &p, id).await? })))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyUse {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    pages: usize,
    /// the most used text and select values, and labels of multi-selects
    values: Vec<String>,
    /// the colours chosen for these values
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    colors: BTreeMap<String, String>,
}

/// `GET /api/spaces/{key}/properties`: property names used on pages of a space (that the
/// caller can see), most used first, with their common values, for suggestions.
pub async fn space_keys(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(key): Path<String>) -> ApiResult<Json<Vec<KeyUse>>> {
    let p = Principal::load(&state, user).await?;
    let (space, _) = load_space(&state, &p, &key).await?;
    let rows: Vec<(Uuid, String, String, String)> = sqlx::query_as(
        "SELECT pp.page_id, pp.key, pp.kind, pp.text_value FROM page_properties pp JOIN pages pg ON pg.id = pp.page_id
         WHERE pg.space_id = $1 AND pg.deleted_at IS NULL ORDER BY pg.updated_at DESC LIMIT 5000",
    )
    .bind(space.id)
    .fetch_all(&state.db)
    .await?;
    let spaces = visible_spaces(&state, &p).await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.0, space.id)).collect();
    let visible = filter_visible(&state, &p, &spaces, &pairs).await?;
    struct Acc {
        key: String,
        kinds: HashMap<String, usize>,
        pages: usize,
        values: HashMap<String, usize>,
    }
    let mut by_key: HashMap<String, Acc> = HashMap::new();
    for (_, key, kind, text) in rows.into_iter().filter(|r| visible.contains(&r.0)) {
        let a = by_key.entry(key.to_lowercase()).or_insert_with(|| Acc { key: key.clone(), kinds: HashMap::new(), pages: 0, values: HashMap::new() });
        a.pages += 1;
        if kind == "multiselect" {
            for label in text.split(LABEL_SEPARATOR).filter(|l| !l.is_empty()) {
                *a.values.entry(label.to_string()).or_default() += 1;
            }
        } else if (kind == "select" || kind == "text") && !text.is_empty() && text.chars().count() <= 100 {
            *a.values.entry(text).or_default() += 1;
        }
        *a.kinds.entry(kind).or_default() += 1;
    }
    let chosen = colors_in(&state, &[space.id]).await?;
    let mut out: Vec<KeyUse> = by_key
        .into_iter()
        .map(|(lower, a)| {
            let kind = a.kinds.into_iter().max_by(|x, y| x.1.cmp(&y.1).then_with(|| y.0.cmp(&x.0))).map(|(k, _)| k).unwrap_or_else(|| "text".into());
            let mut values: Vec<(String, usize)> = a.values.into_iter().collect();
            values.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.to_lowercase().cmp(&y.0.to_lowercase())));
            let values: Vec<String> = values.into_iter().take(30).map(|(v, _)| v).collect();
            let of_key = chosen.get(&(space.id, lower));
            let colors = values.iter().filter_map(|v| Some((v.clone(), of_key?.get(&v.to_lowercase())?.clone()))).collect();
            KeyUse { key: a.key, kind, pages: a.pages, values, colors }
        })
        .collect();
    out.sort_by(|x, y| y.pages.cmp(&x.pages).then_with(|| x.key.to_lowercase().cmp(&y.key.to_lowercase())));
    Ok(Json(out))
}

/// A page of a space with a value in a select or multi-select property.
struct Holder {
    page: Uuid,
    key: String,
    kind: String,
    text: String,
    /// may the caller edit the page?
    editable: bool,
}

impl Holder {
    fn labels(&self) -> Vec<&str> {
        labels_of(&self.kind, &self.text)
    }
}

/// The pages of a space that the caller sees and that have a value in this property.
async fn holders(state: &AppState, p: &Principal, space: Uuid, property: &str) -> ApiResult<Vec<Holder>> {
    let rows: Vec<(Uuid, String, String, String)> = sqlx::query_as(
        "SELECT pp.page_id, pp.key, pp.kind, pp.text_value FROM page_properties pp JOIN pages pg ON pg.id = pp.page_id
         WHERE pg.space_id = $1 AND pg.deleted_at IS NULL AND lower(pp.key) = lower($2) AND pp.kind IN ('select', 'multiselect') AND pp.text_value <> ''
         ORDER BY pp.page_id",
    )
    .bind(space)
    .bind(property)
    .fetch_all(&state.db)
    .await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.0, space)).collect();
    let visible = filter_visible(state, p, &visible_spaces(state, p).await?, &pairs).await?;
    let archived = archived_among(state, &pairs.iter().map(|(id, _)| *id).collect::<Vec<_>>()).await?;
    let editable = editable_among(state, p, &pairs).await?;
    Ok(rows
        .into_iter()
        .filter(|r| visible.contains(&r.0))
        .map(|(page, key, kind, text)| Holder { page, key, kind, text, editable: editable.contains(&page) && !archived.contains(&page) })
        .collect())
}

#[derive(Deserialize)]
pub struct OptionsQuery {
    property: String,
    /// values to list as well when no page has them, if a colour was chosen for them (separated
    /// by commas): the empty columns of a board
    also: Option<String>,
}

/// A value in use in a select or multi-select property.
#[derive(Serialize)]
pub struct PropertyOption {
    value: String,
    /// the colour chosen for it (null: from its text)
    color: Option<String>,
    /// the pages with it that the caller sees, and how many of them the caller may edit
    pages: usize,
    editable: usize,
}

/// `GET /api/spaces/{key}/properties/options?property=`: the values of a select or multi-select
/// property on the pages of a space that the caller sees, by name.
pub async fn options(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(key): Path<String>,
    Query(q): Query<OptionsQuery>,
) -> ApiResult<Json<Vec<PropertyOption>>> {
    let p = Principal::load(&state, user).await?;
    let (space, _) = load_space(&state, &p, &key).await?;
    let property = clean_key(&q.property);
    // by the value in lower case; the most used spelling is shown
    let mut found: HashMap<String, (HashMap<String, usize>, usize)> = HashMap::new();
    for h in holders(&state, &p, space.id, &property).await? {
        for label in h.labels() {
            let (spellings, editable) = found.entry(label.to_lowercase()).or_default();
            *spellings.entry(label.to_string()).or_default() += 1;
            *editable += usize::from(h.editable);
        }
    }
    let colors = colors_in(&state, &[space.id]).await?.remove(&(space.id, property.to_lowercase())).unwrap_or_default();
    let unused: Vec<(String, PropertyOption)> = q
        .also
        .iter()
        .flat_map(|v| v.split(','))
        .map(|v| (v.trim().to_lowercase(), v.trim()))
        .filter(|(lower, _)| !found.contains_key(lower))
        .filter_map(|(lower, v)| {
            let color = Some(colors.get(&lower)?.clone());
            Some((lower, PropertyOption { value: v.to_string(), color, pages: 0, editable: 0 }))
        })
        .collect();
    let mut out: Vec<(String, PropertyOption)> = found
        .into_iter()
        .map(|(lower, (spellings, editable))| {
            let pages = spellings.values().sum();
            let value = spellings.into_iter().max_by(|x, y| x.1.cmp(&y.1).then_with(|| y.0.cmp(&x.0))).map(|(v, _)| v).unwrap_or_default();
            let color = colors.get(&lower).cloned();
            (lower, PropertyOption { value, color, pages, editable })
        })
        .chain(unused)
        .collect();
    out.sort_by(|x, y| x.0.cmp(&y.0));
    Ok(Json(out.into_iter().map(|(_, o)| o).collect()))
}

/// The name of a property and one of its values, both in lower case.
fn option_of(property: &str, value: &str) -> ApiResult<(String, String)> {
    let (property, value) = (clean_key(property).to_lowercase(), value.trim().to_lowercase());
    if property.is_empty() || property.chars().count() > 100 || value.is_empty() || value.chars().count() > MAX_LABEL {
        return Err(ApiError::bad("name a property and one of its values"));
    }
    Ok((property, value))
}

#[derive(Deserialize)]
pub struct OptionColor {
    property: String,
    value: String,
    /// null: back to the one from the text
    color: Option<String>,
}

/// `PUT /api/spaces/{key}/properties/options` `{property, value, color}`: the colour of a value
/// everywhere in the space (space editors).
pub async fn set_option_color(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(key): Path<String>,
    Json(req): Json<OptionColor>,
) -> ApiResult<Json<Value>> {
    let p = Principal::load(&state, Some(user)).await?;
    let (space, role) = load_space(&state, &p, &key).await?;
    if role < Role::Editor {
        return Err(ApiError::Forbidden);
    }
    let (property, value) = option_of(&req.property, &req.value)?;
    match &req.color {
        Some(color) if !COLORS.contains(&color.as_str()) => return Err(ApiError::bad("unknown colour")),
        Some(color) => {
            sqlx::query(
                "INSERT INTO property_colors (space_id, key, value, color) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (space_id, key, value) DO UPDATE SET color = EXCLUDED.color",
            )
            .bind(space.id)
            .bind(&property)
            .bind(&value)
            .bind(color)
            .execute(&state.db)
            .await?;
        }
        None => {
            sqlx::query("DELETE FROM property_colors WHERE space_id = $1 AND key = $2 AND value = $3")
                .bind(space.id)
                .bind(&property)
                .bind(&value)
                .execute(&state.db)
                .await?;
        }
    }
    Ok(Json(json!({ "color": req.color })))
}

#[derive(Deserialize)]
pub struct OptionChange {
    property: String,
    value: String,
    /// the new name, which can be another value in use (both become one); null: take it off the pages
    to: Option<String>,
    /// the colour of the new name, unless it is another value in use; without it, that of the old one
    color: Option<String>,
}

/// `POST /api/spaces/{key}/properties/options` `{property, value, to, color}`: renames a value on the
/// pages of a space, or takes it off them. Only the pages that the caller may edit are changed;
/// the answer counts them and those the caller sees but may not edit.
pub async fn change_option(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(key): Path<String>,
    Json(req): Json<OptionChange>,
) -> ApiResult<Json<Value>> {
    let (ws, me) = (user.workspace_id, user.id);
    let p = Principal::load(&state, Some(user)).await?;
    let (space, role) = load_space(&state, &p, &key).await?;
    if role < Role::Editor {
        return Err(ApiError::Forbidden);
    }
    let (property, from) = option_of(&req.property, &req.value)?;
    let to = req.to.as_deref().map(clean_key);
    if to.as_ref().is_some_and(|t| t.is_empty() || t.chars().count() > MAX_LABEL) {
        return Err(ApiError::bad_t("a value needs 1 to {count} characters", &[("count", &MAX_LABEL)]));
    }
    if req.color.as_ref().is_some_and(|c| !COLORS.contains(&c.as_str())) {
        return Err(ApiError::bad("unknown colour"));
    }
    let all = holders(&state, &p, space.id, &property).await?;
    let has = |h: &Holder, value: &str| h.labels().iter().any(|l| l.to_lowercase() == value);
    // a value in use keeps the colour it has
    let merged = to.as_ref().is_some_and(|t| all.iter().any(|h| has(h, &t.to_lowercase())));
    let found: Vec<Holder> = all.into_iter().filter(|h| has(h, &from)).collect();
    if to.as_ref().is_some_and(|t| t.contains(',')) && found.iter().any(|h| h.kind == "multiselect") {
        return Err(ApiError::bad("a value of a multi-select can't contain a comma"));
    }
    let kept = found.iter().filter(|h| !h.editable).count();
    let mut changed: Vec<Uuid> = Vec::new();
    let mut tx = state.db.begin().await?;
    for h in found.iter().filter(|h| h.editable) {
        let mut seen = HashSet::new();
        let labels: Vec<&str> = h
            .labels()
            .into_iter()
            .filter_map(|l| if l.to_lowercase() == from { to.as_deref() } else { Some(l) })
            .filter(|l| seen.insert(l.to_lowercase()))
            .collect();
        let text = labels.join(LABEL_SEPARATOR);
        let value = match labels.first() {
            None => None,
            Some(_) if h.kind == "multiselect" => Some(json!(labels)),
            Some(one) => Some(json!(one)),
        };
        // not on a page whose value was changed in the meantime
        let done = sqlx::query("UPDATE page_properties SET value = $5, text_value = $6 WHERE page_id = $1 AND key = $2 AND kind = $3 AND text_value = $4")
            .bind(h.page)
            .bind(&h.key)
            .bind(&h.kind)
            .bind(&h.text)
            .bind(value)
            .bind(&text)
            .execute(&mut *tx)
            .await?;
        if done.rows_affected() > 0 {
            changed.push(h.page);
        }
    }
    if let Some(to) = to.as_ref().filter(|_| !merged) {
        // the old name keeps its colour, for pages that still have it; one left from an earlier use
        // of the new name goes
        sqlx::query(
            "INSERT INTO property_colors (space_id, key, value, color)
             SELECT $1, $2, $4, c FROM (SELECT COALESCE($5, (SELECT color FROM property_colors WHERE space_id = $1 AND key = $2 AND value = $3)) AS c) x
             WHERE c IS NOT NULL ON CONFLICT (space_id, key, value) DO UPDATE SET color = EXCLUDED.color",
        )
        .bind(space.id)
        .bind(&property)
        .bind(&from)
        .bind(to.to_lowercase())
        .bind(&req.color)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    for page in &changed {
        state.search.enqueue(*page);
    }
    let what = json!({"property": property, "value": req.value, "to": to, "pages": changed.len()});
    crate::audit::log(&state, ws, Some(me), "property.value", Some("space"), Some(space.id), what).await;
    Ok(Json(json!({ "changed": changed.len(), "kept": kept })))
}

/// How many pages a report looks at, and so the most that one change of a column is for.
const MAX_RENAMED: usize = 2000;

#[derive(Deserialize)]
pub struct Rename {
    pages: Vec<Uuid>,
    property: String,
    to: String,
}

/// `POST /api/reports/properties/rename` `{pages, property, to}`: gives a property another name on the
/// pages of a report. Only those that the caller may edit are changed; the answer counts them and
/// those with the property that the caller sees but may not edit.
pub async fn rename(State(state): State<AppState>, CurrentUser(user): CurrentUser, Json(req): Json<Rename>) -> ApiResult<Json<Value>> {
    let (ws, me) = (user.workspace_id, user.id);
    let p = Principal::load(&state, Some(user)).await?;
    let (from, to) = (clean_key(&req.property), clean_key(&req.to));
    if to.is_empty() || to.chars().count() > 100 {
        return Err(bad("property names need 1 to 100 characters"));
    }
    if req.pages.len() > MAX_RENAMED {
        return Err(bad(format!("at most {MAX_RENAMED} pages at once")));
    }
    let rows: Vec<(Uuid, Uuid, bool)> = sqlx::query_as(
        "SELECT pp.page_id, pg.space_id, lower($3) <> lower($2) AND EXISTS (SELECT 1 FROM page_properties o WHERE o.page_id = pp.page_id AND lower(o.key) = lower($3))
         FROM page_properties pp JOIN pages pg ON pg.id = pp.page_id
         WHERE pp.page_id = ANY($1) AND pg.workspace_id = $4 AND pg.deleted_at IS NULL AND lower(pp.key) = lower($2)",
    )
    .bind(&req.pages)
    .bind(&from)
    .bind(&to)
    .bind(ws)
    .fetch_all(&state.db)
    .await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.0, r.1)).collect();
    let visible = filter_visible(&state, &p, &visible_spaces(&state, &p).await?, &pairs).await?;
    let archived = archived_among(&state, &pairs.iter().map(|(id, _)| *id).collect::<Vec<_>>()).await?;
    let editable = editable_among(&state, &p, &pairs).await?;
    let (mine, others): (Vec<_>, Vec<_>) =
        rows.into_iter().filter(|r| visible.contains(&r.0)).partition(|r| editable.contains(&r.0) && !archived.contains(&r.0));
    if mine.iter().any(|r| r.2) {
        return Err(ApiError::conflict_t("some of these pages already have a property named {name}", &[("name", &to)]));
    }
    let ids: Vec<Uuid> = mine.iter().map(|r| r.0).collect();
    let mut spaces: Vec<Uuid> = mine.iter().map(|r| r.1).collect();
    spaces.sort();
    spaces.dedup();
    let mut tx = state.db.begin().await?;
    // (not on a page that got a property of that name in the meantime)
    let changed: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE page_properties pp SET key = $3 WHERE page_id = ANY($1) AND lower(key) = lower($2)
         AND (lower($3) = lower($2) OR NOT EXISTS (SELECT 1 FROM page_properties o WHERE o.page_id = pp.page_id AND lower(o.key) = lower($3))) RETURNING page_id",
    )
    .bind(&ids)
    .bind(&from)
    .bind(&to)
    .fetch_all(&mut *tx)
    .await?;
    // the values keep their colours; the old name does too, for the pages of other reports
    let (from_key, to_key) = (from.to_lowercase(), to.to_lowercase());
    if from_key != to_key {
        // those from an earlier use of the new name go, unless other pages of the space have it
        sqlx::query(
            "DELETE FROM property_colors c WHERE space_id = ANY($1) AND key = $2 AND NOT EXISTS
             (SELECT 1 FROM page_properties pp JOIN pages pg ON pg.id = pp.page_id
              WHERE pg.space_id = c.space_id AND pg.deleted_at IS NULL AND lower(pp.key) = lower($3) AND pp.page_id <> ALL($4))",
        )
        .bind(&spaces)
        .bind(&to_key)
        .bind(&to)
        .bind(&changed)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO property_colors (space_id, key, value, color) SELECT space_id, $3, value, color FROM property_colors
             WHERE space_id = ANY($1) AND key = $2 ON CONFLICT (space_id, key, value) DO NOTHING",
        )
        .bind(&spaces)
        .bind(&from_key)
        .bind(&to_key)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    for page in &changed {
        state.search.enqueue(*page);
    }
    crate::audit::log(&state, ws, Some(me), "property.rename", None, None, json!({"property": from, "to": to, "pages": changed.len()})).await;
    Ok(Json(json!({ "property": to, "changed": changed.len(), "kept": others.len() })))
}

/// One condition of a properties report filter (`Status = Done; Effort >= 3`).
#[derive(Debug, PartialEq)]
pub struct Condition {
    key: String,
    op: &'static str,
    value: String,
}

/// Parses `key op value` conditions separated by `;` (ops: `=`, `!=`, `~` contains, `<`,
/// `<=`, `>`, `>=`). Unparseable parts are ignored.
pub fn parse_conditions(s: &str) -> Vec<Condition> {
    const OPS: [&str; 7] = ["!=", "<=", ">=", "=", "~", "<", ">"];
    s.split(';')
        .filter_map(|part| {
            // the first operator in the text (keys rarely contain these characters)
            let (at, op) = OPS.iter().filter_map(|op| part.find(op).map(|i| (i, *op))).min_by(|a, b| a.0.cmp(&b.0).then(b.1.len().cmp(&a.1.len())))?;
            let key = clean_key(&part[..at]);
            let value = part[at + op.len()..].trim().trim_matches('"').trim().to_string();
            (!key.is_empty()).then_some(Condition { key, op, value })
        })
        .collect()
}

/// Whether a page's properties (key → display text) meet every condition. Numbers compare
/// as numbers, everything else case-insensitively (ISO dates sort as text). `=` and `!=`
/// can have several values, `Status = Done | Waiting`: one of them is enough, and an empty one
/// stands for pages without a value.
pub fn matches(props: &[(String, String)], typed: &[Property], conds: &[Condition]) -> bool {
    conds.iter().all(|c| {
        let key = c.key.to_lowercase();
        let v = props.iter().find(|(k, _)| k.to_lowercase() == key).map(|(_, v)| v.as_str());
        let several: Vec<&str> = if matches!(c.op, "=" | "!=") && c.value.contains('|') { c.value.split('|').map(str::trim).collect() } else { vec![] };
        let or_none = several.contains(&"");
        let Some(v) = v.filter(|v| !v.is_empty()) else {
            // a missing value is only "not equal"
            return (c.op == "!=" && !c.value.is_empty() && !or_none) || (c.op == "=" && (c.value.is_empty() || or_none));
        };
        let a = v.to_lowercase();
        let compare = |value: &str| match (v.trim().parse::<f64>(), value.parse::<f64>()) {
            (Ok(x), Ok(y)) => x.partial_cmp(&y),
            _ => Some(a.cmp(&value.to_lowercase())),
        };
        let ord = compare(&c.value);
        // the whole text is a value too: it can have a `|` itself
        let any = |is: &dyn Fn(&str) -> bool| is(&c.value) || several.iter().any(|v| !v.is_empty() && is(v));
        let typed = typed.iter().find(|t| t.key.to_lowercase() == key);
        // a multi-select also equals each of its labels, several persons each of them, and a text
        // like `Ann, Ben` each name in it
        let labels: Vec<String> = match typed {
            Some(t) if t.kind != "text" => t.labels().into_iter().map(str::to_lowercase).collect(),
            _ => a.split(LABEL_SEPARATOR).map(|l| l.trim().to_string()).collect(),
        };
        let is = |value: &str| {
            let b = value.to_lowercase();
            a == b || compare(value) == Some(std::cmp::Ordering::Equal) || labels.contains(&b)
        };
        match c.op {
            "=" => any(&is),
            "!=" => !any(&is),
            "~" => a.contains(&c.value.to_lowercase()),
            "<" => ord == Some(std::cmp::Ordering::Less),
            "<=" => matches!(ord, Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)),
            ">" => ord == Some(std::cmp::Ordering::Greater),
            ">=" => matches!(ord, Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal)),
            _ => false,
        }
    })
}

/// Properties from Markdown front matter: our own export's `properties: {…}` flow mapping
/// and any other plain `key: value` line (Obsidian style). Types are inferred: numbers,
/// ISO dates, web addresses and lists of labels; everything else is text.
pub fn from_front_matter(fm: &str) -> Vec<PropertyIn> {
    const RESERVED: [&str; 7] = ["title", "labels", "tags", "created", "updated", "aliases", "properties"];
    let mut out: Vec<PropertyIn> = Vec::new();
    let mut push = |key: &str, v: Value| {
        let key = clean_key(key);
        if key.is_empty() || key.chars().count() > 100 || out.iter().any(|p| p.key.eq_ignore_ascii_case(&key)) || out.len() >= MAX_PROPERTIES {
            return;
        }
        let (kind, value) = match v {
            Value::Number(n) => ("number", Value::Number(n)),
            Value::Bool(b) => ("text", Value::String(if b { "yes" } else { "no" }.into())),
            Value::String(s) => {
                let s = s.trim().to_string();
                let lower = s.to_lowercase();
                if chrono::NaiveDate::parse_from_str(&s, "%Y-%m-%d").is_ok() {
                    ("date", Value::String(s))
                } else if (lower.starts_with("https://") || lower.starts_with("http://")) && !s.contains(char::is_whitespace) {
                    ("url", Value::String(s))
                } else if s.parse::<f64>().is_ok_and(f64::is_finite) {
                    ("number", Value::String(s))
                } else {
                    ("text", Value::String(s))
                }
            }
            Value::Array(_) if label_list(&v).is_some_and(|(labels, _)| !labels.is_empty()) => ("multiselect", v),
            _ => return,
        };
        out.push(PropertyIn { key, kind: kind.into(), value });
    };
    for line in fm.lines() {
        // only top-level keys (nested YAML is skipped)
        if line.starts_with([' ', '\t', '-', '#']) {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else { continue };
        let (k, v) = (k.trim(), v.trim());
        if k.eq_ignore_ascii_case("properties") {
            if let Ok(Ordered(fields)) = serde_json::from_str::<Ordered>(v) {
                for (k, v) in fields {
                    push(&k, v);
                }
            }
            continue;
        }
        if v.is_empty() || RESERVED.contains(&k.to_lowercase().as_str()) || v.starts_with(['[', '{', '|', '>', '&', '*']) {
            continue;
        }
        let v = serde_json::from_str::<Value>(v)
            .ok()
            .filter(|v| !v.is_object() && !v.is_array())
            .unwrap_or_else(|| Value::String(v.trim_matches(['\'', '"']).to_string()));
        push(k.trim_matches(['\'', '"']), v);
    }
    out
}

/// A JSON object's fields in their written order.
struct Ordered(Vec<(String, Value)>);

impl<'de> Deserialize<'de> for Ordered {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Fields;
        impl<'de> serde::de::Visitor<'de> for Fields {
            type Value = Ordered;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut m: A) -> Result<Ordered, A::Error> {
                let mut out = Vec::new();
                while let Some(entry) = m.next_entry::<String, Value>()? {
                    out.push(entry);
                }
                Ok(Ordered(out))
            }
        }
        d.deserialize_map(Fields)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn props(p: &[(&str, &str)]) -> Vec<(String, String)> {
        p.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn conditions() {
        let c = parse_conditions("Status = Done; Effort >= 3 ; Owner ~ ann; Due < 2026-12-01; Phase != \"Beta\"; junk");
        assert_eq!(c.len(), 5);
        assert_eq!(c[1], Condition { key: "Effort".into(), op: ">=", value: "3".into() });
        assert_eq!(c[4].value, "Beta");
        let page = props(&[("status", "done"), ("Effort", "12"), ("Owner", "Ann Lee"), ("Due", "2026-11-30")]);
        assert!(matches(&page, &[], &c), "numbers compare as numbers (12 >= 3), dates as text");
        assert!(!matches(&page, &[], &parse_conditions("Effort < 4")));
        assert!(matches(&page, &[], &parse_conditions("Effort = 12.0")));
        assert!(matches(&page, &[], &parse_conditions("Phase != Beta")), "a missing value is not equal");
        assert!(!matches(&page, &[], &parse_conditions("Phase = Beta")));
        assert!(matches(&page, &[], &parse_conditions("Phase =")), "empty means unset");
        assert!(!matches(&page, &[], &parse_conditions("Status =")));
    }

    #[test]
    fn conditions_with_several_values() {
        let page = props(&[("Status", "Done"), ("Effort", "12"), ("Team", "Ann Lee, Ben"), ("Code", "a | b")]);
        let ok = |c: &str| matches(&page, &[], &parse_conditions(c));
        assert!(ok("Status = Waiting | done"));
        assert!(!ok("Status = Waiting | In progress"));
        assert!(!ok("Status != Waiting | Done"));
        assert!(ok("Status != Waiting | In progress"));
        assert!(ok("Effort = 3 | 12.0"));
        assert!(ok("Team = zoe | ben") && ok("Team = ann lee") && !ok("Team = ann"), "each name in a text");
        assert!(ok("Phase = Beta | ") && !ok("Phase != Beta | "), "no value");
        assert!(!ok("Phase = Beta | Gamma") && !ok("Status = Beta | "));
        assert!(ok("Code = a | b") && ok("Code ~ a | b"), "a value can have the sign itself");
        assert!(matches(&props(&[("Öncelik", "Yüksek")]), &[], &parse_conditions("öncelik = yüksek")));
    }

    #[test]
    fn front_matter_properties() {
        let p = from_front_matter(
            "title: \"Plan\"\ntags: [a]\nproperties: {\"Status\": \"Done\", \"Effort\": 3, \"Team\": [\"Ann\", \"Ben\"], \"Odd\": [1]}\nstatus: ignored-dup\ndue: 2026-12-01\nsource: https://example.com/x\nrating: 4.5\nnested:\n  child: 1\ndraft: true",
        );
        let got: Vec<(String, String, Value)> = p.into_iter().map(|p| (p.key, p.kind, p.value)).collect();
        assert_eq!(
            got,
            vec![
                ("Status".into(), "text".into(), json!("Done")),
                ("Effort".into(), "number".into(), json!(3)),
                ("Team".into(), "multiselect".into(), json!(["Ann", "Ben"])),
                ("due".into(), "date".into(), json!("2026-12-01")),
                ("source".into(), "url".into(), json!("https://example.com/x")),
                ("rating".into(), "number".into(), json!(4.5)),
                ("draft".into(), "text".into(), json!("yes")),
            ]
        );
    }
}
