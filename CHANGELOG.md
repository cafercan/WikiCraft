# Changelog

What changed in each release, for those who run WikiCraft. Changes that need attention when updating
come first.

## 0.1.0

The first release of WikiCraft, a self-hosted team wiki with a real-time editor and an importer for
Confluence. Until now, everyone built it from source.

**What is in it**

- **Editor**: several people edit a page at the same time; tables, tasks, diagrams, drawings, whiteboards, comments, version history and templates
- **Organising**: spaces with page trees, page properties with reports as tables and boards, labels, full-text search that also looks into attached files
- **Permissions and sign-in**: space roles, page restrictions, guests and public links; OpenID Connect, GitHub, LDAP and SAML, two-factor authentication
- **Moving in and out**: import from Confluence (Data Center and Cloud), Notion, Markdown, HTML and Word; export as PDF, Word, Markdown and HTML, backup of the whole installation
- **Integrations**: REST API, webhooks, an MCP server, and optional answers from the wiki with an AI model of your choice
- **Languages**: English, German, French, Russian and Turkish

The [README](https://github.com/ortic/WikiCraft/blob/v0.1.0/README.md#features) has the full list.

**Install or update**

- **Docker**: `ghcr.io/ortic/wikicraft:0.1.0`, for x86-64 and ARM. The file `docker-compose.yml` below starts it together with PostgreSQL, see [Quick start](https://github.com/ortic/WikiCraft/blob/v0.1.0/README.md#quick-start-docker).
- **Linux binary**: `wikicraft-0.1.0-linux-….tar.gz` for x86-64 and ARM (`aarch64`), for systems with glibc 2.31 or newer such as Debian 11 and Ubuntu 20.04. It needs PostgreSQL 15 or newer and has everything but SAML sign-in, which only the Docker image has.
- **Coming from a build of your own**: back up first. The database is brought up to date at the first start. There is no way back to an older version except with that backup.

WikiCraft is young: features and the API can still change before 1.0. This list says so when they do.
Thank you to everyone who has contributed code, translations, ideas and bug reports!
