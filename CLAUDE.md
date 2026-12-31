# WikiCraft: notes for contributors and AI assistants

Read docs/development.md (building, tests, architecture) first. This file lists what a change has to
include **before** it is opened as a pull request. Each point comes from a review finding.

## Before opening a PR: run what CI runs

```bash
# backend: needs Postgres on 127.0.0.1:55432 (user/password/db "wikicraft", see docs/development.md)
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
cargo fmt --all                                   # CI runs --check: always format before committing
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --no-fail-fast

# frontend
cd web && npm ci && npm run typecheck && npm run build
node scripts/i18n.mjs extract && node scripts/i18n.mjs check de fr   # must report 100% for both

# browser tests, when the change touches the UI (see docs/development.md → Browser tests)
cd web && npm run build && cd ../e2e && npx playwright test
```

Don't open a PR with failing checks. `cargo test` covers more than the code you changed: the
openapi test and the `/features` / `/me` expectations break when you only add something.

## Checklist

**Formatting**
- Rust: `cargo fmt --all` (`rustfmt.toml`: width 160). Don't hand-format long expressions.
- TypeScript: follow the surrounding code (2 spaces, no semicolons, single quotes). There is no
  formatter, so match the file.

**Interface texts and translations** (see docs/translating.md)
- Every visible text goes through `t()` (`import { t } from '../i18n'`; some files import it as `tr`).
  Use whole sentences with `{placeholders}`, not sentences glued together from pieces.
- After adding, changing or removing texts, run `node scripts/i18n.mjs extract`. That regenerates
  `web/src/locales/messages.json`; commit it.
- The catalogs also hold server texts: e-mails (`crate::i18n::tr`) and literal error messages
  (`ApiError::bad("…")`, `NotFound("page")`), which `extract` finds in `crates/server/src`. A new
  or changed literal error message needs translations too. For a message with values, use
  `ApiError::bad_t("… {name} …", &[("name", &value)])` (`conflict_t`, `denied_t`), not `format!`.
- **Add the German and the French translation** to `de.json` and `fr.json` in the same PR. Both
  catalogs are complete, and `node scripts/i18n.mjs check de fr` must stay at 100%.
- Catalog format: one-space indentation, entries **in the order of `messages.json`** (insert a new
  key where it appears there, not at the end or next to related keys). `git diff` should then show
  only the added lines.
- French: typographic apostrophe `’`, « guillemets », a space before `:`; reuse the terms the
  catalog already uses (e.g. "espace de travail", "clé d’accès", "authentification unique").

**Server API**
- A new route in `crates/server/src/routes/mod.rs` also needs an entry in `scripts/gen-openapi.py`.
  Run `python3 scripts/gen-openapi.py` and commit `crates/server/openapi.yaml`; otherwise
  `routes::openapi::tests::spec_covers_every_route` fails.
- New fields in `/features`, `/admin/settings` or the `workspace` object of `/me` must be added to
  the exact-JSON assertions in `crates/server/tests/features.rs` (`feature_switches`,
  `workspace_look_and_dates`).
- Permissions are enforced on the server. Hiding a button is not enough: check every route that
  reaches the same action (e.g. create, copy and personal space).
- Database changes: a new numbered file in `crates/server/migrations/` (next free number; never
  edit an existing migration).
- Add an integration test in `crates/server/tests/` for new behaviour, including the forbidden and
  invalid cases (403/400).

**Behaviour and compatibility**
- Keep the existing behaviour by default. A change that alters what current users see or do (e.g.
  pages opening read-only) becomes an opt-in setting.
- Settings come with documentation: `docs/admin-guide.md` for workspace settings,
  `docs/user-guide.md` for personal ones.
- Content can be rewritten by the server: `Room::replace_content` replaces the whole Yjs document
  (REST/MCP edits, version restore, task ticks), and copies/backups rebuild it from JSON. Yjs
  relative positions or ids stored outside the document don't survive that. Keep a fallback.

**Pull requests**
- One topic per PR, branched from the current `master`. Rebase or merge `master` before asking
  for review if it moved, and resolve conflicts in tests and catalogs yourself.
- Describe what changed and how it was verified, and mention any behaviour change for existing
  installs.
- Allow edits by maintainers.
