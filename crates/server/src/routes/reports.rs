//! Live queries behind Confluence's report macros: pages by label (`contentbylabel`),
//! recently updated pages (`recently-updated`), page properties reports (`detailssummary`,
//! `content-report-table`), task reports (`tasks-report-macro`) and decision logs (`decisionreport`). Every result is filtered
//! by what the caller may see.

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Query, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
use wikicraft_doc_model::{Node, nodes, text};

use crate::app::AppState;
use crate::auth::MaybeUser;
use crate::authz::Principal;
use crate::error::{ApiError, ApiResult};
use crate::i18n::tr;
use crate::routes::properties::{self as page_props, Property};
use crate::routes::report_totals;
use crate::routes::search::{filter_visible, visible_spaces};
use crate::routes::spaces::workspace_of;

#[derive(Deserialize, Default)]
pub struct ReportQuery {
    /// comma-separated labels
    labels: Option<String>,
    /// comma-separated space keys (empty = all visible spaces)
    spaces: Option<String>,
    /// `all` = every label must match (default: any)
    operator: Option<String>,
    /// `title` | `updated` (default) | `created`
    sort: Option<String>,
    max: Option<i64>,
    /// tasks: `open` (default) | `done` | `all`
    status: Option<String>,
    /// properties: conditions such as `Status = Done; Effort >= 3`
    #[serde(rename = "where")]
    filter: Option<String>,
    /// tasks: comma-separated user ids, `me`, or imported Confluence user keys
    assignees: Option<String>,
    /// tasks due on or after / before this day (YYYY-MM-DD; Confluence's dd-MM-yyyy too)
    #[serde(rename = "dueFrom")]
    due_from: Option<String>,
    #[serde(rename = "dueTo")]
    due_to: Option<String>,
    /// a CQL query (pages reports): replaces labels and spaces when it can be read
    cql: Option<String>,
    /// the space of the page holding the report (`currentSpace()` in `cql`)
    space: Option<String>,
    /// only the pages directly below this one
    parent: Option<Uuid>,
}

fn parse_day(s: &Option<String>) -> ApiResult<Option<chrono::NaiveDate>> {
    let Some(s) = s.as_deref().map(str::trim).filter(|s| !s.is_empty()) else { return Ok(None) };
    ["%Y-%m-%d", "%d-%m-%Y", "%d.%m.%Y"]
        .iter()
        .find_map(|f| chrono::NaiveDate::parse_from_str(s, f).ok())
        .map(Some)
        .ok_or_else(|| ApiError::bad_t("“{value}” isn't a date (YYYY-MM-DD)", &[("value", &s)]))
}

/// Task assignees from a report filter: user ids, `me` (`@me`, `currentUser()`), or the user
/// keys of imported Confluence accounts. None = no filter.
async fn assignee_ids(state: &AppState, p: &Principal, ws: Uuid, q: &ReportQuery) -> ApiResult<Option<Vec<Uuid>>> {
    let tokens = list(&q.assignees);
    if tokens.is_empty() {
        return Ok(None);
    }
    let mut ids = Vec::new();
    for t in tokens {
        if matches!(t.to_lowercase().as_str(), "me" | "@me" | "currentuser()" | "@self") {
            ids.extend(p.user_id());
        } else if let Ok(id) = t.parse::<Uuid>() {
            ids.push(id);
        } else {
            let found: Option<Uuid> = sqlx::query_scalar("SELECT id FROM users WHERE workspace_id = $1 AND external_ref = $2")
                .bind(ws)
                .bind(format!("confluence:{t}"))
                .fetch_optional(&state.db)
                .await?;
            ids.extend(found);
        }
    }
    Ok(Some(ids))
}

fn list(s: &Option<String>) -> Vec<String> {
    s.as_deref().unwrap_or("").split(',').map(|x| x.trim().trim_matches('"').trim_matches('\'').to_string()).filter(|x| !x.is_empty()).collect()
}

/// The names of properties in a parameter: a comma in a name is `%2C` there, and `%` is `%25` (as
/// `nameInList` in the web app writes them).
fn names_in(s: &Option<String>) -> Vec<String> {
    list(s).iter().map(|n| name_from_list(n)).collect()
}

pub fn name_from_list(n: &str) -> String {
    n.replace("%2C", ",").replace("%25", "%")
}

impl ReportQuery {
    fn labels(&self) -> Vec<String> {
        list(&self.labels).into_iter().map(|l| l.to_lowercase()).collect()
    }
    fn spaces(&self) -> Vec<String> {
        list(&self.spaces).into_iter().map(|s| s.to_uppercase()).collect()
    }
    fn max(&self, default: i64) -> i64 {
        self.max.unwrap_or(default).clamp(1, 500)
    }
    fn all_labels(&self) -> bool {
        self.operator.as_deref().is_some_and(|o| o.eq_ignore_ascii_case("all") || o.eq_ignore_ascii_case("and"))
    }
}

#[derive(Serialize, sqlx::FromRow, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReportPage {
    id: Uuid,
    title: String,
    kind: String,
    icon: Option<String>,
    space_id: Uuid,
    space_key: String,
    space_name: String,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
    updated_by_name: Option<String>,
    labels: Vec<String>,
    #[serde(skip)]
    content: Value,
}

/// How many pages a report looks at.
const LOOKED_AT: usize = 2000;

/// Candidate pages (label / space filters in SQL), then permission filtering.
async fn pages(state: &AppState, p: &Principal, q: &ReportQuery, require_labels: bool, max: i64, with_content: bool) -> ApiResult<Vec<ReportPage>> {
    let (mut found, _) = candidates(state, p, q, require_labels, with_content).await?;
    found.truncate(max as usize);
    Ok(found)
}

/// The visible pages among the first `LOOKED_AT`, and whether these were all there are.
async fn candidates(state: &AppState, p: &Principal, q: &ReportQuery, require_labels: bool, with_content: bool) -> ApiResult<(Vec<ReportPage>, bool)> {
    let ws = workspace_of(state, p).await?;
    // a query that reads as CQL decides alone; one that doesn't (an imported macro using parts
    // WikiCraft doesn't know) falls back to the labels and spaces taken from it
    let cql_ids: Option<Vec<Uuid>> = match q.cql.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(crate::cql::parse) {
        Some(Ok(parsed)) => Some(crate::cql::run(state, p, &parsed, q.space.as_deref(), 2000).await?.into_iter().map(|r| r.id).collect()),
        _ => None,
    };
    let (labels, spaces) = if cql_ids.is_some() { (vec![], vec![]) } else { (q.labels(), q.spaces()) };
    if require_labels && labels.is_empty() && cql_ids.is_none() {
        return Ok((vec![], true));
    }
    // only spaces the caller can see are queried at all (anonymous visitors of a private wiki
    // get nothing without touching pages)
    let visible_sp = visible_spaces(state, p).await?;
    if visible_sp.is_empty() {
        return Ok((vec![], true));
    }
    let space_ids: Vec<Uuid> = visible_sp.iter().map(|(s, _)| s.id).collect();
    let order = match q.sort.as_deref() {
        Some("title") => "lower(p.title)",
        Some("created") | Some("creation") => "p.created_at DESC",
        _ => "p.updated_at DESC",
    };
    let mut rows = sqlx::query_as::<_, ReportPage>(sqlx::AssertSqlSafe(format!(
        "SELECT p.id, p.title, p.kind, p.icon, p.space_id, s.key AS space_key, s.name AS space_name, p.created_at, p.updated_at, u.name AS updated_by_name,
                COALESCE((SELECT array_agg(l.name ORDER BY l.name) FROM labels l WHERE l.page_id = p.id), '{{}}') AS labels,
                CASE WHEN $6 THEN p.content ELSE 'null'::jsonb END AS content
         FROM pages p JOIN spaces s ON s.id = p.space_id LEFT JOIN users u ON u.id = p.updated_by
         WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND s.archived_at IS NULL AND p.space_id = ANY($5)
           AND (cardinality($2::text[]) = 0 OR upper(s.key) = ANY($2))
           AND (cardinality($3::text[]) = 0 OR (
                CASE WHEN $4 THEN (SELECT count(DISTINCT l.name) FROM labels l WHERE l.page_id = p.id AND l.name = ANY($3)) = cardinality($3)
                     ELSE EXISTS (SELECT 1 FROM labels l WHERE l.page_id = p.id AND l.name = ANY($3)) END))
           AND ($7::uuid[] IS NULL OR p.id = ANY($7))
           AND ($8::uuid IS NULL OR p.parent_id = $8)
         ORDER BY {order} LIMIT {}",
        LOOKED_AT + 1
    )))
    .bind(ws)
    .bind(&spaces)
    .bind(&labels)
    .bind(q.all_labels())
    .bind(&space_ids)
    .bind(with_content)
    .bind(&cql_ids)
    .bind(q.parent)
    .fetch_all(&state.db)
    .await?;
    let complete = rows.len() <= LOOKED_AT;
    rows.truncate(LOOKED_AT);
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.id, r.space_id)).collect();
    let visible = filter_visible(state, p, &visible_sp, &pairs).await?;
    let archived = crate::authz::archived_among(state, &rows.iter().map(|r| r.id).collect::<Vec<_>>()).await?;
    Ok((rows.into_iter().filter(|r| visible.contains(&r.id) && !archived.contains(&r.id)).collect(), complete))
}

/// `GET /api/reports/pages?labels=&spaces=&operator=&sort=&max=` (contentbylabel, recently-updated)
pub async fn pages_report(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(q): Query<ReportQuery>) -> ApiResult<Json<Vec<ReportPage>>> {
    let p = Principal::load(&state, user).await?;
    Ok(Json(pages(&state, &p, &q, false, q.max(20), false).await?))
}

/// Key/value pairs of a page's properties table: the first table whose rows all have two
/// cells, with the key in a header cell (Confluence's "page properties" layout) or, for
/// horizontal tables, a header row and a single value row.
pub fn properties(doc: &Node) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut found = false;
    doc.walk(&mut |n| {
        if found || n.kind != nodes::TABLE {
            return;
        }
        let rows: Vec<&Node> = n.content.iter().filter(|r| r.kind == nodes::TABLE_ROW).collect();
        let cell_text = |c: &Node| text::plain_text(c).split_whitespace().collect::<Vec<_>>().join(" ");
        if !rows.is_empty() && rows.iter().all(|r| r.content.len() == 2 && r.content[0].kind == nodes::TABLE_HEADER) {
            out = rows.iter().map(|r| (cell_text(&r.content[0]), cell_text(&r.content[1]))).filter(|(k, _)| !k.is_empty()).collect();
            found = true;
        } else if rows.len() == 2 && rows[0].content.iter().all(|c| c.kind == nodes::TABLE_HEADER) && rows[0].content.len() == rows[1].content.len() {
            out = rows[0].content.iter().zip(&rows[1].content).map(|(k, v)| (cell_text(k), cell_text(v))).filter(|(k, _)| !k.is_empty()).collect();
            found = true;
        }
    });
    out
}

/// A properties report row: the page, its properties as text (page properties first, then
/// the ones in its properties table) and its typed page properties.
type PropertyRow = (ReportPage, Vec<(String, String)>, Vec<Property>);

/// The rows of a properties report, at most as many as asked for.
#[derive(Default)]
struct PropertyRows {
    rows: Vec<PropertyRow>,
    /// how many there are without that limit
    total: usize,
    /// false: there are more pages than a report looks at
    complete: bool,
}

/// Pages of a properties report: by label (Confluence's report needs one) or, with
/// `where` conditions, spaces or a parent page, any page that has properties.
async fn property_rows(state: &AppState, p: &Principal, q: &ReportQuery) -> ApiResult<PropertyRows> {
    let conds = q.filter.as_deref().map(page_props::parse_conditions).unwrap_or_default();
    let by_label = !q.labels().is_empty();
    if !by_label && conds.is_empty() && q.spaces().is_empty() && q.parent.is_none() {
        return Ok(PropertyRows { complete: true, ..Default::default() });
    }
    let max = q.max.unwrap_or(100).clamp(1, LOOKED_AT as i64) as usize;
    let (rows, complete) = candidates(state, p, q, false, true).await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let mut typed_by_page = page_props::load_many(state, p, &ids).await?;
    let mut out = PropertyRows { complete, ..Default::default() };
    for r in rows {
        let typed = typed_by_page.remove(&r.id).unwrap_or_default();
        // the live document is newer than the stored content
        let doc = match state.rooms.get(r.id) {
            Some(room) => room.snapshot(),
            None => Node::from_json(&r.content).unwrap_or_else(|_| Node::empty_doc()),
        };
        let mut props: Vec<(String, String)> = typed.iter().map(|t| (t.key.clone(), t.display())).collect();
        for (k, v) in properties(&doc) {
            if !props.iter().any(|(x, _)| x.eq_ignore_ascii_case(&k)) {
                props.push((k, v));
            }
        }
        if (!by_label && props.is_empty()) || !page_props::matches(&props, &typed, &conds) {
            continue;
        }
        out.total += 1;
        if out.rows.len() < max {
            out.rows.push((r, props, typed));
        }
    }
    Ok(out)
}

/// Rows in the order of a property, as the report has them on the page: numbers by their value,
/// also inside a text (`Sprint 2`, `Sprint 10`), and pages without the property last. `@title`: by
/// title.
fn sort_rows(rows: &mut [PropertyRow], by: &str, reverse: bool) {
    let key = by.to_lowercase();
    let value = |(page, props, _): &PropertyRow| match by {
        "@title" => page.title.clone(),
        _ => props.iter().find(|(k, _)| k.to_lowercase() == key).map(|(_, v)| v.trim().to_string()).unwrap_or_default(),
    };
    rows.sort_by(|a, b| {
        let (x, y) = (value(a), value(b));
        if x.is_empty() || y.is_empty() {
            return x.is_empty().cmp(&y.is_empty());
        }
        let order = match (x.parse::<f64>(), y.parse::<f64>()) {
            // (a title is a text, also `1.10`)
            (Ok(x), Ok(y)) if by != "@title" => x.total_cmp(&y),
            _ => natural_key(&x).cmp(&natural_key(&y)),
        };
        if reverse { order.reverse() } else { order }
    });
}

/// A text as pairs of the letters up to a number and that number.
fn natural_key(s: &str) -> Vec<(String, u64)> {
    let mut key = vec![(String::new(), 0u64)];
    let mut in_number = false;
    for c in s.to_lowercase().chars() {
        let digit = c.to_digit(10);
        if in_number && digit.is_none() {
            key.push((String::new(), 0));
        }
        in_number = digit.is_some();
        if let Some((text, number)) = key.last_mut() {
            match digit {
                Some(d) => *number = number.saturating_mul(10).saturating_add(d.into()),
                None => text.push(c),
            }
        }
    }
    key
}

/// The labels in a text like `Ann, Ben`.
fn labels_in(text: &str) -> Vec<&str> {
    text.split(", ").map(str::trim).filter(|v| !v.is_empty()).collect()
}

/// Does a property hold lists: a multi-select, files, several persons, or text like `Ann, Ben`? (as
/// `isList` in the web app)
fn is_list(rows: &[(String, Option<&Property>)]) -> bool {
    if rows.iter().any(|(_, typed)| typed.is_some_and(Property::is_list)) {
        return true;
    }
    let plain = rows.iter().all(|(text, typed)| typed.is_none_or(|t| t.kind == "text") && labels_in(text).iter().all(|v| v.chars().count() <= 60));
    plain && rows.iter().any(|(text, _)| labels_in(text).len() > 1)
}

/// Rows in the groups of a view, as the page shows them: `first` (each may end in `:colour`
/// or `:colour!`), then the other values, and pages without one last, unless `first` has them elsewhere. A page
/// is there once, in the first of its groups, and not at all when these are all hidden.
fn group_rows(rows: Vec<PropertyRow>, by: &str, first: &[String], hidden: &[String]) -> Vec<PropertyRow> {
    const COLORS: [&str; 9] = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
    // `@none` stands for pages without a value
    let name = |v: &str| Some(v.trim().to_lowercase()).filter(|v| v != "@none").unwrap_or_default();
    let without_color = |v: &str| match v.rsplit_once(':') {
        Some((v, c)) if COLORS.contains(&c.trim_end_matches('!').to_lowercase().as_str()) => name(v),
        _ => name(v),
    };
    let mut first: Vec<String> = first.iter().map(|v| without_color(v)).collect();
    if first.last().is_some_and(|v| v.is_empty()) {
        first.pop();
    }
    let hidden: Vec<String> = hidden.iter().map(|v| name(v)).collect();
    let values: Vec<(String, Option<&Property>)> = rows
        .iter()
        .map(|(_, props, typed)| {
            let text = props.iter().find(|(k, _)| same_name(k, by)).map(|(_, v)| v.clone()).unwrap_or_default();
            (text, typed.iter().find(|t| same_name(&t.key, by)))
        })
        .collect();
    let list = is_list(&values);
    let places: Vec<_> = values
        .iter()
        .map(|(text, typed)| {
            let groups = match typed {
                _ if !list || text.is_empty() => vec![text.as_str()],
                // a name can have a comma
                Some(t) if t.is_list() => t.labels(),
                Some(t) if t.kind == "user" => vec![text.as_str()],
                _ => labels_in(text),
            };
            let shown = groups.into_iter().map(name).filter(|v| !hidden.contains(v));
            // the value itself keeps `Sprint 1` and `Sprint 01` apart
            shown.map(|v| (first.iter().position(|f| *f == v).unwrap_or(first.len()), v.is_empty(), natural_key(&v), v)).min()
        })
        .collect();
    let mut placed: Vec<_> = places.into_iter().zip(rows).filter_map(|(place, row)| Some((place?, row))).collect();
    placed.sort_by(|(a, _), (b, _)| a.cmp(b));
    placed.into_iter().map(|(_, row)| row).collect()
}

/// `GET /api/reports/properties?labels=&spaces=&where=&parent=&max=` (detailssummary / content-report-table)
pub async fn properties_report(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(q): Query<ReportQuery>) -> ApiResult<Json<Value>> {
    let p = Principal::load(&state, user).await?;
    let mut columns: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    let PropertyRows { rows, total, complete } = property_rows(&state, &p, &q).await?;
    let editable = crate::authz::editable_among(&state, &p, &rows.iter().map(|(r, ..)| (r.id, r.space_id)).collect::<Vec<_>>()).await?;
    for (r, props, typed) in rows {
        for (k, _) in &props {
            if seen.insert(k.to_lowercase()) {
                columns.push(k.clone());
            }
        }
        let map: serde_json::Map<String, Value> = props.into_iter().map(|(k, v)| (k, Value::String(v))).collect();
        let values: serde_json::Map<String, Value> = typed.into_iter().map(|t| (t.key.clone(), json!(t))).collect();
        out.push(json!({ "canEdit": editable.contains(&r.id), "page": r, "properties": map, "values": values }));
    }
    Ok(Json(json!({ "columns": columns, "rows": out, "total": total, "complete": complete })))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TaskReportRow {
    page_id: Uuid,
    idx: i32,
    text: String,
    done: bool,
    due: Option<chrono::NaiveDate>,
    assignee_id: Option<Uuid>,
    assignee_name: Option<String>,
    page_title: String,
    space_id: Uuid,
    space_key: String,
}

/// `GET /api/reports/tasks?spaces=&labels=&status=&max=` (tasks-report-macro)
pub async fn tasks_report(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(q): Query<ReportQuery>) -> ApiResult<Json<Vec<TaskReportRow>>> {
    let p = Principal::load(&state, user).await?;
    tasks_for(&state, &p, &q).await
}

async fn tasks_for(state: &AppState, p: &Principal, q: &ReportQuery) -> ApiResult<Json<Vec<TaskReportRow>>> {
    let ws = workspace_of(state, p).await?;
    let visible_sp = visible_spaces(state, p).await?;
    if visible_sp.is_empty() {
        return Ok(Json(vec![]));
    }
    let space_ids: Vec<Uuid> = visible_sp.iter().map(|(s, _)| s.id).collect();
    let status = q.status.clone().unwrap_or_else(|| "open".into());
    let assignees = assignee_ids(state, p, ws, q).await?;
    if assignees.as_ref().is_some_and(|a| a.is_empty()) {
        // asked for people who aren't here
        return Ok(Json(vec![]));
    }
    let (due_from, due_to) = (parse_day(&q.due_from)?, parse_day(&q.due_to)?);
    let rows = sqlx::query_as::<_, TaskReportRow>(
        "SELECT t.page_id, t.idx, t.text, t.done, t.due, t.assignee_id, a.name AS assignee_name, p.title AS page_title, p.space_id, s.key AS space_key
         FROM tasks t JOIN pages p ON p.id = t.page_id JOIN spaces s ON s.id = p.space_id LEFT JOIN users a ON a.id = t.assignee_id
         WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND s.archived_at IS NULL AND p.space_id = ANY($5)
           AND ($2 = 'all' OR t.done = ($2 = 'done'))
           AND (cardinality($3::text[]) = 0 OR upper(s.key) = ANY($3))
           AND (cardinality($4::text[]) = 0 OR EXISTS (SELECT 1 FROM labels l WHERE l.page_id = p.id AND l.name = ANY($4)))
           AND ($6::uuid[] IS NULL OR t.assignee_id = ANY($6))
           AND ($7::date IS NULL OR t.due >= $7) AND ($8::date IS NULL OR t.due <= $8)
         ORDER BY t.done, t.due NULLS LAST, p.updated_at DESC, t.idx LIMIT 2000",
    )
    .bind(ws)
    .bind(&status)
    .bind(q.spaces())
    .bind(q.labels())
    .bind(&space_ids)
    .bind(&assignees)
    .bind(due_from)
    .bind(due_to)
    .fetch_all(&state.db)
    .await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.page_id, r.space_id)).collect();
    let visible = filter_visible(state, p, &visible_sp, &pairs).await?;
    Ok(Json(rows.into_iter().filter(|r| visible.contains(&r.page_id)).take(q.max(50) as usize).collect()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRow {
    page_id: Uuid,
    page_title: String,
    space_key: String,
    text: String,
    decided: bool,
    updated_at: chrono::DateTime<chrono::Utc>,
}

/// Decision items (`decisionItem` blocks) in the visible pages of the requested spaces, newest
/// pages first. Only the decision items leave the database (not whole documents), at most
/// 300 pages are looked at, and a space is required so a call never scans the whole wiki.
/// (`strict` mode: lax `.**` visits nodes twice.)
async fn decisions_for(state: &AppState, p: &Principal, q: &ReportQuery) -> ApiResult<Vec<DecisionRow>> {
    let max = q.max(50) as usize;
    let spaces = q.spaces();
    if spaces.is_empty() || spaces.len() > 20 {
        return Err(ApiError::bad("name 1 to 20 spaces"));
    }
    let ws = workspace_of(state, p).await?;
    let visible_sp = visible_spaces(state, p).await?;
    let space_ids: Vec<Uuid> = visible_sp.iter().filter(|(s, _)| spaces.contains(&s.key.to_uppercase())).map(|(s, _)| s.id).collect();
    if space_ids.is_empty() {
        return Ok(vec![]);
    }
    #[derive(sqlx::FromRow)]
    struct Row {
        id: Uuid,
        title: String,
        space_id: Uuid,
        space_key: String,
        updated_at: chrono::DateTime<chrono::Utc>,
        items: Value,
    }
    let rows = sqlx::query_as::<_, Row>(
        "SELECT p.id, p.title, p.space_id, s.key AS space_key, p.updated_at,
                jsonb_path_query_array(p.content, 'strict $.** ? (@.type == \"decisionItem\")', '{}', true) AS items
         FROM pages p JOIN spaces s ON s.id = p.space_id
         WHERE p.workspace_id = $1 AND p.space_id = ANY($2) AND p.deleted_at IS NULL AND p.archived_at IS NULL AND s.archived_at IS NULL
           AND (cardinality($3::text[]) = 0 OR EXISTS (SELECT 1 FROM labels l WHERE l.page_id = p.id AND l.name = ANY($3)))
           AND jsonb_path_exists(p.content, 'strict $.** ? (@.type == \"decisionItem\")', '{}', true)
         ORDER BY p.updated_at DESC LIMIT 300",
    )
    .bind(ws)
    .bind(&space_ids)
    .bind(q.labels())
    .fetch_all(&state.db)
    .await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.id, r.space_id)).collect();
    let visible = filter_visible(state, p, &visible_sp, &pairs).await?;
    let mut out = Vec::new();
    for page in rows.into_iter().filter(|r| visible.contains(&r.id)) {
        let mut items = Vec::new();
        for item in page.items.as_array().into_iter().flatten() {
            if let Ok(n) = Node::from_json(item) {
                collect_decisions(&n, &mut items);
            }
        }
        for (text, decided) in items {
            if q.status.as_deref() == Some("decided") && !decided {
                continue;
            }
            out.push(DecisionRow {
                page_id: page.id,
                page_title: page.title.clone(),
                space_key: page.space_key.clone(),
                text,
                decided,
                updated_at: page.updated_at,
            });
            if out.len() >= max {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

fn collect_decisions(n: &Node, out: &mut Vec<(String, bool)>) {
    if n.kind == nodes::DECISION_ITEM {
        let t = text::plain_text(&Node::doc(n.content.clone())).split_whitespace().collect::<Vec<_>>().join(" ");
        if !t.is_empty() {
            out.push((t.chars().take(500).collect(), !n.attr_str("state").is_some_and(|s| s.eq_ignore_ascii_case("undecided"))));
        }
        return;
    }
    for c in &n.content {
        collect_decisions(c, out);
    }
}

/// `GET /api/reports/decisions?spaces=&labels=&status=&max=` (decisionreport): the decision
/// log of a space. `status=decided` leaves out undecided items.
pub async fn decisions_report(State(state): State<AppState>, MaybeUser(user): MaybeUser, Query(q): Query<ReportQuery>) -> ApiResult<Json<Vec<DecisionRow>>> {
    let p = Principal::load(&state, user).await?;
    Ok(Json(decisions_for(&state, &p, &q).await?))
}

/// A report macro evaluated once, for static exports (Word): a titled table, in the reader's language.
pub struct Snapshot {
    pub title: String,
    pub header: Vec<String>,
    /// cells: text and an optional link
    pub rows: Vec<Vec<(String, Option<String>)>>,
    /// a last row with what is worked out below the columns; empty: none
    pub totals: Vec<String>,
    pub empty: String,
}

/// Are these names of properties the same? In any case, also `Ölçü` and `ÖLÇÜ`.
fn same_name(a: &str, b: &str) -> bool {
    a == b || a.to_lowercase() == b.to_lowercase()
}

/// What the pages have in a column.
fn in_column<'a>(rows: &'a [PropertyRow], column: &str) -> Vec<(String, Option<&'a Property>)> {
    rows.iter()
        .map(|(_, props, typed)| {
            let text = props.iter().find(|(k, _)| same_name(k, column)).map(|(_, v)| v.clone()).unwrap_or_default();
            (text, typed.iter().find(|t| same_name(&t.key, column)))
        })
        .collect()
}

/// The same to work out a total; `list`: a text in this column can be several values.
fn total_cells<'a>(rows: &'a [PropertyRow], column: &str, list: bool) -> Vec<report_totals::Cell<'a>> {
    rows.iter()
        .map(|(_, props, typed)| {
            let text = props.iter().find(|(k, _)| same_name(k, column)).map(|(_, v)| v.as_str()).unwrap_or_default();
            let typed = typed.iter().find(|t| same_name(&t.key, column));
            let values = match typed {
                // a name can have a comma
                Some(t) if t.is_list() => t.labels(),
                Some(t) if t.kind == "user" => vec![text],
                _ if list => labels_in(text),
                _ => vec![text],
            };
            report_totals::Cell { text, kind: typed.map(|t| t.kind.as_str()), values }
        })
        .collect()
}

/// Values of `key = x`, `key = "x"` and `key in (a, b)` clauses of a CQL query.
fn cql_values(cql: &str, key: &str, extra: &str) -> Vec<String> {
    let lower = cql.to_ascii_lowercase();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = lower[from..].find(key) {
        let start = from + i;
        from = start + key.len();
        if start > 0 && lower.as_bytes()[start - 1].is_ascii_alphanumeric() {
            continue;
        }
        let rest = cql[from..].trim_start();
        let value = if let Some(r) = rest.strip_prefix('=') {
            r
        } else if rest.get(..2).is_some_and(|op| op.eq_ignore_ascii_case("in")) && !rest[2..].starts_with(|c: char| c.is_alphanumeric()) {
            &rest[2..]
        } else {
            continue;
        };
        let v = value.trim_start();
        if let Some(r) = v.strip_prefix('(') {
            if let Some(end) = r.find(')') {
                out.extend(list(&Some(r[..end].to_string())));
            }
        } else if let Some(q) = v.chars().next().filter(|c| *c == '"' || *c == '\'') {
            if let Some(end) = v[1..].find(q) {
                out.push(v[1..1 + end].to_string());
            }
        } else {
            let word: String = v.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || extra.contains(*c)).collect();
            if !word.is_empty() {
                out.push(word);
            }
        }
    }
    out
}

/// Labels, spaces and the AND flag from classic macro parameters or a Cloud CQL query
/// (the server side of the editor's `querySpec`).
fn query_spec(params: &serde_json::Map<String, Value>, current_space: &str) -> (Vec<String>, Vec<String>, bool) {
    let get = |k: &str| params.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let cql = get("cql").unwrap_or_default();
    let mut labels: Vec<String> = Vec::new();
    for l in list(&get("labels")).into_iter().chain(list(&get("label"))).chain(cql_values(&cql, "label", ".-")) {
        let l = l.to_lowercase();
        if !labels.contains(&l) {
            labels.push(l);
        }
    }
    let mut spaces: Vec<String> = Vec::new();
    for s in list(&get("spaces").or(get("space")).or(get("spaceKey"))).into_iter().chain(cql_values(&cql, "space", ".()-")) {
        let s = if s == "@self" || s.eq_ignore_ascii_case("currentspace()") { current_space.to_string() } else { s };
        let s = s.to_uppercase();
        if !s.is_empty() && !matches!(s.as_str(), "@ALL" | "@GLOBAL" | "@PERSONAL") && !spaces.contains(&s) {
            spaces.push(s);
        }
    }
    let lower = cql.to_lowercase();
    let all = get("operator").is_some_and(|o| o.eq_ignore_ascii_case("and")) || (lower.matches("label").count() >= 2 && lower.contains(" and "));
    (labels, spaces, all)
}

/// Evaluates a live report macro on page `page_id` (in space `space_key`) for `p`, with headings
/// in `lang`. `None` for macros that aren't reports.
#[allow(clippy::too_many_arguments)]
pub async fn snapshot(
    state: &AppState,
    p: &Principal,
    name: &str,
    params: &serde_json::Map<String, Value>,
    page_id: Uuid,
    space_key: &str,
    base: &str,
    lang: &str,
) -> ApiResult<Option<Snapshot>> {
    let get = |k: &str| params.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let num = |keys: &[&str], default: i64| keys.iter().find_map(|k| get(k).and_then(|v| v.trim().parse::<i64>().ok())).unwrap_or(default);
    let (labels, spaces, all) = query_spec(params, space_key);
    let link = |id: Uuid| Some(format!("{base}/pages/{id}"));
    // dates as the workspace writes them
    let ws: Option<Uuid> = sqlx::query_scalar("SELECT workspace_id FROM pages WHERE id = $1").bind(page_id).fetch_optional(&state.db).await?;
    let fmt = match ws {
        Some(ws) => crate::routes::branding::date_format(state, ws).await?,
        None => "auto".into(),
    };
    // "auto": as people write dates in the reader's language
    let day = |d: chrono::NaiveDate| if fmt == "auto" { crate::i18n::date(lang, d, false) } else { crate::routes::branding::format_day(&fmt, d) };
    let date = |d: chrono::DateTime<chrono::Utc>| day(d.date_naive());
    let snap = match name {
        "contentbylabel" | "recently-updated" => {
            let recent = name == "recently-updated";
            let spaces =
                if spaces.is_empty() && recent && !get("spaces").unwrap_or_default().contains("@all") { vec![space_key.to_uppercase()] } else { spaces };
            let cql = get("cql").filter(|c| !c.trim().is_empty());
            if !recent && labels.is_empty() && cql.is_none() {
                return Ok(None);
            }
            let sort = if recent {
                "updated"
            } else {
                match get("sort").as_deref() {
                    None | Some("title") => "title",
                    Some("creation") => "created",
                    _ => "updated",
                }
            };
            let q = ReportQuery {
                labels: Some(labels.join(",")),
                spaces: Some(spaces.join(",")),
                operator: all.then(|| "all".into()),
                sort: Some(sort.into()),
                max: Some(num(&["max", "maxResults"], if recent { 15 } else { 20 })),
                cql: cql.clone(),
                space: Some(space_key.to_string()),
                ..Default::default()
            };
            let mut rows: Vec<ReportPage> = pages(state, p, &q, false, q.max(20), false).await?.into_iter().filter(|r| recent || r.id != page_id).collect();
            if get("reverse").as_deref() == Some("true") {
                rows.reverse();
            }
            let mut header = vec![tr(lang, "Page", &[]), tr(lang, "Space", &[]), tr(lang, "Updated", &[])];
            if !recent {
                header.push(tr(lang, "Labels", &[]));
            }
            Snapshot {
                title: if recent {
                    tr(lang, "Recently updated", &[])
                } else if labels.is_empty() {
                    tr(lang, "Pages", &[])
                } else if all {
                    tr(lang, "Pages with all of the labels {labels}", &[("labels", &labels.join(", "))])
                } else {
                    tr(lang, "Pages labelled {labels}", &[("labels", &labels.join(", "))])
                },
                header,
                rows: rows
                    .into_iter()
                    .map(|r| {
                        let updated = match &r.updated_by_name {
                            Some(n) => tr(lang, "{date} by {name}", &[("date", &date(r.updated_at)), ("name", n)]),
                            None => date(r.updated_at),
                        };
                        let mut row = vec![(r.title.clone(), link(r.id)), (r.space_name.clone(), None), (updated, None)];
                        if !recent {
                            row.push((r.labels.join(", "), None));
                        }
                        row
                    })
                    .collect(),
                totals: Vec::new(),
                empty: tr(lang, "No pages found.", &[]),
            }
        }
        "detailssummary" | "content-report-table" => {
            let filter = get("where").filter(|w| !w.trim().is_empty());
            let parent = (get("parent").as_deref() == Some("@self")).then_some(page_id);
            if labels.is_empty() && filter.is_none() && spaces.is_empty() && parent.is_none() {
                return Ok(None);
            }
            let q = ReportQuery {
                labels: Some(labels.join(",")),
                spaces: Some(spaces.join(",")),
                sort: Some("title".into()),
                // all of them: `pageSize` is how many the page shows at a time
                max: Some(num(&["max", "maxResults"], LOOKED_AT as i64)),
                filter,
                parent,
                ..Default::default()
            };
            let mut columns: Vec<String> = Vec::new();
            let mut table = Vec::new();
            for (r, props, typed) in property_rows(state, p, &q).await?.rows {
                for (k, _) in &props {
                    if !columns.iter().any(|c| same_name(c, k)) {
                        columns.push(k.clone());
                    }
                }
                table.push((r, props, typed));
            }
            // `Status, Due` and `false, true`: from the last to the first, as equal rows stay in their order
            let down = list(&get("reverseSort"));
            // (the name of a property can have a comma itself)
            let whole = get("sortBy").unwrap_or_default().trim().to_string();
            let sort_by = if columns.iter().any(|c| c.to_lowercase() == whole.to_lowercase()) { vec![whole] } else { names_in(&get("sortBy")) };
            for (i, by) in sort_by.iter().enumerate().rev() {
                sort_rows(&mut table, by, down.get(i).is_some_and(|d| d == "true"));
            }
            let headings = names_in(&get("headings"));
            let mut columns: Vec<String> = if headings.is_empty() { columns.into_iter().take(8).collect() } else { headings };
            // below a table, not below a board: the page has none there
            let totals = report_totals::parse(&get("totals").unwrap_or_default());
            let group = get("group").map(|g| g.trim().to_string()).filter(|g| !g.is_empty());
            let on_page = |c: &String| group.as_ref().is_none_or(|g| get("layout").as_deref() == Some("table") && !same_name(g, c));
            // what a column is worked out as doesn't change when groups are hidden
            let totals: Vec<(&String, &str, bool, report_totals::Kind)> = columns
                .iter()
                .filter(|c| on_page(c))
                .filter_map(|c| totals.iter().rfind(|(name, _)| same_name(name, c)))
                .map(|(c, total)| {
                    let list = is_list(&in_column(&table, c));
                    (c, total.as_str(), list, report_totals::kind_of(&total_cells(&table, c, list)))
                })
                .collect();
            // the page has the groups as columns of a board or sections of a table
            if let Some(group) = group {
                table = group_rows(table, &group, &list(&get("groupValues")), &list(&get("groupHidden")));
                columns.retain(|c| !same_name(c, &group));
                columns.insert(0, group);
            }
            let below = |c: &String| totals.iter().find(|(name, ..)| same_name(name, c));
            let totals = if columns.iter().any(|c| below(c).is_some()) {
                let of = |c| {
                    below(c).map(|(name, total, list, kind)| report_totals::text(lang, total, *kind, &total_cells(&table, name, *list))).unwrap_or_default()
                };
                std::iter::once(String::new()).chain(columns.iter().map(of)).collect()
            } else {
                Vec::new()
            };
            Snapshot {
                totals,
                title: if labels.is_empty() {
                    tr(lang, "Page properties", &[])
                } else {
                    tr(lang, "Page properties: {labels}", &[("labels", &labels.join(", "))])
                },
                header: std::iter::once(tr(lang, "Page", &[])).chain(columns.iter().cloned()).collect(),
                rows: table
                    .into_iter()
                    .map(|(r, props, typed)| {
                        std::iter::once((r.title.clone(), link(r.id)))
                            .chain(columns.iter().map(|c| {
                                let text = props.iter().find(|(k, _)| same_name(k, c)).map(|(_, v)| v.clone()).unwrap_or_default();
                                // web addresses, a person, a file and visible pages stay links; a cell has one target
                                let target = typed.iter().find(|t| same_name(&t.key, c)).and_then(|t| {
                                    if let [file] = t.files.as_slice() {
                                        return Some(format!("{base}/api/attachments/{}/content", file.id));
                                    }
                                    let v = t.value.as_ref()?.as_str()?;
                                    match t.kind.as_str() {
                                        "url" => Some(v.to_string()),
                                        "user" => Some(format!("{base}/people/{v}")),
                                        "page" if t.label.is_some() => Some(format!("{base}/pages/{v}")),
                                        _ => None,
                                    }
                                });
                                (text, target)
                            }))
                            .collect()
                    })
                    .collect(),
                empty: tr(lang, "No pages with page properties and this label.", &[]),
            }
        }
        "tasks-report-macro" => {
            let spaces = if spaces.is_empty() { vec![space_key.to_uppercase()] } else { spaces };
            let st = get("status").unwrap_or_default().to_lowercase();
            let status = if st == "complete" {
                "done"
            } else if st.contains("all") {
                "all"
            } else {
                "open"
            };
            let q = ReportQuery {
                spaces: Some(spaces.join(",")),
                labels: Some(labels.join(",")),
                status: Some(status.into()),
                max: Some(num(&["pageSize"], 20)),
                assignees: get("assignees").or_else(|| get("assignee")),
                due_from: get("duedateFrom").or_else(|| get("dueFrom")),
                due_to: get("duedateTo").or_else(|| get("dueTo")),
                ..Default::default()
            };
            // a filter that doesn't parse shows the unfiltered list rather than nothing
            let Json(rows) = match tasks_for(state, p, &q).await {
                Ok(r) => r,
                Err(_) => tasks_for(state, p, &ReportQuery { due_from: None, due_to: None, ..q }).await?,
            };
            Snapshot {
                title: if status == "open" {
                    tr(lang, "Tasks (open)", &[])
                } else if status == "done" {
                    tr(lang, "Tasks (completed)", &[])
                } else {
                    tr(lang, "Tasks (all)", &[])
                },
                // the done column only says something when finished tasks are listed too
                header: [tr(lang, "Done", &[]), tr(lang, "Task", &[]), tr(lang, "Assignee", &[]), tr(lang, "Due", &[]), tr(lang, "Page", &[])]
                    .into_iter()
                    .skip(usize::from(status == "open"))
                    .collect(),
                rows: rows
                    .into_iter()
                    .map(|t| {
                        let row = vec![
                            (if t.done { tr(lang, "Yes", &[]) } else { tr(lang, "No", &[]) }, None),
                            (t.text, None),
                            (t.assignee_name.unwrap_or_default(), None),
                            (t.due.map(day).unwrap_or_default(), None),
                            (t.page_title, link(t.page_id)),
                        ];
                        row.into_iter().skip(usize::from(status == "open")).collect()
                    })
                    .collect(),
                totals: Vec::new(),
                empty: tr(lang, "No tasks.", &[]),
            }
        }
        "decisionreport" => {
            let spaces = if spaces.is_empty() { vec![space_key.to_uppercase()] } else { spaces };
            let q = ReportQuery {
                spaces: Some(spaces.join(",")),
                labels: Some(labels.join(",")),
                max: Some(num(&["max", "maxResults"], 30)),
                ..Default::default()
            };
            let rows = decisions_for(state, p, &q).await?;
            Snapshot {
                title: tr(lang, "Decision log", &[]),
                header: vec![tr(lang, "Decision", &[]), tr(lang, "Page", &[]), tr(lang, "Updated", &[])],
                rows: rows.into_iter().map(|d| vec![(d.text, None), (d.page_title, link(d.page_id)), (date(d.updated_at), None)]).collect(),
                totals: Vec::new(),
                empty: tr(lang, "No decisions recorded yet.", &[]),
            }
        }
        "attachments" => {
            let rows: Vec<(Uuid, String, i64)> =
                sqlx::query_as("SELECT id, filename, size FROM attachments WHERE page_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC")
                    .bind(page_id)
                    .fetch_all(&state.db)
                    .await?;
            Snapshot {
                title: tr(lang, "Attachments", &[]),
                header: vec![tr(lang, "File", &[]), tr(lang, "Size", &[])],
                rows: rows
                    .into_iter()
                    .map(|(id, name, size)| vec![(name, Some(format!("{base}/api/attachments/{id}/content"))), (human_size(size), None)])
                    .collect(),
                totals: Vec::new(),
                empty: tr(lang, "No attachments on this page.", &[]),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(snap))
}

fn human_size(n: i64) -> String {
    match n {
        n if n >= 1 << 20 => format!("{:.1} MB", n as f64 / (1 << 20) as f64),
        n if n >= 1 << 10 => format!("{:.0} KB", n as f64 / 1024.0),
        n => format!("{n} B"),
    }
}

#[cfg(test)]
mod tests {
    use wikicraft_doc_model::markdown::markdown_to_pm;

    #[test]
    fn names_with_a_comma() {
        assert_eq!(super::names_in(&Some("Cost%2C net, Off %25, 100%252C, Done %, \"Kind\"".into())), ["Cost, net", "Off %", "100%2C", "Done %", "Kind"]);
    }

    #[test]
    fn cql_and_classic_parameters() {
        let params = |v: serde_json::Value| v.as_object().unwrap().clone();
        let (labels, spaces, all) =
            super::query_spec(&params(serde_json::json!({"cql": "label = \"Project\" and label in (q1, 'Q2') and space = currentSpace()"})), "eng");
        assert_eq!(labels, vec!["project", "q1", "q2"]);
        assert_eq!(spaces, vec!["ENG"]);
        assert!(all);
        let (labels, spaces, all) = super::query_spec(&params(serde_json::json!({"labels": "a, b", "spaces": "@all", "cql": "labels = x"})), "eng");
        assert_eq!(labels, vec!["a", "b"]);
        assert!(spaces.is_empty() && !all);
        let (_, spaces, _) = super::query_spec(&params(serde_json::json!({"cql": "space in (\"DOC\", ops) AND type = page"})), "eng");
        assert_eq!(spaces, vec!["DOC", "OPS"]);
    }

    #[test]
    fn horizontal_properties_table() {
        let doc = markdown_to_pm("intro\n\n| Owner | Status | Due |\n|---|---|---|\n| Ann | In progress | 2026-12-01 |\n").doc;
        let props = super::properties(&doc);
        assert_eq!(props, vec![("Owner".into(), "Ann".into()), ("Status".into(), "In progress".into()), ("Due".into(), "2026-12-01".into())]);
    }
}
