# Configuration

All settings are flags or environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `WIKICRAFT_DATABASE_URL` | `postgres://wikicraft:wikicraft@127.0.0.1:55432/wikicraft` | PostgreSQL |
| `WIKICRAFT_BIND` | `127.0.0.1:8787` | listen address |
| `WIKICRAFT_BASE_URL` | `http://127.0.0.1:8787` | public URL |
| `WIKICRAFT_DATA_DIR` | `./data` | search index, uploads, local attachment storage, extra fonts (`fonts/`) |
| `WIKICRAFT_STATIC_DIR` | `./web/dist` | built frontend; when it holds no build, the copy embedded in the binary is served |
| `WIKICRAFT_S3_BUCKET` / `WIKICRAFT_S3_ENDPOINT` | — | store attachments and uploads in S3/MinIO/R2/Ceph |
| `WIKICRAFT_S3_REGION` / `WIKICRAFT_S3_ACCESS_KEY_ID` / `WIKICRAFT_S3_SECRET_ACCESS_KEY` | `AWS_*` env | S3 credentials |
| `WIKICRAFT_SEARCH` | `tantivy` | `tantivy` (embedded) or `postgres` (shared, for several replicas) |
| `WIKICRAFT_SEARCH_LANGUAGE` | `auto` | language whose word forms search matches (`auto`: the workspace's default language; `en`, `de`, `fr`, `es`, `it`, `nl`, `pt`, `tr`, … or `none`); tantivy only |
| `WIKICRAFT_CLUSTER` | `none` | `postgres` to run several replicas (live-edit relay) |
| `WIKICRAFT_LOG_FORMAT` | `text` | `json` for structured logs |
| `WIKICRAFT_METRICS_TOKEN` | — | bearer token for `/api/metrics` |
| `WIKICRAFT_MAX_UPLOAD_MB` | `2048` | max upload (attachments, imports) |
| `WIKICRAFT_IMPORT_MAX_TOTAL_MB` / `WIKICRAFT_IMPORT_MAX_FILE_MB` | `512` / `64` | largest Markdown / HTML / Notion import once unpacked (held in memory while it runs; when the export is a zip inside a zip, as Notion makes them, the inner zip counts too), and the largest file in it |
| `WIKICRAFT_CLAMAV` | — | virus scanning with ClamAV: `tcp://clamd:3310` or `unix:///run/clamav/clamd.ctl`; infected uploads are refused, imports leave infected files out |
| `WIKICRAFT_CLAMAV_FAIL_OPEN` | `false` | accept files when clamd can't be reached (default: refuse them) |
| `WIKICRAFT_SECURE_COOKIES` | `false` | set `true` behind HTTPS (an `https://` base URL also turns on HSTS) |
| `WIKICRAFT_SESSION_DAYS` | `30` | session lifetime |
| `WIKICRAFT_SESSION_IDLE_MINUTES` | `0` (off) | sign out sessions inactive this long |
| `WIKICRAFT_AUTH_PROVIDERS` / `_FILE` | — | sign-in providers (JSON list), see [below](#sign-in-sso-ldap--active-directory-saml) |
| `WIKICRAFT_GOOGLE_CLIENT_ID` / `_SECRET` / `_ALLOWED_DOMAINS` | — | "Continue with Google" shortcut |
| `WIKICRAFT_MICROSOFT_CLIENT_ID` / `_SECRET` / `_TENANT` / `_ALLOWED_DOMAINS` | — | "Continue with Microsoft" (Entra ID) shortcut |
| `WIKICRAFT_OIDC_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` / `_NAME` / `_AUTO_CREATE` | — | single generic OIDC provider (redirect URI `{BASE_URL}/api/auth/oidc/callback`) |
| `WIKICRAFT_DISABLE_PASSWORD_LOGIN` | `false` | turn off local passwords (SSO / LDAP only) |
| `WIKICRAFT_SMTP_URL` | — | outgoing mail: `smtps://user:pass@host` (TLS), `smtp://user:pass@host:587?tls=required` (STARTTLS) or `smtp://host:25` (plain, local relays); also turns on *Forgot password?* |
| `WIKICRAFT_MAIL_FROM` | `WikiCraft <wikicraft@localhost>` | sender address |
| `WIKICRAFT_WEBHOOK_ALLOW_PRIVATE` | `false` | let webhooks call private / loopback addresses |
| `WIKICRAFT_UNFURL_ALLOW_PRIVATE` | `false` | let link previews fetch private / loopback addresses (closed intranets only) |
| `WIKICRAFT_AI_PROVIDER` | — | the model behind *Ask the wiki*: `anthropic` (Claude) or `openai-compatible` (any server with an OpenAI-compatible chat API: Ollama, vLLM, llama.cpp's server, LM Studio, LocalAI, hosted services). Unset: `anthropic` when a key is set, `openai-compatible` when only a base URL is set, otherwise off (nothing leaves the server) |
| `WIKICRAFT_AI_API_KEY` | — | API key: required for Anthropic; sent as a bearer token to an OpenAI-compatible server when set (a local model usually needs none) |
| `WIKICRAFT_AI_MODEL` | `claude-opus-5-5` (Anthropic) | model; required for an OpenAI-compatible server, e.g. `llama3.1` |
| `WIKICRAFT_AI_BASE_URL` | `https://api.anthropic.com` (Anthropic) | API address: a gateway in front of Anthropic, or the OpenAI-compatible server's `/v1` address, e.g. `http://ollama:11434/v1` |
| `WIKICRAFT_AI_TIMEOUT_SECS` | `180` | how long an answer may take |
| `WIKICRAFT_EMBEDDINGS_URL` / `WIKICRAFT_EMBEDDINGS_MODEL` | — | OpenAI-compatible embeddings API and model: turns on semantic retrieval (e.g. `https://api.openai.com/v1` + `text-embedding-3-small`, or Ollama's `http://localhost:11434/v1` + `nomic-embed-text`); needs pgvector ≥ 0.7. Off when unset: keyword retrieval only, nothing leaves the server |
| `WIKICRAFT_EMBEDDINGS_API_KEY` | — | bearer token for the embeddings API |
| `WIKICRAFT_EMBEDDINGS_DIMENSIONS` | — | ask for shorter vectors (models that support it, like `text-embedding-3-*`); at most 4000 |
| `WIKICRAFT_EMBEDDINGS_QUERY_PREFIX` / `…_DOCUMENT_PREFIX` | — | text put before questions / passages for models trained with prefixes (`nomic-embed-text`: `search_query: ` / `search_document: `) |

## Sign-in: SSO, LDAP / Active Directory, SAML

Local accounts (e-mail + password) work out of the box. Any number of external providers can be
added; the login page shows a button per provider, and LDAP accounts use the normal password form
("E-mail or username"). `WIKICRAFT_AUTH_PROVIDERS` (or a mounted file via
`WIKICRAFT_AUTH_PROVIDERS_FILE`) takes a JSON list:

```json
[
  {"type": "oidc", "id": "microsoft", "preset": "microsoft", "tenant": "<tenant-id>",
   "clientId": "…", "clientSecret": "…", "groupsClaim": "groups", "syncGroups": true},
  {"type": "oidc", "id": "google", "preset": "google", "clientId": "…", "clientSecret": "…",
   "allowedDomains": ["acme.com"]},
  {"type": "oidc", "id": "keycloak", "name": "Acme SSO", "issuer": "https://sso.acme.com/realms/acme",
   "clientId": "wikicraft", "clientSecret": "…"},
  {"type": "github", "id": "github", "clientId": "…", "clientSecret": "…", "allowedOrgs": ["acme"]},
  {"type": "ldap", "id": "ad", "name": "ACME directory", "url": "ldaps://dc1.acme.local",
   "bindDn": "CN=wikicraft,OU=Service,DC=acme,DC=local", "bindPassword": "…",
   "baseDn": "DC=acme,DC=local", "syncGroups": true},
  {"type": "saml", "id": "okta", "name": "Okta", "idpMetadataUrl": "https://acme.okta.com/app/…/sso/saml/metadata"}
]
```

| Type | Covers | Notes |
|---|---|---|
| `oidc` | Microsoft Entra ID (`preset: microsoft` + `tenant`), Google (`preset: google`), GitLab (`preset: gitlab`), Okta, Keycloak, Authentik, Auth0, Zitadel, … (`issuer`) | authorization code + PKCE + nonce; redirect URI `{BASE_URL}/api/auth/sso/{id}/callback` |
| `github` | GitHub and GitHub Enterprise (`apiUrl`, `webUrl`) | verified primary e-mail; `allowedOrgs` restricts sign-in to org members |
| `ldap` | OpenLDAP, Active Directory, FreeIPA, lldap, … | search with a service account (`bindDn`), then bind as the user; `startTls`; default filter matches `uid`, `mail`, `sAMAccountName`, `userPrincipalName` (`userFilter` to override, `{username}` is escaped) |
| `saml` | Okta, Entra ID, ADFS, Keycloak, Shibboleth, OneLogin, … | build feature `saml` (on in the Docker image); SP metadata at `{BASE_URL}/api/auth/sso/{id}/metadata`, ACS `{BASE_URL}/api/auth/sso/{id}/acs`; signed responses only (no SHA-1), SP-initiated only |

Common options: `name` (button label), `allowedDomains` (only these e-mail domains),
`trustEmail` (use e-mail addresses the provider doesn't mark as verified — default on for LDAP,
SAML and single-tenant Microsoft, off otherwise; `true` also allows linking existing admin
accounts),
`autoCreate` (create accounts on first login; default on for private providers and for public
ones restricted by `allowedDomains` / `allowedOrgs`, off for unrestricted Google/GitHub), `defaultRole` (`member` /
`guest`), `syncGroups` (mirror the provider's groups into WikiCraft groups; a name already used by a
local group gets a "(provider)" suffix instead of taking that group over).

Accounts are linked by the provider's stable subject id; on first login an existing account with
the same verified e-mail (including authors imported from Confluence) is claimed. Deactivated
users can't sign in through any provider. Workspaces can require two-factor authentication for
admins or for everyone; it then applies after SSO sign-ins too.
