# WikiCraft admin guide

For the people who install and run WikiCraft. The full list of settings is in the
[configuration reference](configuration.md); this guide explains how the pieces fit together.

## Install

WikiCraft is one program plus PostgreSQL (15 or newer).

**Docker Compose** (simplest):

```bash
curl -LO https://github.com/ortic/WikiCraft/releases/latest/download/docker-compose.yml
echo "WIKICRAFT_DB_PASSWORD=$(openssl rand -hex 16)" > .env
docker compose up -d          # WikiCraft on :8787 and PostgreSQL
```

This runs the released image, `ghcr.io/ortic/wikicraft`. `WIKICRAFT_VERSION=0.1.0` in `.env` stays with one
version instead of the latest. The `docker-compose.yml` in the repository builds the image from source
instead.

Put further settings into a file `docker-compose.override.yml` beside it, which Docker Compose reads as
well. Then `docker-compose.yml` can be replaced by the one of a newer release:

```yaml
services:
  wikicraft:
    environment:
      WIKICRAFT_IMPORT_MAX_TOTAL_MB: 2048
```

**Single binary**: each [release](https://github.com/ortic/WikiCraft/releases) has one for Linux (x86-64
and ARM), with the web app inside. SAML sign-in is only in the Docker image.

```bash
export WIKICRAFT_DATABASE_URL=postgres://wikicraft:secret@db.internal:5432/wikicraft
export WIKICRAFT_BASE_URL=https://wiki.example.com
export WIKICRAFT_DATA_DIR=/var/lib/wikicraft
./wikicraft serve
```

**Kubernetes / several replicas**: see [`deploy/kubernetes`](../deploy/kubernetes) and
[Deployment and scaling](deployment.md) (S3 for attachments, `WIKICRAFT_SEARCH=postgres`,
`WIKICRAFT_CLUSTER=postgres`; no sticky sessions needed).

Database migrations run on startup (serialized by an advisory lock, so rolling updates are safe).

**Which build runs**: Admin → Overview → System shows the version together with the build, i.e. the
date (`20261221`) and the commit it was built from, linked on GitHub. Builds from a git checkout
find it themselves. A Docker build has no `.git`, so pass it in:

```bash
docker build \
  --build-arg WIKICRAFT_COMMIT=$(git rev-parse HEAD) \
  --build-arg WIKICRAFT_COMMIT_DATE=$(TZ=UTC git show -s --date=format-local:%Y%m%d --format=%cd) \
  -t wikicraft .
```

Without them, only the version is shown.

### Behind a reverse proxy

Terminate TLS at your proxy (nginx, Traefik, Caddy, an ingress) and forward to port 8787,
**including WebSocket upgrades** for `/api/pages/*/collab` (live editing). Then set:

- `WIKICRAFT_BASE_URL=https://wiki.example.com`: used in links, e-mails, SSO redirects; with an
  `https://` URL WikiCraft also sends `Strict-Transport-Security`.
- `WIKICRAFT_SECURE_COOKIES=true`.

Example for nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;   # map $http_upgrade → upgrade/close
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 2g;                            # attachment and import uploads
}
```

## First start

The first visit shows the setup wizard: workspace name and the **owner** account. Everything
else is configured afterwards:

- *Administration → Overview*: workspace name and logo, announcement banner, sharing and feature
  switches (public links, exports, *Ask the wiki*, personal spaces, space creation, who viewed a page), how long
  trashed pages are kept, e-mail status and a test message, usage numbers.
  Turn off *Allow workspace members to create spaces* to limit creating and copying spaces to
  workspace administrators, including creation of personal spaces where enabled.
- *Administration → Overview → Look and dates*: an accent colour for buttons, links and
  highlights (adjusted per theme so text stays readable), how dates are written (each reader's
  language, or a fixed pattern such as `DD.MM.YYYY`, also in exported report tables) and the
  default time zone for people who haven't set their own (it also decides when due-task
  reminders go out), and the default interface language for people who haven't chosen their own
  (otherwise their browser's language decides). The interface is available in English, German,
  French, Russian and Turkish; see [Translating WikiCraft](translating.md) to complete another language.
  *Deutsch (Du)* is the standard German option; choose *Deutsch (Sie)* to make formal German
  the workspace default instead.
  Pages open ready for editing by default; admins can choose reading mode here instead. Editors can switch
  with *Edit* and *Done editing*, or choose their own default in *Settings → Appearance*.
- *Administration → Overview → Attachments*: the largest file people may upload (up to the
  server's `WIKICRAFT_MAX_UPLOAD_MB`), blocked file types or a list of the only allowed ones, and
  storage limits per space and for the whole wiki (all versions of a file count; deleting
  attachments frees room). They apply to uploads and to the files in Markdown, HTML and Notion
  imports; Confluence imports and backup restores by admins aren't limited.
- *Administration → Overview → System*: the version, database, background jobs, search index
  (pages indexed of all pages), e-mail, file storage, sign-in providers and cluster mode.
- *Administration → Overview → Live editing*: links to the pages open in the live editor right
  now and who has them open (signed-in people by name, public-link visitors as a count). With
  several replicas, each lists the sessions it serves.
- *Administration → Users / Groups*: people and groups.
- *Administration → Import*: Confluence, Word, Markdown, HTML, Notion and Obsidian imports (a Word
  document can become one page, or a page per heading 1, or per heading 1 and 2), space
  backups, and the recent jobs (imports, restores, exports). **Cancel** stops a queued job at once
  and a running one at its next step (a cancelled restore removes the half-restored space).
  **Retry** runs a failed or cancelled job again; its upload is kept 7 days for that. A retried
  Confluence import runs as an update import, so it carries on instead of duplicating pages.
  From Notion, export as HTML to get the comments too (*Markdown & CSV* leaves them out). When an
  administrator imports them, their authors get accounts nobody can sign in to, as with a
  Confluence import; anybody else's import has them as their own comments that name the author.

## People and access

**Workspace roles**: *owner* (one, can't be demoted), *admin* (administration), *member*
(normal use, can create spaces), *guest* (sees only spaces they are explicitly added to, no
member directory).

**Space roles**, per user or group: *viewer*, *commenter*, *editor*, *admin*. Each space has a
default role for all members (or *none* for a private space) and optional anonymous read access.
Each space also has an **owner**, the person responsible for it: its creator at first. Space
admins hand it over in *Space settings → Details*; the new owner becomes a space admin and gets a
notification. *Administration → Spaces* lists the owners and marks spaces whose owner's account
was deactivated. Its **New spaces** card sets how spaces start out: the role everyone signed in
gets (preselected when someone creates a space; they can pick another) and people or groups
added to every new space with a role, e.g. a *Wiki gardeners* group as admins.

**Space permissions** fine-tune a role, as in Confluence. A role brings these permissions:

| Permission | From role | Confluence |
|---|---|---|
| Export | viewer | `EXPORTSPACE` |
| Add comments, delete own content | commenter | `COMMENT`, `REMOVEOWNCONTENT` |
| Add / delete pages, add / delete blog posts, add / delete files, delete others' comments, set page restrictions, archive pages | editor | `EDITSPACE`, `REMOVEPAGE`, `EDITBLOG`, `REMOVEBLOG`, `CREATEATTACHMENT`, `REMOVEATTACHMENT`, `REMOVECOMMENT`, `SETPAGEPERMISSIONS`, `ARCHIVEPAGE` |

In *Space settings → Permissions*, the permission count next to a grant (or next to the default
role) opens a checklist; unticked permissions are left out for that person or group, e.g. editors
who may change pages but not delete them. Permissions add up over everything that applies to
someone (their own grant, their groups, the default role), and space admins always have all of
them. *Delete own content* lets people delete pages, blog posts, comments and files they created
without the delete permissions. Editing page content stays with the editor role.

**Drafts** are the exception to all of this: an unpublished draft (and what's below it) is only
visible to the person who created it, space and workspace admins included, until they publish it.

**Page restrictions** narrow this down per page: *view* restrictions apply to the page and
everything below it (as in Confluence), *edit* restrictions to the page itself. *Inspect
permissions* on a page explains who can see or edit it and why, including the permissions a
grant leaves out.

Adding people:

- *Invite* sends an e-mail with a link (needs outgoing mail), or copies the link for you.
  Until it is accepted, *Cancel invitation* in the list of users takes it back; the link stops
  working.
- *Add with password* creates the account directly.
- *Open sign-up* (Administration → Users) lets anyone with an address at your domains create an
  account after confirming their e-mail.
- With single sign-on, accounts are created on first login (see below).

Deactivating someone signs them out everywhere and blocks every sign-in method. *Reset 2FA*
helps people who lost their authenticator. Imported Confluence authors without an account show
up when you tick *Show imported authors*; merge them into the right person with *Merge into…*
(see the [migration guide](migrating-from-confluence.md#5-people-imported-authors)).

## Sign-in

Local passwords work out of the box (turn them off with `WIKICRAFT_DISABLE_PASSWORD_LOGIN=true`
once SSO works). Add any number of providers through `WIKICRAFT_AUTH_PROVIDERS` (JSON, or a file
via `WIKICRAFT_AUTH_PROVIDERS_FILE`): OpenID Connect (Microsoft Entra ID, Google, GitLab, Okta,
Keycloak, Authentik, …), GitHub, LDAP / Active Directory and SAML 2.0. The
[configuration reference](configuration.md#sign-in-sso-ldap--active-directory-saml) lists every option
with examples.

Things worth deciding up front:

- `allowedDomains` / `allowedOrgs`: who may sign in at all.
- `autoCreate`: create accounts on first login, or only let existing / invited people in.
- `syncGroups`: mirror the provider's groups (then grant space roles to those groups).
- `trustEmail`: only for providers whose e-mail addresses you trust; an account is linked to an
  existing one (or claims an imported author) by verified e-mail.

People can turn on two-factor authentication (TOTP) or add passkeys under their profile; the
second step also applies after SSO sign-ins. A passkey that verified the person (PIN, fingerprint,
face) signs in without a password and counts as two factors. *Administration → Overview →
Two-factor authentication* can require it for administrators or for everyone (a passkey fulfils
it): until they've set it up, those people only see the setup screen. API tokens are separate
credentials and keep working, but can't change anyone's sign-in methods. *Reset two-factor* on a
user removes their code and their passkeys. With `WIKICRAFT_DISABLE_PASSWORD_LOGIN` a passkey alone
doesn't sign in (people removed in the identity provider must lose access); after single sign-on it
still works as the second step.

Passkeys belong to the host name of `WIKICRAFT_BASE_URL` and need https (or `localhost`): after a
move to another domain people sign in with their password and add their passkeys again. Browsers
don't accept passkeys on a bare IP address.

## E-mail

Set `WIKICRAFT_SMTP_URL` (`smtps://user:pass@host`, `smtp://user:pass@host:587?tls=required` or
`smtp://relay:25`) and `WIKICRAFT_MAIL_FROM`. WikiCraft then sends invitations, password resets,
sign-up confirmations and notification digests (mentions, comments, watched pages and spaces).
Mail goes through an outbox with retries; *Administration → Overview → E-mail* shows failures and
sends a test message.

## Virus scanning

Set `WIKICRAFT_CLAMAV` to a ClamAV daemon (`tcp://clamd:3310`, or `unix:///run/clamav/clamd.ctl`
on the same host) and every uploaded file is checked before it is stored, as are the files in
Markdown, HTML, Notion and Confluence imports and backup restores. Infected uploads are refused;
imports leave infected files out and report them. Each find is in the audit log
(`upload.infected`). If clamd can't be reached or a file is larger than its `StreamMaxLength`,
uploads are refused too; set `WIKICRAFT_CLAMAV_FAIL_OPEN=true` to let files through instead.
Raise `StreamMaxLength` in `clamd.conf` to match `WIKICRAFT_MAX_UPLOAD_MB`.

## Backups

**`wikicraft backup <file.zip>`** writes the whole installation into one file: a consistent
snapshot of the database (taken in one read-only transaction, so it runs while people work) and
every stored file it refers to, from local storage or S3. Run it with the same settings as the
server (`WIKICRAFT_DATABASE_URL`, storage variables), e.g. nightly from cron or a Kubernetes
CronJob, and copy the file off the machine:

```sh
wikicraft backup /backups/wikicraft-$(date +%F).zip
```

With Docker Compose, write it to the data volume and copy it out of the container:

```sh
docker compose exec wikicraft wikicraft backup /data/wikicraft.zip
docker compose cp wikicraft:/data/wikicraft.zip wikicraft-$(date +%F).zip
docker compose exec wikicraft rm /data/wikicraft.zip
```

**`wikicraft restore <file.zip>`** loads a backup into an **empty** database and the configured
storage, then upgrades it to the running version (a backup from an older WikiCraft restores into
a newer one; restore into the same PostgreSQL major version or a newer one). It also moves an
installation: to another server, from local storage to S3 (restore with the S3 settings), or to
a managed database. Afterwards start WikiCraft; the search index rebuilds itself. Semantic-search
vectors come along when the new database has pgvector; otherwise they are computed again. With Docker
Compose, in a directory whose volumes don't exist yet, before the first `docker compose up`:
`docker compose run --rm -v "$PWD:/backup" wikicraft restore /backup/wikicraft.zip`.

**How much you can lose, and how long it takes** (RPO / RTO): with nightly backups you lose at
most a day of work. For less, use PostgreSQL's own point-in-time recovery (continuous WAL
archiving, or your managed database's PITR) together with a versioned S3 bucket: then you can go
back to any minute. A restore takes about as long as loading the database and copying the files
(time it once with your own data to know your recovery time); the search index rebuild runs in
the background while the wiki is already usable.

Without the command, back up the same two things yourself, at the same point in time if you can:

1. **PostgreSQL** (pages, history, comments, users, permissions, the live editing state):
   `pg_dump -Fc wikicraft > wikicraft-$(date +%F).dump`, or your managed database's snapshots /
   point-in-time recovery.
2. **Attachments**: `WIKICRAFT_DATA_DIR/blobs` (local storage), or the S3 bucket (turn on
   versioning there).

WikiCraft's backup command and Space backups omit private whiteboard rounds and their unrevealed
drafts. Revealed notes are backed up with the board once saved. Full PostgreSQL snapshots, WAL
archives and unrestricted dumps can contain private drafts. If you use a logical dump and want the
same behavior as a WikiCraft backup, add `--exclude-table-data='*.whiteboard_note_rounds'` and
`--exclude-table-data='*.whiteboard_private_notes'` to `pg_dump`.

The search index (`WIKICRAFT_DATA_DIR/index`) doesn't need a backup: it rebuilds itself when it is
missing (or run `wikicraft reindex`). To restore such a backup: restore the database dump and the
files, then start WikiCraft.

Test your backups by restoring them somewhere now and then.

**Space backups** are a second layer: *Space settings → Export → Backup* produces a zip with
pages, history, comments, attachments and permissions, which *Administration → Import → Restore a
space backup* restores into a new space (also on another WikiCraft).

## Deleting content for good

Deleted pages go to their space's trash (*Space settings → Trash*), where editors can restore
them. Space admins can **Delete forever** single pages or **Empty trash**; that removes the pages
with their history, comments and attachments, and files no other page uses are removed from
storage. To do this automatically, set *Delete trashed pages for good after … days* under
*Administration → Overview* (0, the default, keeps them until someone deletes them). Purges are
recorded in the audit log.

## Upgrades

Read the [changelog](../CHANGELOG.md) and take a backup first. Then stop the old version (or roll the
deployment) and start the new one; with Docker Compose and the released image that is
`docker compose pull && docker compose up -d`. Migrations run automatically. Live editors reconnect on their
own.

A database that a newer version has used doesn't work with an older one: going back needs the backup.

**"Collation version mismatch" in the log**: `docker compose pull` also fetches newer builds of the PostgreSQL
image. When one comes with another version of the C library, PostgreSQL warns that text may sort differently
than before, and indexes on text can miss rows until they are rebuilt. Take a backup, then rebuild them once
while WikiCraft is stopped:

```bash
docker compose stop wikicraft
docker compose exec db psql -U wikicraft -c "REINDEX DATABASE wikicraft"
docker compose exec db psql -U wikicraft -c "ALTER DATABASE wikicraft REFRESH COLLATION VERSION"
docker compose start wikicraft
```

**From a build of your own to the released image**: the release must be at least as new as your build. In the
directory you start WikiCraft from, replace `docker-compose.yml` with the one of the release and put the
database password you have used so far into `.env` (`change-me` if you never set one). The volumes stay the
same as long as the name of the directory does.

## Monitoring

- `GET /api/health`: liveness; `GET /api/ready`: readiness (503 while shutting down or when the
  database is unreachable). `wikicraft healthcheck` probes it from inside the container.
- `GET /api/metrics`: Prometheus metrics (HTTP, latency, WebSockets, live documents, DB pool,
  jobs). Protect it with `WIKICRAFT_METRICS_TOKEN`.
- Logs go to stdout; `WIKICRAFT_LOG_FORMAT=json` for log shippers. Each request carries an
  `x-request-id`.
- *Administration → Audit log*: sign-ins and 2FA changes, users and groups (incl. merges),
  space and page permissions, trash / restore / archive, imports, space exports, API tokens,
  webhooks and workspace settings.

## Diagrams (draw.io)

`/draw.io diagram` opens draw.io's editor in embed mode. By default that is
`https://embed.diagrams.net`: the editor runs in the person's browser and gets the diagram from
the page; diagrams are stored in WikiCraft, not by diagrams.net. To keep even the editor on your
servers, run draw.io yourself (for example the `jgraph/drawio` container behind your proxy) and
set its https address under *Admin → Overview → draw.io diagrams*. An empty address turns
diagram editing off; existing diagrams stay visible as pictures.

An address that redirects (such as `https://app.diagrams.net`, which sends embed mode on to
`https://embed.diagrams.net`) works too. When draw.io doesn't answer within 20 seconds, the
editor says so and can be closed: usually a firewall, proxy or browser extension blocks the
draw.io address, or nothing runs there. People's browsers must be able to reach it; the
WikiCraft server itself never contacts draw.io.

## Issue trackers (Jira, GitHub, GitLab)

Issue chips (`/issue`, a pasted issue address, Confluence's Jira macro) show an issue's title and
status, looked up by the server and cached for ten minutes. With Jira connected, *Jira issues*
tables (`/jira issues`, and every imported Jira issues macro) run their JQL query there and show
the columns the macro names, cached for five minutes. Public GitHub and gitlab.com issues
work without setup. For the rest:

| Variable | Purpose |
|---|---|
| `WIKICRAFT_JIRA_URL` | Jira's address, e.g. `https://acme.atlassian.net` or an internal Data Center host |
| `WIKICRAFT_JIRA_USER` + `WIKICRAFT_JIRA_TOKEN` | Jira Cloud: an account's e-mail and API token |
| `WIKICRAFT_JIRA_TOKEN` alone | Jira Data Center: a personal access token |
| `WIKICRAFT_GITHUB_URL`, `WIKICRAFT_GITHUB_TOKEN` | GitHub Enterprise Server's address; a token for private repositories |
| `WIKICRAFT_GITLAB_URL`, `WIKICRAFT_GITLAB_TOKEN` | a self-managed GitLab; a `read_api` token for private projects |

The configured hosts may be on the internal network (other link previews may not). Every member
sees what the configured account sees of an issue they link (key, title, status), so use a
read-only account limited to what all members may know. Guests and visitors can't look issues up.

## PDF export and fonts

PDF exports are typeset on the server (no browser or extra service needed). Noto Sans is built in
for Latin, Greek and Cyrillic text; for other scripts (Chinese, Japanese, Korean, Arabic, Hebrew,
Thai, …) install fonts on the server, e.g. `apt install fonts-noto-cjk` in your image, or put
`.ttf`/`.otf` files in `<data dir>/fonts`. WikiCraft reads `/usr/share/fonts`,
`/usr/local/share/fonts` and `<data dir>/fonts` once, at the first PDF export after a start.

## AI features (optional)

- **MCP server** at `/api/mcp`: AI assistants (Claude and others) search, read and write pages
  with a person's API token and exactly that person's permissions.
- **Ask the wiki**: questions are answered from the pages the asker can open, with citations,
  by the model you set up. For Claude, set `WIKICRAFT_AI_API_KEY` (an Anthropic key). For a model
  in your own network, so that nothing leaves it, or another service with an OpenAI-compatible
  API: `WIKICRAFT_AI_PROVIDER=openai-compatible`, `WIKICRAFT_AI_BASE_URL` (e.g.
  `http://ollama:11434/v1`), `WIKICRAFT_AI_MODEL` (e.g. `llama3.1`) and, if the service needs one,
  `WIKICRAFT_AI_API_KEY`. Give a local model a context of 16,000 tokens or more
  (`OLLAMA_CONTEXT_LENGTH=16384` with Ollama): up to 24,000 characters of excerpts go with each
  question. Admin → Overview → *System* shows which model answers and whether it runs in your own
  network; the start-up log says why it is off when a setting is missing. Without a model set up
  nothing leaves your server, and a switch under *Sharing and features* turns it off again.
- **Retrieval API for other AI applications** (`/api/retrieve`, also the MCP tool `retrieve`):
  the passages that best answer a question, from the pages the caller can open. It works out of
  the box with keyword ranking. For semantic ranking as well, point WikiCraft at an
  OpenAI-compatible embeddings API (`WIKICRAFT_EMBEDDINGS_URL`, `WIKICRAFT_EMBEDDINGS_MODEL`,
  `WIKICRAFT_EMBEDDINGS_API_KEY`) and install pgvector ≥ 0.7 in the database (Docker: the
  `pgvector/pgvector:pg17` image; otherwise the `postgresql-17-pgvector` package and
  `CREATE EXTENSION vector;` as a superuser, unless WikiCraft's database user may create it). For
  a local model: `ollama pull nomic-embed-text`, then `WIKICRAFT_EMBEDDINGS_URL=http://ollama:11434/v1`,
  `WIKICRAFT_EMBEDDINGS_MODEL=nomic-embed-text`, `WIKICRAFT_EMBEDDINGS_QUERY_PREFIX="search_query: "`,
  `WIKICRAFT_EMBEDDINGS_DOCUMENT_PREFIX="search_document: "`. The first run embeds every passage in
  the background (Admin → Overview → *Retrieval* shows progress and the last error); afterwards
  only changed passages are embedded. With a cloud API, page text is sent to that provider.

## Security checklist

- [ ] HTTPS in front, `WIKICRAFT_BASE_URL` with `https://`, `WIKICRAFT_SECURE_COOKIES=true`.
- [ ] Secrets (database password, SMTP, SSO client secrets, AI key) from your secret store via
      environment variables or mounted files, not in images or the repository.
- [ ] SSO with `allowedDomains`, password sign-in off once SSO works, two-factor required for admins.
- [ ] Public links and exports: switch them off under *Sharing and features* if your data must
      not leave the wiki.
- [ ] Read-only API tokens for integrations and AI assistants that only need to read.
- [ ] Webhook and link-preview targets on private networks stay blocked unless you need them
      (`WIKICRAFT_WEBHOOK_ALLOW_PRIVATE`, `WIKICRAFT_UNFURL_ALLOW_PRIVATE`).
- [ ] Database backups tested by restoring them somewhere.

## Command line

```bash
wikicraft serve                                     # web server (default)
wikicraft migrate                                   # apply migrations and exit
wikicraft analyze-confluence export.zip             # Confluence dry run (JSON report)
wikicraft import-confluence export.zip --as-user admin@example.com [--space-key KEY] [--skip-history] [--skip-drafts] [--skip-trash] [--update [--overwrite-local-changes]]
wikicraft reindex                                   # rebuild the search index
wikicraft backup wikicraft.zip                      # database snapshot + files in one zip (while running)
wikicraft restore wikicraft.zip                     # into an empty database and the configured storage
wikicraft healthcheck                               # exit code reflects /api/health
```
