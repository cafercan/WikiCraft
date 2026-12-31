# Features

Everything WikiCraft does, by topic. How to use it is in the [user guide](user-guide.md).

## Writing and collaboration

- **Real-time co-editing** with live cursors (Yjs CRDT; the server speaks the y-websocket protocol via `yrs`)
- **Rich editor**: slash commands, drag handles, tables (merge, colours, sort, numbered rows, normal / wide / full width), task lists with assignees, due dates and reminders, callouts with custom icons, expand blocks, columns, text colours and highlights, code blocks with syntax highlighting, Mermaid diagrams, math, mentions, status lozenges, dates, decisions, table of contents, child pages, includes, embeds (YouTube, Vimeo, Loom, Figma, Miro, Google Docs) and link previews, file previews, links to any block, find & replace
- **Drawings**: Excalidraw sketches and draw.io diagrams stored in the page; image annotation, text wrap around images
- **Paste anything**: Markdown becomes formatted content, spreadsheet cells become tables, images upload on paste or drop
- **Drafts and history**: private drafts until published, scheduled publishing, minor changes, version history with word-by-word comparison and restore, "changed since your last visit" highlights
- **Templates and blueprints**: built-in and custom templates with variables, a default template per space or for the pages below a page, blueprints that file pages under an index page
- **Comments**: page and inline comments, threads, images, resolve/reopen, mentions, likes

## Organising and finding

- **Spaces**: page trees with folders and links, trash, archive, copy and move, blog with Atom feeds, space templates, categories and a space directory, personal spaces, shortcuts, an accent colour per space, key renames that keep old links working
- **Labels** on pages, blog posts and files; **page properties** (typed fields) with properties reports; live reports for content by label, recently updated pages, tasks and decisions
- **Search**: full text with snippets, inside attachments (PDF, Office, text), filters, saved searches, a **query language** (CQL: `space = ENG and label = runbook and lastModified > now("-30d")`) and browser search integration
- **People**: profiles with photos, a people directory, following people's activity, who viewed a page
- **Notifications**: watch pages, page trees or spaces; in-app and e-mail digests; "My tasks"

## Permissions and security

- Workspace roles, **space roles with Confluence's permission set** (add/delete pages, blog posts, comments and files, restrictions, export, archive, delete own content) per user, group and the space default
- Page view/edit restrictions (view restrictions are inherited, as in Confluence), *Inspect permissions*, access requests, anonymous (public) spaces, guests, public share links with expiry, password and subtree
- **Sign-in**: local accounts, OpenID Connect (Microsoft Entra ID, Google, GitLab, Okta, Keycloak, Authentik, …), GitHub, LDAP / Active Directory and SAML 2.0, several at once, with group sync; **two-factor authentication** (TOTP and recovery codes, can be required)
- Audit log, personal API tokens (read-only or read/write, expiring), virus scanning with ClamAV, strict CSP and HSTS

## Moving in and out

- **Confluence import**: classic XML exports and Cloud CSV exports with history, attachments, comments (incl. inline), labels, restrictions and space permissions, authors, statuses, drafts and trash, watches and favourites, 50+ macros mapped, links rewritten, a dry-run report, and update imports that bring later changes across. Old Confluence URLs (`/display/KEY/Title`, `viewpage.action?pageId=`, Cloud `/wiki/spaces/…/pages/ID`, `/x/` tiny links) redirect to the imported pages
- **Other imports**: Markdown / Obsidian, Notion (databases become page properties), HTML (incl. Confluence's HTML export) and Word (.docx)
- **Export**: pages and page trees as **PDF** (typeset on the server: cover, contents, headers, page numbers), Word, Markdown or HTML; whole spaces as a browsable static site, a Markdown folder tree or a full backup that restores into a new space

## Integrations and AI

- REST API with an OpenAPI 3.1 description, webhooks (JSON, Slack / Mattermost, Microsoft Teams, Google Chat)
- Built-in [MCP](https://modelcontextprotocol.io) server: Claude & co. search, query, read and write pages with the user's permissions
- Retrieval API for RAG: the passages that best answer a question (sections of pages and attached files, cut along headings), hybrid keyword + semantic ranking, permission-filtered, each with a link to the exact block; semantic part optional with any OpenAI-compatible embeddings API (OpenAI, Ollama, vLLM, Voyage, …) and pgvector
- *Ask the wiki*: answers from the pages a person can see, with sources (optional: Claude, or any model behind an OpenAI-compatible API, also one running in your own network such as Ollama or vLLM)

## Interface and administration

- English, German, French, Russian and Turkish ([translating](translating.md)); light, dark and high-contrast themes; mobile layout; checked against WCAG 2.2 AA
- Workspace name, logo, accent colour, date format, time zone and default language; announcement banner; feature switches; attachment limits and blocked file types; usage overview; space administration
