# Development

Requirements: Rust ≥ 1.94, Node 20.19+ or 22.12+, PostgreSQL ≥ 15 (or Docker).

```bash
# Postgres for development (port 55432)
docker run -d --name wikicraft-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=wikicraft -e POSTGRES_PASSWORD=wikicraft -e POSTGRES_DB=wikicraft pgvector/pgvector:pg17

# frontend
cd web && npm install && npm run build && cd ..

# backend (serves web/dist, applies migrations automatically)
cargo run -p wikicraft -- serve          # http://127.0.0.1:8787

# a single binary: release builds embed web/dist as it is at build time
(cd web && npm run build) && cargo build --release -p wikicraft
./target/release/wikicraft serve         # no web/ directory needed next to it

# frontend dev server with hot reload (proxies /api to the backend)
cd web && npm run dev                     # http://127.0.0.1:5199
```

Interface texts go through `t()` with the English text as the key; `node web/scripts/i18n.mjs
check de fr` lists translations that are missing (see [translating](translating.md)).

Before opening a pull request, go through the checklist in [CLAUDE.md](../CLAUDE.md): the checks CI
runs, German and French translations, the OpenAPI spec and test expectations for new routes and
fields, and keeping existing behaviour by default.

## Tests

```bash
cargo test                                # unit + integration tests (needs the dev Postgres)
./research/confluence-import/fetch_xwiki_corpus.sh    # XWiki's Confluence test corpus (pinned), for the importer regression tests
./research/confluence-import/fetch_fixtures.sh        # optional: real Confluence exports
cargo test -p wikicraft-confluence --release --test real_exports -- --nocapture
```

Integration tests create a throwaway database per test, boot the full app on an ephemeral port
and exercise it over HTTP and WebSockets (auth/CSRF, permissions, collaboration between two Yjs
peers, both Confluence export formats end-to-end, exports, security regressions).

## Browser tests (end to end)

`e2e/` drives Chromium through one journey on a fresh database (24 steps): setup, rich content,
two people editing live, comments and search, public links, exports, two-factor sign-in, templates,
draw.io, history, page properties and reports, the workspace look, and accessibility checks
(axe, WCAG 2.2 AA; the high-contrast theme at 7:1).

```bash
cd web && npm run build && cd ../e2e
npm ci && npx playwright install chromium
npx playwright test      # starts the server on :8799 with a fresh database (scripts/e2e-server.sh)
E2E_BASE_URL=http://127.0.0.1:8799 npx playwright test   # against a server you started yourself
```

## Releases

1. In a pull request, change the version where it stands (`git grep -nF 0.1.0`: the `Cargo.toml` files,
   `web/package.json`, `scripts/gen-openapi.py`), run `cargo update -w`, `npm install` in `web/` and
   `python3 scripts/gen-openapi.py` for the files made from these, and describe the changes under
   `## <version>` in [CHANGELOG.md](../CHANGELOG.md).
2. When it is merged and CI has passed on `master`, tag that commit:
   `git tag v0.1.0 && git push origin v0.1.0`.
3. The [release workflow](../.github/workflows/release.yml) builds and tries the image and the binaries,
   pushes the image to `ghcr.io/ortic/wikicraft` (`0.1.0`, `0.1` and `latest`; a version such as
   `0.2.0-rc.1` only under its own name) and makes a **draft** of the release.
4. Look at the draft on GitHub and publish it. For the very first release, also make the package
   `wikicraft` public (its *Package settings*): new packages are private.

## Architecture

```
web/                React 19 + Tiptap 3 (ProseMirror) + Yjs, TanStack Query; translations in src/locales
crates/server       axum 0.8 HTTP API + WebSocket collaboration (yrs), sqlx/PostgreSQL,
                    tantivy search, object_store blobs, CQL, importers, Word and PDF (Typst)
                    exports, MCP server, CLI  → single binary
crates/doc-model    ProseMirror-compatible document model: Yjs ⇄ JSON (y-prosemirror format),
                    Markdown ⇄ JSON, safe HTML rendering, plain text
crates/confluence   Confluence export readers (entities.xml streaming, Cloud CSV),
                    storage-format → ProseMirror converter (50+ macros), import planner
```

Documents are stored as Yjs state (for collaboration) plus derived ProseMirror JSON and plain text
(for API, search, exports). Every block/inline type the importer produces exists in the editor
schema, so imported content stays fully editable.

See [`PLAN.md`](../PLAN.md) for the feature roadmap and competitive analysis, and
[`research/confluence-import/`](../research/confluence-import/) for the Confluence export analysis.
