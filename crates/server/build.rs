//! Build identity for Admin → Status (issue #34): the commit the binary was built from and its date.
//! Taken from `WIKICRAFT_COMMIT` / `WIKICRAFT_COMMIT_DATE` (Docker builds have no `.git`), else from git.
//! Both stay empty when neither is available.

use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").env("TZ", "UTC").args(args).output().ok()?;
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (out.status.success() && !s.is_empty()).then_some(s)
}

fn main() {
    println!("cargo:rerun-if-env-changed=WIKICRAFT_COMMIT");
    println!("cargo:rerun-if-env-changed=WIKICRAFT_COMMIT_DATE");
    // a new commit or checkout rebuilds this
    for path in
        [git(&["rev-parse", "--path-format=absolute", "--git-path", "HEAD"]), git(&["rev-parse", "--path-format=absolute", "--git-path", "packed-refs"])]
            .into_iter()
            .flatten()
    {
        println!("cargo:rerun-if-changed={path}");
    }
    if let Some(r) = git(&["symbolic-ref", "-q", "HEAD"]).and_then(|r| git(&["rev-parse", "--path-format=absolute", "--git-path", &r])) {
        println!("cargo:rerun-if-changed={r}");
    }
    let env = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    // the commit's date as YYYYMMDD (UTC), so equal sources give equal builds
    let (commit, date) = match env("WIKICRAFT_COMMIT") {
        Some(c) => (c, env("WIKICRAFT_COMMIT_DATE").unwrap_or_default()),
        None => (
            git(&["rev-parse", "HEAD"]).unwrap_or_default(),
            git(&["show", "-s", "--no-show-signature", "--date=format-local:%Y%m%d", "--format=%cd", "HEAD"]).unwrap_or_default(),
        ),
    };
    println!("cargo:rustc-env=WIKICRAFT_COMMIT={commit}");
    println!("cargo:rustc-env=WIKICRAFT_COMMIT_DATE={date}");
}
