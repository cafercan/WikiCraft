//! What is worked out below the columns of a properties report, for files: by the rules of
//! `web/src/editor/reportTotals.ts`, which shows them on the page. Numbers and days are written as in the cells
//! of the file.

use std::collections::HashSet;

use crate::i18n::tr;

/// What a page has in a column.
#[derive(Default)]
pub struct Cell<'a> {
    pub text: &'a str,
    /// the type of the property; `None`: from a table in the page, or not there
    pub kind: Option<&'a str>,
    /// the text as single values: labels, files, persons
    pub values: Vec<&'a str>,
}

/// The parameter `totals`: `Budget:sum, Status:filled`. By the name in lower case.
pub fn parse(param: &str) -> Vec<(String, String)> {
    param
        .split(',')
        .filter_map(|t| t.trim().rsplit_once(':'))
        .filter(|(name, total)| !name.is_empty() && ["filled", "empty", "different", "sum", "average", "min", "max"].contains(total))
        .map(|(name, total)| (super::reports::name_from_list(name).to_lowercase(), total.to_string()))
        .collect()
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Number,
    Day,
    Other,
}

/// What a column is worked out as. Values from tables in the pages have no type: they are numbers
/// or days when all of them can be read as such.
pub fn kind_of(cells: &[Cell]) -> Kind {
    if let Some(kind) = cells.iter().find_map(|c| c.kind) {
        return match kind {
            "number" => Kind::Number,
            "date" => Kind::Day,
            _ => Kind::Other,
        };
    }
    let mut texts = cells.iter().map(|c| c.text.trim()).filter(|t| !t.is_empty()).peekable();
    if texts.peek().is_none() {
        Kind::Other
    } else if texts.clone().all(|t| number(t).is_some() && !unclear(t)) {
        Kind::Number
    } else if texts.all(is_day) {
        Kind::Day
    } else {
        Kind::Other
    }
}

/// `Sum 12.5` for these cells; `Sum –` when a value can't be read, as a sum without it would be wrong.
pub fn text(lang: &str, total: &str, kind: Kind, cells: &[Cell]) -> String {
    let name = match (total, kind) {
        ("filled", _) => tr(lang, "Filled in", &[]),
        ("empty", _) => tr(lang, "Empty", &[]),
        ("different", _) => tr(lang, "Different values", &[]),
        ("sum", _) => tr(lang, "Sum", &[]),
        ("average", _) => tr(lang, "Average", &[]),
        ("min", Kind::Day) => tr(lang, "Earliest", &[]),
        ("min", _) => tr(lang, "Smallest", &[]),
        (_, Kind::Day) => tr(lang, "Latest", &[]),
        _ => tr(lang, "Largest", &[]),
    };
    format!("{name} {}", value(total, kind, cells).unwrap_or_else(|| "–".into()))
}

fn value(total: &str, kind: Kind, cells: &[Cell]) -> Option<String> {
    let texts: Vec<&str> = cells.iter().map(|c| c.text.trim()).filter(|t| !t.is_empty()).collect();
    match total {
        "filled" => return Some(texts.len().to_string()),
        "empty" => return Some((cells.len() - texts.len()).to_string()),
        "different" => {
            let values: HashSet<String> = cells.iter().flat_map(|c| &c.values).filter(|v| !v.is_empty()).map(|v| v.to_lowercase()).collect();
            return Some(values.len().to_string());
        }
        _ => {}
    }
    if kind == Kind::Day {
        if !texts.iter().all(|t| is_day(t)) {
            return None;
        }
        return match total {
            "min" => texts.iter().min(),
            "max" => texts.iter().max(),
            _ => None,
        }
        .map(|t| t.to_string());
    }
    // the names of persons, pages and files are no numbers, also when they look like some
    let name = |c: &Cell| !c.text.trim().is_empty() && matches!(c.kind, Some("user" | "page" | "file"));
    if cells.iter().any(|c| name(c) || (c.kind.is_none() && unclear(c.text.trim()))) {
        return None;
    }
    let numbers: Vec<f64> = texts.iter().map(|t| number(t)).collect::<Option<_>>()?;
    // (0.1 + 0.2 is 0.3 here)
    let digits = texts.iter().map(|t| decimals(t)).max()?.min(19);
    let sum = numbers.iter().fold(0.0, |a, b| a + b);
    Some(match total {
        "sum" | "average" if !sum.is_finite() => return None,
        "min" => numbers.iter().copied().reduce(f64::min).map(|n| rounded(n, 20))?,
        "max" => numbers.iter().copied().reduce(f64::max).map(|n| rounded(n, 20))?,
        "sum" => rounded(sum, digits),
        _ => rounded(sum / numbers.len() as f64, (digits + 1).max(2)),
    })
}

/// `-12`, `3.5` and `1e3`.
fn number(t: &str) -> Option<f64> {
    let (digits, power) = t.split_once(['e', 'E']).unwrap_or((t, "0"));
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let digits = digits.strip_prefix('-').unwrap_or(digits);
    let written = digits.split_once('.').map_or(all_digits(digits), |(a, b)| all_digits(a) && all_digits(b));
    (written && all_digits(power.strip_prefix(['+', '-']).unwrap_or(power))).then(|| t.parse().ok()).flatten().filter(|n: &f64| n.is_finite())
}

/// `1.200` in a table is one thousand two hundred in some countries: not to be guessed.
fn unclear(t: &str) -> bool {
    let mut parts = t.strip_prefix('-').unwrap_or(t).split('.');
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let first = parts.next().is_some_and(|p| (1..=3).contains(&p.len()) && digits(p) && !p.starts_with('0'));
    let rest: Vec<&str> = parts.collect();
    first && !rest.is_empty() && rest.iter().all(|p| p.len() == 3 && digits(p))
}

fn is_day(t: &str) -> bool {
    t.len() == 10 && t.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

/// How many decimals a number is written with.
fn decimals(t: &str) -> usize {
    let (digits, power) = t.split_once(['e', 'E']).unwrap_or((t, "0"));
    let written = digits.split_once('.').map_or(0, |(_, d)| d.len()) as i64;
    written.saturating_sub(power.parse().unwrap_or(0)).max(0) as usize
}

/// With at most so many decimals, half of the last one up, as browsers do it.
fn rounded(n: f64, digits: usize) -> String {
    let written = n.abs().to_string();
    let (whole, part) = written.split_once('.').unwrap_or((&written, ""));
    if part.len() <= digits {
        return n.to_string();
    }
    let mut kept: Vec<u8> = whole.bytes().chain(part.bytes().take(digits)).collect();
    if part.as_bytes()[digits] >= b'5' {
        let mut at = kept.len();
        loop {
            if at == 0 {
                kept.insert(0, b'1');
                break;
            }
            at -= 1;
            if kept[at] < b'9' {
                kept[at] += 1;
                break;
            }
            kept[at] = b'0';
        }
    }
    let text: String = kept.into_iter().map(char::from).collect();
    let (whole, part) = text.split_at(text.len() - digits);
    let part = part.trim_end_matches('0');
    let text = if part.is_empty() { whole.to_string() } else { format!("{whole}.{part}") };
    if n < 0.0 && text.bytes().any(|b| (b'1'..=b'9').contains(&b)) { format!("-{text}") } else { text }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cells<'a>(kind: Option<&'a str>, texts: &[&'a str]) -> Vec<Cell<'a>> {
        texts.iter().map(|t| Cell { text: t, kind: kind.filter(|_| !t.is_empty()), values: vec![t] }).collect()
    }

    #[test]
    fn totals_of_numbers() {
        let c = cells(Some("number"), &["0.1", "0.2", "", "-4", "1e3"]);
        let of = |total: &str| value(total, kind_of(&c), &c).unwrap();
        assert_eq!(["sum", "average", "min", "max", "filled", "empty"].map(of), ["996.3", "249.08", "-4", "1000", "4", "1"]);
        assert_eq!(rounded(1.005, 2), "1.01");
        assert_eq!(rounded(0.125, 2), "0.13");
        assert_eq!(rounded(99.999, 2), "100");
        assert_eq!(rounded(-0.001, 2), "0");
        assert_eq!(rounded(12.0, 0), "12");
        assert_eq!(rounded(9.5, 0), "10");
        let of = |total: &str, c: &[Cell]| value(total, Kind::Number, c);
        assert_eq!(of("min", &cells(None, &["1e-300"])), Some("0".into()));
        assert_eq!(of("sum", &cells(None, &["1e-9223372036854775808", "1"])), Some("1".into()));
        assert_eq!(of("sum", &cells(None, &["1e308", "1e308"])), None);
        assert_eq!(of("max", &cells(None, &["1e308", "1e308"])), Some(1e308.to_string()));
        let mixed = [Cell { text: "5", kind: Some("number"), values: vec![] }, Cell { text: "", kind: Some("page"), values: vec![] }];
        assert_eq!(of("sum", &mixed), Some("5".into()));
        assert_eq!(of("sum", &cells(None, &["-0"])), Some("0".into()));
        assert_eq!(of("sum", &cells(Some("page"), &["2024", "2025"])), None, "titles are no numbers");
    }

    #[test]
    fn values_that_cannot_be_read() {
        let of = |total: &str, c: &[Cell]| value(total, kind_of(c), c);
        assert_eq!(of("sum", &cells(None, &["12", "3.5"])), Some("15.5".into()));
        for unread in ["1.200", "about 3", "1,5", "NaN", "inf", "+1", ".5", "5.", "1e999"] {
            assert_eq!(of("sum", &cells(None, &["12", unread])), None, "{unread}");
        }
        assert_eq!(of("sum", &cells(Some("number"), &["1.125"])), Some("1.125".into()), "a number property is clear");
        assert_eq!(of("sum", &cells(None, &["", ""])), None);
        assert_eq!(of("sum", &[]), None);
        assert_eq!(text("en", "sum", Kind::Number, &[]), "Sum –");
    }

    #[test]
    fn totals_of_days_and_labels() {
        let c = cells(None, &["2027-02-10", "", "2026-12-30"]);
        assert_eq!(kind_of(&c), Kind::Day);
        assert_eq!(text("de", "min", Kind::Day, &c), format!("{} 2026-12-30", tr("de", "Earliest", &[])));
        assert_eq!(value("max", Kind::Day, &c), Some("2027-02-10".into()));
        assert_eq!(value("sum", Kind::Day, &c), None);
        let c = vec![
            Cell { text: "Ann, Ben", kind: Some("multiselect"), values: vec!["Ann", "Ben"] },
            Cell { text: "ben", kind: Some("multiselect"), values: vec!["ben"] },
        ];
        assert_eq!(value("different", kind_of(&c), &c), Some("2".into()));
    }

    #[test]
    fn the_parameter() {
        assert_eq!(parse("Cost%2C net:sum, a:b:filled, Name:other, :sum, x"), [("cost, net".to_string(), "sum".to_string()), ("a:b".into(), "filled".into())]);
    }
}
