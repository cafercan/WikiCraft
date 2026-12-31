# WikiCraft

A self-hosted team wiki with a **Rust backend**, a real-time editor and first-class **Confluence
migration**. Built for teams that need a new home when Confluence Data Center reaches its end of
life (2029-03-28).

**Website:** <https://ortic.github.io/WikiCraft/>: features, screenshots and how to get started.

![A runbook page in WikiCraft: page tree, status, page properties, callout, tasks and a table](docs/screenshots/page.png)

## Features

- **Real-time editor**: co-editing with live cursors, slash commands, tables, tasks, callouts, code, Mermaid, math, Excalidraw and draw.io
- **Organised in spaces**: page trees, blogs, templates, labels, page properties with reports, version history, comments and notifications
- **Search** in pages and attached files, with filters and a query language (CQL)
- **Permissions as in Confluence**: space roles, page restrictions, guests, public links, audit log
- **Sign-in** with local accounts, OpenID Connect, GitHub, LDAP / Active Directory or SAML, and two-factor authentication
- **Import** from Confluence (Data Center and Cloud, with history, comments, permissions and working old links), Notion, Markdown / Obsidian, HTML and Word
- **Export** as PDF, Word, Markdown or HTML, and full backups
- **Integrations**: REST API, webhooks, a built-in MCP server, a retrieval API for RAG and *Ask the wiki* with Claude or a model in your own network
- **For everyone**: English, German, French, Russian and Turkish; light, dark and high-contrast themes; mobile layout; checked against WCAG 2.2 AA

The [full feature list](docs/features.md) has the details.

## Quick start (Docker)

With the [latest release](https://github.com/ortic/WikiCraft/releases/latest), in a new directory:

```bash
curl -LO https://github.com/ortic/WikiCraft/releases/latest/download/docker-compose.yml
echo "WIKICRAFT_DB_PASSWORD=$(openssl rand -hex 16)" > .env   # keep this file: the database has this password
docker compose up -d
open http://localhost:8787                              # the first visit runs the setup wizard
```

To update, make a backup and copy it out of the container, then start the new version:

```bash
docker compose exec wikicraft wikicraft backup /data/wikicraft.zip
docker compose cp wikicraft:/data/wikicraft.zip . && docker compose exec wikicraft rm /data/wikicraft.zip
docker compose pull && docker compose up -d
```

The [changelog](CHANGELOG.md) says what is new. Further [settings](docs/configuration.md) go into a file
`docker-compose.override.yml`, so that `docker-compose.yml` can be replaced by a newer one (the
[admin guide](docs/admin-guide.md#install) has an example). Each release also has Linux binaries.

Or build the current state from source, in a clone of this repository:

```bash
export WIKICRAFT_DB_PASSWORD=$(openssl rand -hex 16)   # else the database password is "change-me"
docker compose up -d                                    # builds the image on first start (takes a while)
open http://localhost:8787
```

## Documentation

| For | Page | What is in it |
|---|---|---|
| Everyone | [User guide](docs/user-guide.md) | reading, writing, collaborating, sharing |
| | [Features](docs/features.md) | the full list |
| | [Overview deck](docs/presentation/WikiCraft-overview.pptx) | PowerPoint slides for decision makers |
| Admins | [Admin guide](docs/admin-guide.md) | installing, people and permissions, backups, upgrades, command line |
| | [Configuration](docs/configuration.md) | every setting; sign-in with SSO, LDAP / Active Directory, SAML |
| | [Deployment and scaling](docs/deployment.md) | one instance or several replicas, logs, probes, metrics |
| | [Leaving Confluence Data Center](docs/migrating-from-confluence.md) | exporting, the dry run, importing, what maps to what |
| Integrations | [API and webhooks](docs/api.md) | REST endpoints, OpenAPI, webhooks and chat channels |
| | [AI features](docs/ai.md) | retrieval API (RAG), AI assistants (MCP), *Ask the wiki* |
| Contributors | [Development](docs/development.md) | building, tests, releases, architecture |
| | [Translating](docs/translating.md) | adding or completing a language |

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option. Third-party components and their licenses are listed in
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) (`scripts/third-party-licenses.py`; the Docker
image carries them in `/usr/share/doc/wikicraft`).

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in
the work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any
additional terms or conditions.
