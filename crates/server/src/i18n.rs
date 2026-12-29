//! Translations of server texts (e-mails) from the interface catalogs in `web/src/locales/`,
//! embedded at build time, so the server and the browser share one catalog per language.
//!
//! Keys are the English texts, as in the browser: `tr(lang, "Hi {name},", &[("name", name)])`.
//! `node web/scripts/i18n.mjs extract` finds `tr` / `tr_n` calls here and adds them to
//! `messages.json`. A text without a translation stays English.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde_json::Value;
use uuid::Uuid;

use crate::app::AppState;

/// The catalogs built in: (code, JSON). English holds only plural forms.
const CATALOGS: &[(&str, &str)] = &[
    ("en", include_str!("../../../web/src/locales/en.json")),
    ("de", include_str!("../../../web/src/locales/de.json")),
    ("de-x-sie", include_str!("../../../web/src/locales/de-x-sie.json")),
    ("fr", include_str!("../../../web/src/locales/fr.json")),
    ("tr", include_str!("../../../web/src/locales/tr.json")),
];

type Catalog = HashMap<String, Value>;

fn catalogs() -> &'static HashMap<&'static str, Catalog> {
    static CATALOGS_PARSED: OnceLock<HashMap<&'static str, Catalog>> = OnceLock::new();
    CATALOGS_PARSED.get_or_init(|| {
        let mut catalogs: HashMap<_, Catalog> = CATALOGS.iter().map(|(code, json)| (*code, serde_json::from_str(json).unwrap_or_default())).collect();
        let mut formal = catalogs["de"].clone();
        formal.extend(catalogs.remove("de-x-sie").unwrap_or_default());
        catalogs.insert("de-x-sie", formal);
        catalogs
    })
}

/// `code` if the server can write in it (English or a built-in catalog).
pub fn supported(code: &str) -> Option<&'static str> {
    let code = code.trim().to_ascii_lowercase().replace('_', "-");
    let base = code.split('-').next().unwrap_or("");
    CATALOGS.iter().map(|(c, _)| *c).find(|c| *c == code).or_else(|| CATALOGS.iter().map(|(c, _)| *c).find(|c| *c == base))
}

/// The first supported language of an `Accept-Language` header (`de-CH,de;q=0.9,en;q=0.8`).
pub fn from_accept_language(header: Option<&str>) -> Option<&'static str> {
    let mut tags: Vec<(f32, &str)> = header?
        .split(',')
        .filter_map(|part| {
            let mut it = part.split(';');
            let tag = it.next()?.trim();
            let q = it.find_map(|p| p.trim().strip_prefix("q=").and_then(|q| q.parse::<f32>().ok())).unwrap_or(1.0);
            (q > 0.0).then_some((q, tag))
        })
        .collect();
    tags.sort_by(|a, b| b.0.total_cmp(&a.0));
    tags.into_iter().find_map(|(_, tag)| supported(tag))
}

/// The plural category of `n` (the subset of CLDR rules the built-in languages need).
fn plural(lang: &str, n: i64) -> &'static str {
    match lang {
        "fr" if n == 0 || n == 1 => "one",
        "fr" if n != 0 && n % 1_000_000 == 0 => "many",
        "fr" => "other",
        _ if n == 1 => "one",
        _ => "other",
    }
}

fn fill(msg: &str, vars: &[(&str, &str)]) -> String {
    let mut out = msg.to_string();
    for (name, value) in vars {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// Translates `key` into `lang` and fills `{name}` placeholders.
pub fn tr(lang: &str, key: &str, vars: &[(&str, &str)]) -> String {
    let msg = catalogs().get(lang).and_then(|c| c.get(key)).and_then(Value::as_str).unwrap_or(key);
    fill(msg, vars)
}

/// Like [`tr`] for a text with `{count}`, whose catalog entry has plural forms.
pub fn tr_n(lang: &str, key: &str, count: i64, vars: &[(&str, &str)]) -> String {
    let form = |code: &str| {
        let entry = catalogs().get(code)?.get(key)?;
        entry.get(plural(code, count)).or_else(|| entry.get("other")).and_then(Value::as_str)
    };
    let msg = form(lang).or_else(|| form("en")).unwrap_or(key);
    let count = count.to_string();
    let mut all = vec![("count", count.as_str())];
    all.extend_from_slice(vars);
    fill(msg, &all)
}

/// A date as people write it in `lang`: `7 Dec 2026`, `7. Dez. 2026`, `7 déc. 2026`, or with
/// `long` the month in full (`7 December 2026`).
pub fn date(lang: &str, d: chrono::NaiveDate, long: bool) -> String {
    use chrono::Datelike;
    let lang = if lang == "de-x-sie" { "de" } else { lang };
    const MONTHS: [(&str, [&str; 12], [&str; 12]); 4] = [
        (
            "en",
            ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
            ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
        ),
        (
            "de",
            ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."],
            ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
        ),
        (
            "fr",
            ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."],
            ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"],
        ),
        (
            "tr",
            ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"],
            ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"],
        ),
    ];
    let (_, short, full) = MONTHS.iter().find(|(code, _, _)| *code == lang).unwrap_or(&MONTHS[0]);
    let month = if long { full } else { short }[d.month0() as usize];
    match lang {
        "de" => format!("{}. {month} {}", d.day(), d.year()),
        _ => format!("{} {month} {}", d.day(), d.year()),
    }
}

/// The language of an export or another text for `user` (signed out: the workspace's).
pub async fn reader_language(state: &AppState, user: Option<Uuid>, workspace: Uuid) -> &'static str {
    match user {
        Some(u) => user_language(state, u).await,
        None => workspace_language(state, workspace).await,
    }
}

/// The language a workspace writes in to people without their own (its default language).
pub async fn workspace_language(state: &AppState, workspace: Uuid) -> &'static str {
    let lang: Option<String> = sqlx::query_scalar("SELECT NULLIF(settings->>'defaultLanguage', '') FROM workspaces WHERE id = $1")
        .bind(workspace)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .flatten();
    lang.as_deref().and_then(supported).unwrap_or("en")
}

/// The language to write to a person in: their own, else their workspace's default, else English.
pub async fn user_language(state: &AppState, user: Uuid) -> &'static str {
    let lang: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(u.language, ''), NULLIF(w.settings->>'defaultLanguage', '')) FROM users u JOIN workspaces w ON w.id = u.workspace_id WHERE u.id = $1",
    )
    .bind(user)
    .fetch_optional(&state.db)
    .await
    .ok()
    .flatten()
    .flatten();
    lang.as_deref().and_then(supported).unwrap_or("en")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_fills_and_falls_back() {
        assert_eq!(tr("de", "Hi {name},", &[("name", "Ana")]), "Hallo Ana,");
        assert_eq!(tr("fr", "Hi {name},", &[("name", "Ana")]), "Bonjour Ana,");
        assert_eq!(tr("en", "Hi {name},", &[("name", "Ana")]), "Hi Ana,");
        assert_eq!(tr("xx", "no such text {x}", &[("x", "1")]), "no such text 1");
    }

    #[test]
    fn german_address_variants_share_neutral_messages() {
        let vars = &[("name", "Ana")];
        let greeting = "Good to see you, {name}";
        assert_eq!(tr("de", greeting, vars), "Schön, dich zu sehen, Ana");
        assert_eq!(tr("de-x-sie", greeting, vars), "Schön, Sie zu sehen, Ana");
        assert_eq!(tr("de-x-sie", "Save", &[]), tr("de", "Save", &[]));
        let link = "The link is valid for {count} hours. If you didn't ask for this, ignore this e-mail.";
        assert!(tr_n("de", link, 2, &[]).contains("Wenn du"));
        assert!(tr_n("de-x-sie", link, 2, &[]).contains("Wenn Sie"));
    }

    #[test]
    fn plural_forms() {
        assert_eq!(tr_n("en", "{count} updates in WikiCraft", 3, &[]), "3 updates in WikiCraft");
        assert_eq!(tr_n("de", "The invitation is valid for {count} days.", 1, &[]), "Die Einladung ist 1 Tag gültig.");
        assert_eq!(tr_n("de", "The invitation is valid for {count} days.", 7, &[]), "Die Einladung ist 7 Tage gültig.");
        assert_eq!(tr_n("tr", "The invitation is valid for {count} days.", 1, &[]), "Davet 1 gün geçerlidir.");
        assert_eq!(tr_n("tr", "The invitation is valid for {count} days.", 7, &[]), "Davet 7 gün geçerlidir.");
        assert_eq!(plural("fr", 0), "one");
        assert_eq!(plural("fr", 2_000_000), "many");
    }

    #[test]
    fn dates() {
        let d = chrono::NaiveDate::from_ymd_opt(2026, 12, 7).unwrap();
        assert_eq!(date("en", d, false), "7 Dec 2026");
        assert_eq!(date("de", d, true), "7. Dezember 2026");
        assert_eq!(date("de-x-sie", d, true), date("de", d, true));
        assert_eq!(date("fr", d, false), "7 déc. 2026");
        assert_eq!(date("tr", d, false), "7 Ara 2026");
        assert_eq!(date("tr", d, true), "7 Aralık 2026");
        assert_eq!(date("xx", d, true), "7 December 2026");
    }

    #[test]
    fn languages_from_headers() {
        assert_eq!(from_accept_language(Some("de-CH,de;q=0.9,en;q=0.8")), Some("de"));
        assert_eq!(from_accept_language(Some("es,fr;q=0.5")), Some("fr"));
        assert_eq!(from_accept_language(Some("en;q=0.1,fr;q=0.9")), Some("fr"));
        assert_eq!(from_accept_language(Some("es")), None);
        assert_eq!(from_accept_language(None), None);
        assert_eq!(from_accept_language(Some("tr-TR,tr;q=0.9,en;q=0.8")), Some("tr"));
        assert_eq!(supported("FR"), Some("fr"));
        assert_eq!(supported("DE-X-SIE"), Some("de-x-sie"));
    }
}
