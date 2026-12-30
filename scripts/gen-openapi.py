#!/usr/bin/env python3
"""Generates crates/server/openapi.yaml (OpenAPI 3.1) from the curated table below.
Run after adding routes; `cargo test -p wikicraft --lib openapi` fails when a route is missing."""
import yaml, pathlib

S = lambda name: {"$ref": f"#/components/schemas/{name}"}
arr = lambda x: {"type": "array", "items": x}
obj = lambda props, req=None: {"type": "object", "properties": props, **({"required": req} if req else {})}
uuid = {"type": "string", "format": "uuid"}
dt = {"type": "string", "format": "date-time"}
txt = {"type": "string"}
num = {"type": "integer"}
boolean = {"type": "boolean"}
anyobj = {"type": "object", "additionalProperties": True}

schemas = {
    "Error": obj({"error": txt, "message": txt, "template": {"type": "string", "description": "the message with {name} placeholders, as a key of the interface catalogs (only some messages)"}, "vars": {"type": "object", "additionalProperties": {"type": "string"}, "description": "values of the template's placeholders"}}),
    "User": obj({"id": uuid, "workspaceId": uuid, "email": {"type": ["string", "null"]}, "name": txt, "role": {"enum": ["owner", "admin", "member", "guest"]}, "status": {"enum": ["active", "invited", "deactivated", "placeholder"]}, "avatarUrl": {"type": ["string", "null"]}}),
    "Space": obj({"id": uuid, "key": txt, "name": txt, "ownerId": {"type": ["string", "null"], "format": "uuid", "description": "the person responsible (always a space admin)"}, "ownerName": {"type": ["string", "null"], "description": "single space only"}, "shortcuts": arr(obj({"title": txt, "url": txt})), "description": {"type": ["string", "null"]}, "icon": {"type": ["string", "null"], "description": "symbol[:color] from the WikiCraft icon set"}, "homePageId": uuid, "category": {"type": ["string", "null"]}, "defaultRole": {"enum": ["none", "viewer", "commenter", "editor", "admin"]}, "anonymousAccess": boolean, "role": txt, "perms": arr(S("Perm")), "starred": boolean, "watching": boolean}),
    "PmNode": {"type": "object", "description": "ProseMirror / Tiptap JSON node (type, attrs, content, text, marks)", "additionalProperties": True},
    "PageAccess": obj({"view": boolean, "comment": boolean, "edit": boolean, "admin": boolean, "perms": arr(S("Perm")), "own": {"type": "boolean", "description": "the caller created the page (\"delete own\" covers it)"}}),
    "Perm": {"enum": ["page.add", "page.delete", "blog.add", "blog.delete", "comment.add", "comment.delete", "attachment.add", "attachment.delete", "restrict", "export", "archive", "delete.own"], "description": "a space permission (Confluence's set): a role brings the ones at or below it, a grant may leave some out"},
    "SpaceGrant": obj({"subjectType": {"enum": ["user", "group"]}, "subjectId": uuid, "role": {"enum": ["viewer", "commenter", "editor", "admin"]}, "denied": arr(S("Perm")), "subjectName": {"type": ["string", "null"]}}),
    "PropertyType": {"type": "string", "enum": ["text", "number", "date", "user", "select", "multiselect", "url", "page", "file"]},
    "PageProperty": obj({"key": txt, "type": S("PropertyType"), "value": {"description": "string, number, list of strings (the labels of a multiselect, the ids of several persons, or of files) or null (user and page properties hold ids)"}, "label": {"type": ["string", "null"], "description": "the person's name or the linked page's title, when visible; the names of several persons in one text"}, "people": {"type": "array", "items": {"type": ["string", "null"]}, "description": "only for several persons: the name of each, null when gone"}, "files": {"type": "array", "items": obj({"id": uuid, "filename": txt, "mediaType": txt}), "description": "only for files: attachments of the page"}, "colors": {"type": "object", "additionalProperties": txt, "description": "only for select and multiselect: the colours chosen in the space for the values this page has"}}),
    "Page": obj({"id": uuid, "spaceId": uuid, "spaceKey": txt, "spaceName": txt, "parentId": {"type": ["string", "null"], "format": "uuid"}, "kind": {"enum": ["page", "folder", "blog", "link", "whiteboard"]}, "title": txt, "content": S("PmNode"), "version": num, "labels": arr(txt), "properties": arr(S("PageProperty")), "childTemplate": {"type": ["string", "null"], "description": "the template new pages below start from"}, "restricted": boolean, "createdAt": dt, "updatedAt": dt, "updatedByName": {"type": ["string", "null"]}, "breadcrumbs": arr(obj({"id": uuid, "title": txt})), "access": S("PageAccess")}),
    "PageListItem": obj({"id": uuid, "title": txt, "spaceId": uuid, "spaceKey": txt, "spaceName": txt, "updatedAt": dt, "updatedByName": {"type": ["string", "null"]}}),
    "NewPage": obj({"spaceKey": txt, "parentId": uuid, "title": txt, "draft": {"type": "boolean", "description": "an unpublished draft only you see until you publish it"}, "kind": {"enum": ["page", "folder", "blog", "link", "whiteboard"]}, "content": S("PmNode"), "markdown": {"type": "string", "description": "alternative to content"}, "templateId": txt, "variables": {"type": "object", "additionalProperties": {"type": "string"}, "description": "answers for the template's {{variables}} (by name); a variable without an answer becomes a hint to fill in, an empty answer removes it"}}, ["spaceKey"]),
    "Comment": obj({"id": uuid, "pageId": uuid, "parentId": {"type": ["string", "null"], "format": "uuid"}, "authorId": uuid, "authorName": txt, "content": S("PmNode"), "inline": {"type": ["object", "null"]}, "resolvedAt": {"type": ["string", "null"], "format": "date-time"}, "createdAt": dt, "likeCount": num, "liked": boolean}),
    "Attachment": obj({"id": uuid, "pageId": uuid, "filename": txt, "mediaType": txt, "size": num, "version": num, "createdByName": {"type": ["string", "null"]}, "createdAt": dt}),
    "SearchHit": obj({"pageId": uuid, "title": txt, "snippet": {"type": "string", "description": "HTML with <b> highlights"}, "spaceKey": txt, "spaceName": txt, "score": {"type": "number"}, "inPage": {"type": "boolean", "description": "false: the words are only in attached files (or labels, comments), not in the title or text"}, "files": {"type": "array", "description": "attached files the words were found in (at most 3)", "items": obj({"id": uuid, "filename": txt, "snippet": {"type": "string", "description": "HTML with <b> highlights; empty when only the name matches"}})}}),
    "Job": obj({"id": uuid, "kind": txt, "status": {"enum": ["queued", "running", "succeeded", "failed", "cancelled"]}, "progress": anyobj, "result": anyobj, "error": {"type": ["string", "null"]}, "createdAt": dt, "startedAt": {"type": ["string", "null"], "format": "date-time"}, "finishedAt": {"type": ["string", "null"], "format": "date-time"}, "cancelling": boolean, "attempts": num, "retryable": boolean}),
    "ShareLink": obj({"id": uuid, "token": txt, "includeChildren": boolean, "expiresAt": {"type": ["string", "null"], "format": "date-time"}, "views": num}),
    "Webhook": obj({"id": uuid, "name": txt, "url": txt, "events": arr(txt), "format": txt, "spaceKey": {"type": ["string", "null"]}, "active": boolean, "failureCount": num}),
    "WebhookEvent": obj({"event": txt, "timestamp": dt, "webhookId": uuid, "deliveryId": uuid, "data": anyobj}),
    "Task": obj({"pageId": uuid, "idx": num, "text": txt, "done": boolean, "due": {"type": ["string", "null"], "format": "date"}, "pageTitle": txt, "spaceKey": txt}),
    "Restriction": obj({"kind": {"enum": ["view", "edit"]}, "subjectType": {"enum": ["user", "group"]}, "subjectId": uuid}),
    "Group": obj({"id": uuid, "name": txt, "memberCount": num}),
    "Notification": obj({"id": uuid, "kind": txt, "pageId": uuid, "pageTitle": txt, "actorName": txt, "data": anyobj, "createdAt": dt, "readAt": {"type": ["string", "null"], "format": "date-time"}}),
    "WhiteboardTimer": obj({"revision": num, "remainingMs": num, "status": {"enum": ["idle", "running", "paused", "finished"]}}, ["revision", "remainingMs", "status"]),
}

def body(schema, ctype="application/json"):
    return {"required": True, "content": {ctype: {"schema": schema}}}

def multipart(fields):
    return body(obj({**fields, "file": {"type": "string", "format": "binary"}}, ["file"]), "multipart/form-data")

def resp(schema=None, code="200", desc="OK"):
    r = {"description": desc}
    if schema is not None:
        r["content"] = {"application/json": {"schema": schema}}
    return {code: r}

NO = {"204": {"description": "Done"}}
# (path, method, tag, summary, extra) — extra: request body / responses / public / params
R = []
def op(path, method, tag, summary, req=None, res=None, public=False, desc=None, query=None):
    R.append((path, method, tag, summary, req, res, public, desc, query))

q = lambda name, d, schema=txt: {"name": name, "in": "query", "required": False, "description": d, "schema": schema}

# auth & account
op("/setup", "get", "Auth", "Whether first-run setup is needed", res=resp(obj({"needsSetup": boolean})), public=True)
op("/setup", "post", "Auth", "First-run setup: create the workspace and its owner", req=body(obj({"workspaceName": txt, "name": txt, "email": txt, "password": txt})), public=True)
op("/auth/login", "post", "Auth", "Sign in with e-mail (or directory username) and password", req=body(obj({"email": txt, "password": txt})), res=resp(obj({"ok": boolean, "mfaRequired": boolean, "mfaToken": txt, "methods": arr({"enum": ["code", "passkey"]})}), desc="Session cookie set, or a two-factor challenge with the methods the person has"), public=True)
PASSKEY_ANSWER = obj({"id": txt, "rawId": txt, "type": txt, "response": obj({"clientDataJSON": txt, "authenticatorData": txt, "signature": txt, "userHandle": {"type": ["string", "null"]}})}, ["rawId", "response"])
op("/auth/mfa", "post", "Auth", "Complete a sign-in with a TOTP or recovery code, or a passkey (after /auth/mfa/passkey)", req=body(obj({"mfaToken": txt, "code": txt, "passkey": PASSKEY_ANSWER})), public=True)
op("/auth/mfa/passkey", "post", "Auth", "Second step with a passkey: options for navigator.credentials.get() (null without passkeys) and the methods the person has", req=body(obj({"mfaToken": txt})), res=resp(obj({"methods": arr(txt), "publicKey": {"type": ["object", "null"]}})), public=True)
op("/auth/passkey/options", "post", "Auth", "Start a sign-in with a passkey alone (binary values base64url); off when single sign-on is enforced", res=resp(obj({"token": txt, "publicKey": anyobj})), public=True)
op("/auth/passkey", "post", "Auth", "Sign in with a passkey that verified the person (PIN, fingerprint, face): no password, no second step", req=body(obj({"token": txt, "credential": PASSKEY_ANSWER}, ["token", "credential"])), res=resp(obj({"ok": boolean}), desc="Session cookie set"), public=True)
op("/auth/logout", "post", "Auth", "Sign out (deletes the session)", res=NO)
op("/auth/providers", "get", "Auth", "Configured sign-in providers (SSO buttons, LDAP) and whether passwords and passkeys alone sign in", res=resp(obj({"passwordLogin": boolean, "passkeyLogin": boolean, "passwordReset": boolean, "providers": arr(anyobj)})), public=True)
op("/auth/forgot", "post", "Auth", "Request a password reset e-mail (always 204)", req=body(obj({"email": txt})), res=NO, public=True)
op("/auth/reset", "post", "Auth", "Set a new password with a reset token (signs in)", req=body(obj({"token": txt, "password": txt})), public=True)
op("/auth/invite", "get", "Auth", "Invitation details for a token", public=True, query=[{"name": "token", "in": "query", "required": True, "schema": txt}])
op("/auth/accept-invite", "post", "Auth", "Accept an invitation (sets name and password, signs in)", req=body(obj({"token": txt, "name": txt, "password": txt})), public=True)
op("/auth/signup", "get", "Auth", "Whether sign-up is open and for which e-mail domains", res=resp(obj({"enabled": boolean, "domains": arr(txt)})), public=True)
op("/auth/signup", "post", "Auth", "Ask for an account (allowed domains only): mails a confirmation link; same answer for every address", req=body(obj({"email": txt}, ["email"])), res=resp(None, "204", "Requested"), public=True)
op("/admin/signup", "get", "Admin", "Sign-up domains", res=resp(obj({"domains": arr(txt), "mailConfigured": boolean})))
op("/admin/signup", "put", "Admin", "Set the sign-up domains (empty = invitation only)", req=body(obj({"domains": arr(txt)}, ["domains"])), res=resp(obj({"domains": arr(txt), "mailConfigured": boolean})))
ANNOUNCEMENT = obj({"text": txt, "level": {"enum": ["info", "warning", "success"]}, "id": txt})
op("/announcement", "get", "Admin", "The workspace announcement banner (null when there is none)", res=resp(ANNOUNCEMENT))
op("/admin/announcement", "put", "Admin", "Set the announcement banner (empty text removes it)", req=body(obj({"text": txt, "level": {"enum": ["info", "warning", "success"]}}, ["text"])), res=resp(ANNOUNCEMENT))
op("/auth/sso/{id}/login", "get", "Auth", "Start SSO login (redirect to the identity provider)", public=True, query=[q("next", "path to return to")])
op("/auth/sso/{id}/callback", "get", "Auth", "OIDC / GitHub callback", public=True)
op("/auth/sso/{id}/acs", "post", "Auth", "SAML assertion consumer service (build feature `saml`)", public=True)
op("/auth/sso/{id}/metadata", "get", "Auth", "SAML service-provider metadata (build feature `saml`)", public=True)
op("/auth/oidc", "get", "Auth", "Legacy single-OIDC provider info", public=True)
op("/auth/oidc/login", "get", "Auth", "Legacy single-OIDC login", public=True)
op("/auth/oidc/callback", "get", "Auth", "Legacy single-OIDC callback", public=True)
op("/me", "get", "Account", "Current user and workspace (with its look and date conventions), the person's own time zone and interface language", res=resp(obj({"user": {"oneOf": [S("User"), {"type": "null"}]}, "workspace": obj({"id": uuid, "name": txt, "defaultLanguage": {"type": ["string", "null"]}}), "timeZone": {"type": ["string", "null"]}, "language": {"type": ["string", "null"], "description": "interface language (null = the workspace default, else the browser's)"}, "treeExpandOnOpen": {"type": "boolean", "description": "whether opening a page from the page tree also expands its child pages"}})), public=True)
op("/me/tokens", "get", "Account", "Personal API tokens")
op("/me/tokens", "post", "Account", "Create a personal API token (shown once). A read scope allows no changes (GET, Markdown conversion, Ask the wiki; MCP read tools); no token can change sign-in methods (passkeys, two-factor)", req=body(obj({"name": txt, "expiresInDays": num, "scope": {"enum": ["write", "read"]}})))
op("/me/tokens/{id}", "delete", "Account", "Delete a personal API token", res=NO)
op("/me/preferences", "get", "Account", "Notification e-mail preference")
op("/me/preferences", "put", "Account", "Set notification preferences (only the fields sent change)", req=body(obj({"emailNotifications": {"enum": ["all", "important", "none"]}, "emailDigest": {"enum": ["soon", "hourly", "daily"], "description": "how often notification e-mails go out"}, "muted": arr(txt)})))
op("/me/space", "get", "Spaces", "Your personal space (key or null)", res=resp(obj({"key": txt})))
op("/me/space", "post", "Spaces", "Create (or get) your private personal space", res=resp(S("Space"), "201", "Created"))
op("/me/sessions", "get", "Account", "Active sessions of the current user")
op("/me/sessions/{id}", "delete", "Account", "Sign out one session", res=NO)
op("/me/sessions/revoke-others", "post", "Account", "Sign out everywhere else")
op("/me/mfa", "get", "Account", "Two-factor status")
PASSKEY = obj({"id": uuid, "name": txt, "backedUp": {"type": "boolean", "description": "synced to the person's other devices"}, "createdAt": dt, "lastUsedAt": {"type": ["string", "null"], "format": "date-time"}})
op("/me/passkeys", "get", "Account", "Your passkeys", res=resp(arr(PASSKEY)))
op("/me/passkeys/options", "post", "Account", "Options for navigator.credentials.create() (binary values base64url); needs a sign-in from the last 15 minutes or the password", req=body(obj({"password": txt})), res=resp(obj({"token": txt, "publicKey": anyobj})))
op("/me/passkeys", "post", "Account", "Store a new passkey (the answer of navigator.credentials.create(), as PublicKeyCredential.toJSON())", req=body(obj({"token": txt, "name": txt, "credential": obj({"rawId": txt, "response": obj({"clientDataJSON": txt, "attestationObject": txt, "transports": arr(txt)})})}, ["token", "credential"])), res=resp(PASSKEY, "201", "Added"))
op("/me/passkeys/{id}", "patch", "Account", "Rename a passkey", req=body(obj({"name": txt}, ["name"])), res=resp(PASSKEY))
op("/me/passkeys/{id}", "delete", "Account", "Remove a passkey; needs a sign-in from the last 15 minutes or the password", req=body(obj({"password": txt})), res=NO)
op("/me/mfa/setup", "post", "Account", "Start TOTP enrolment (secret, otpauth URI, QR SVG); with a passkey already, needs a sign-in from the last 15 minutes or the password", req=body(obj({"password": txt})))
op("/me/mfa/enable", "post", "Account", "Confirm TOTP enrolment; returns recovery codes", req=body(obj({"code": txt})))
op("/me/mfa/disable", "post", "Account", "Turn off two-factor (password or code)", req=body(obj({"password": txt, "code": txt})), res=NO)
op("/me/mfa/recovery-codes", "post", "Account", "Replace the recovery codes", req=body(obj({"code": txt})))
# users & groups
op("/people", "get", "People", "People directory (accounts, not imported authors); q searches name, title, department, location", query=[q("q", "search"), q("department", "only this department")], res=resp(obj({"people": arr(obj({"id": uuid, "name": txt, "jobTitle": {"type": ["string", "null"]}, "department": {"type": ["string", "null"]}, "location": {"type": ["string", "null"]}, "timezone": {"type": ["string", "null"]}, "avatarUrl": {"type": ["string", "null"]}})), "departments": arr(obj({"name": txt, "count": num}))})))
op("/people/{id}", "get", "People", "A profile: job, department, location, time zone, bio, personal space and the pages they edited lately (those you can see); e-mail for admins and themself")
op("/people/{id}/follow", "put", "People", "Follow someone: their edits and comments show in /activity?scope=following (only on pages you can see)", res=NO)
op("/people/{id}/follow", "delete", "People", "Stop following someone", res=NO)
op("/me/following", "get", "People", "The people you follow")
op("/people/avatars", "get", "People", "Picture URLs by person id (people who uploaded one)", res=resp({"type": "object", "additionalProperties": txt}))
op("/me/avatar", "post", "People", "Upload a profile picture (PNG, JPEG, WebP or GIF up to 8 MB; cropped square, scaled to 256 px, stored as PNG)", req=multipart({"file": {"type": "string", "format": "binary"}}), res=resp(obj({"avatarUrl": txt})))
op("/me/avatar", "delete", "People", "Remove your profile picture", res=NO)
op("/users/{id}/avatar", "get", "People", "A profile picture (PNG)")
op("/me/profile", "put", "People", "Update your profile (fields left out stay; empty clears)", req=body(obj({"jobTitle": txt, "department": txt, "location": txt, "timezone": {"type": "string", "description": "IANA name, e.g. Europe/Zurich"}, "bio": txt, "language": {"type": "string", "description": "interface language: en, de, fr, es, pt, it, nl, pl, ru, tr, ja, zh, ko, ar, he; \"\" = the workspace default"}, "treeExpandOnOpen": {"type": "boolean", "description": "whether opening a page from the page tree also expands its child pages"}})))
op("/users", "get", "Users", "People in the workspace", res=resp(arr(S("User"))), query=[q("q", "name/e-mail filter"), q("include_placeholders", "include imported authors", boolean)])
op("/users", "post", "Users", "Create a user with a password (admins)", req=body(obj({"email": txt, "name": txt, "password": txt, "role": txt})))
op("/users/invite", "post", "Users", "Invite someone by e-mail (admins)", req=body(obj({"email": txt, "name": txt, "role": txt})), res=resp(obj({"id": uuid, "inviteUrl": txt, "emailed": boolean}), "201", "Created"))
op("/users/{id}/invite", "delete", "Users", "Cancel an invitation that wasn't accepted yet; someone the wiki already names stays as a name without an account (admins)", res=NO)
op("/users/{id}", "patch", "Users", "Update a user (self: name/password; admins: role/status)", req=body(obj({"name": txt, "role": txt, "status": txt, "password": txt})), res=NO)
op("/users/{id}/merge", "post", "Users", "Merge an imported placeholder user into an existing account: authorship, permissions, likes, watches and mentions move to it (admins)", req=body(obj({"intoUserId": uuid}, ["intoUserId"])), res=resp(obj({"mergedInto": uuid, "moved": anyobj})))
op("/users/{id}/reset-mfa", "post", "Users", "Reset a user's two-factor authentication (admins)", res=NO)
op("/groups", "get", "Users", "Groups", res=resp(arr(S("Group"))))
op("/groups", "post", "Users", "Create a group (admins)", req=body(obj({"name": txt})))
op("/groups/{id}", "delete", "Users", "Delete a group (admins)", res=NO)
op("/groups/{id}/members", "post", "Users", "Add a member", req=body(obj({"userId": uuid})), res=NO)
op("/groups/{id}/members/{user_id}", "delete", "Users", "Remove a member", res=NO)
# spaces
op("/spaces", "get", "Spaces", "Spaces visible to the caller (archived=true: the archived ones they can still read)", query=[q("archived", "true for archived spaces")], res=resp(arr(S("Space"))), public=True)
op("/spaces", "post", "Spaces", "Create a space", req=body(obj({"key": txt, "name": txt, "description": txt, "icon": txt, "defaultRole": txt}, ["key", "name"])), res=resp(S("Space"), "201", "Created"))
op("/spaces/{key}", "get", "Spaces", "A space", res=resp(S("Space")), public=True)
op("/spaces/{key}", "patch", "Spaces", "Update key (old key keeps working), name, description, icon, category, default role, anonymous access, default template, sidebar shortcuts ([{title, url}], up to 20; url = https://… or a /path in this wiki), look ({accentColor?: #rrggbb, hideBlog?: bool}, replaces it)", req=body(anyobj))
op("/spaces/{key}", "delete", "Spaces", "Archive a space", res=NO)
op("/spaces/{key}/tree", "get", "Spaces", "Page tree (visible pages)", public=True)
op("/spaces/{key}/permissions", "get", "Spaces", "Space role grants and the permissions each leaves out (space admins)", res=resp(obj({"defaultRole": txt, "defaultDenied": arr(S("Perm")), "anonymousAccess": boolean, "grants": arr(S("SpaceGrant")), "permissions": arr(obj({"key": S("Perm"), "minRole": txt, "confluence": txt}))})))
op("/spaces/{key}/permissions", "put", "Spaces", "Replace space role grants; `denied` leaves permissions of a role out (ignored for admins)", req=body(obj({"defaultRole": txt, "defaultDenied": arr(S("Perm")), "anonymousAccess": boolean, "grants": arr(S("SpaceGrant"))}, ["grants"])), res=NO)
op("/spaces/{key}/trash/empty", "post", "Spaces", "Empty the space's trash: delete every trashed page you can see for good (space admins)", res=resp(obj({"purged": num, "kept": num})))
op("/spaces/{key}/trash", "get", "Spaces", "Trashed pages")
op("/spaces/{key}/link-report", "get", "Spaces", "Broken links and orphaned pages (pages no other page links to) in the space, among the pages the caller may see", res=resp(obj({"brokenLinks": arr(obj({"pageId": uuid, "pageTitle": txt, "blockId": {"type": ["string", "null"]}, "label": txt, "via": {"enum": ["link", "include", "property"]}, "problem": {"enum": ["trashed", "deleted", "missing", "notImported"]}, "missingSpace": {"type": ["string", "null"]}, "missingTitle": {"type": ["string", "null"]}, "missingSource": {"type": ["string", "null"]}})), "orphans": arr(obj({"id": uuid, "title": txt, "icon": {"type": ["string", "null"]}, "parentId": {"type": ["string", "null"], "format": "uuid"}, "parentTitle": {"type": ["string", "null"]}, "updatedAt": dt})), "truncated": boolean, "pending": {"type": "integer", "description": "pages whose links aren't read yet"}})), public=True)
op("/spaces/{key}/blog", "get", "Spaces", "Blog posts", public=True)
op("/spaces/{key}/blog.atom", "get", "Spaces", "The space's blog as an Atom feed (latest 20 posts you can see; public spaces without signing in)", public=True)
op("/spaces/{key}/export", "post", "Import & export", "Export a space (HTML site, Markdown, backup) as a job", req=body(obj({"format": {"enum": ["html", "markdown", "backup"]}})), res=resp(obj({"jobId": uuid}), "202", "Queued"))
# pages
op("/pages", "post", "Pages", "Create a page", req=body(S("NewPage")), res=resp(obj({"id": uuid}), "201", "Created"))
op("/pages/{id}", "get", "Pages", "A page (content, labels, access)", res=resp(S("Page")), public=True)
op("/pages/{id}", "patch", "Pages", "Rename; set icon (symbol), cover (gradient:<preset> | attachment | https URL), status, full width, and the template new pages below start from (childTemplate; \"\" = the space's default)", req=body(obj({"title": txt, "icon": txt, "cover": txt, "pageStatus": txt, "fullWidth": boolean, "childTemplate": txt})), res=NO)
op("/pages/{id}", "delete", "Pages", "Move a page and its sub-pages to the trash", res=NO)
op("/pages/{id}/content", "put", "Pages", "Replace the content and broadcast it to live editors. Whiteboards accept a single drawing node.", req=body(obj({"content": S("PmNode"), "markdown": txt, "message": txt, "minor": {"type": "boolean", "description": "a minor change: watchers aren't notified"}})))
op("/pages/{id}/move", "post", "Pages", "Move (parent, position, other space)", req=body(obj({"parentId": uuid, "spaceKey": txt, "position": {"type": "number"}})), res=NO)
op("/pages/{id}/copy", "post", "Pages", "Copy a page (optionally with sub-pages)", req=body(obj({"includeChildren": boolean, "parentId": uuid})))
op("/pages/{id}/publish", "post", "Pages", "Publish your unpublished draft: everyone who can see its place in the space sees it", res=NO)
op("/pages/{id}/publish-schedule", "put", "Pages", "Publish your draft automatically at a time (up to a year ahead); it publishes only if you can still edit it then", req=body(obj({"at": dt}, ["at"])), res=resp(obj({"publishAt": dt})))
op("/pages/{id}/publish-schedule", "delete", "Pages", "Cancel the scheduled publishing of your draft", res=NO)
op("/pages/{id}/timer", "get", "Pages", "Read the shared countdown on a whiteboard", res=resp(S("WhiteboardTimer")), public=True)
op("/pages/{id}/timer", "post", "Pages", "Control the shared countdown on a whiteboard (editors)",
   req=body({"oneOf": [
       obj({"revision": num, "action": {"const": "start"}, "seconds": {"type": "integer", "minimum": 1, "maximum": 7200}}, ["revision", "action", "seconds"]),
       obj({"revision": num, "action": {"enum": ["pause", "resume", "extend", "reset"]}}, ["revision", "action"]),
   ]}), res={**resp(S("WhiteboardTimer")), **resp(S("Error"), "409", "The timer changed or does not accept this action")},
   desc="Use the latest revision. Extend adds one minute, up to two hours remaining. Reset clears the timer.")
note_position = {"type": "number", "minimum": -1000000, "maximum": 1000000}
private_note_round = {"oneOf": [{"type": "null"}, obj({
    "id": uuid, "anonymous": boolean, "status": {"enum": ["open", "revealing", "revealed"]},
    "canModerate": boolean, "notes": arr(obj({"id": uuid, "text": txt, "x": note_position, "y": note_position})), "revealedIds": arr(uuid),
})]}
op("/pages/{id}/private-notes", "get", "Pages", "Read the current whiteboard round and only your own unrevealed draft notes (editors)", res=resp(private_note_round))
op("/pages/{id}/private-notes", "post", "Pages", "Start a private note round, edit your drafts, or moderate the round (editors)",
   req=body({"oneOf": [
       obj({"action": {"const": "start"}, "anonymous": boolean}, ["action", "anonymous"]),
        obj({"action": {"const": "save"}, "roundId": uuid, "noteId": uuid, "text": {"type": "string", "minLength": 1, "maxLength": 280}, "x": note_position, "y": note_position,
             "appearance": obj({"shape": {"type": "object"}, "label": {"type": "object"}})}, ["action", "roundId", "noteId", "text", "x", "y"]),
       obj({"action": {"const": "delete"}, "roundId": uuid, "noteId": uuid}, ["action", "roundId", "noteId"]),
       obj({"action": {"enum": ["reveal", "cancel"]}, "roundId": uuid}, ["action", "roundId"]),
   ]}), res={**resp(private_note_round), **resp(S("Error"), "409", "The round is closed or one is already active")},
   desc="x and y are the note's top-left coordinates in the drawing scene, revealed as placed. Reveal and cancel are limited to the round starter or a space administrator with edit access. A successful reveal retry does not insert notes again.")
op("/me/drafts", "get", "Account", "My unpublished drafts", res=resp(arr(obj({"id": uuid, "title": txt, "spaceKey": txt, "spaceName": txt, "updatedAt": dt}))))
op("/pages/{id}/backlinks", "get", "Pages", "Pages that link to this page (links, included pages, page-link properties), among the pages the caller may see", res=resp(obj({"pages": arr(obj({"id": uuid, "title": txt, "icon": {"type": ["string", "null"]}, "kind": txt, "spaceKey": txt, "spaceName": txt, "via": {"enum": ["link", "include", "property"]}}))})), public=True)
op("/pages/{id}/viewers", "get", "Pages", "Who viewed the page and when (editors; only when an admin turned on the viewer list)", res=resp(arr(obj({"userId": uuid, "name": txt, "lastViewed": {"type": "string", "format": "date"}, "views": num}))))
op("/pages/{id}/purge", "post", "Pages", "Delete a trashed page for good, with its trashed sub-pages, history, comments and attachments (space admins)", res=resp(obj({"purged": num})))
op("/pages/{id}/restore", "post", "Pages", "Restore from the trash", res=NO)
op("/pages/{id}/children", "get", "Pages", "Child pages", query=[q("depth", "levels", num)], public=True)
op("/pages/{id}/versions", "get", "Pages", "Version history (minor: watchers weren't notified)")
op("/pages/{id}/versions", "post", "Pages", "Save a named version", req=body(obj({"message": txt, "minor": {"type": "boolean", "description": "don't notify watchers"}})))
op("/pages/{id}/minor-edit", "get", "Pages", "Whether my changes in the open editing session are minor", res=resp(obj({"minor": boolean})))
op("/pages/{id}/minor-edit", "put", "Pages", "Mark my changes in the open editing session as minor: when everybody who edited says so, its version doesn't notify watchers", req=body(obj({"minor": boolean}, ["minor"])), res=resp(obj({"minor": boolean})))
op("/pages/{id}/versions/{version}", "get", "Pages", "A past version")
op("/pages/{id}/versions/{version}/restore", "post", "Pages", "Restore a version (creates a new one)")
op("/pages/{id}/restrictions", "get", "Permissions", "Page view/edit restrictions (own and inherited)")
op("/pages/{id}/restrictions", "put", "Permissions", "Replace page restrictions", req=body(obj({"restrictions": arr(S("Restriction"))})), res=NO)
op("/pages/{id}/access/{who}", "get", "Permissions", "Explain why a user (or `anonymous`) can or can't view/edit the page")
op("/pages/{id}/labels", "get", "Pages", "Labels", res=resp(arr(txt)))
op("/pages/{id}/labels", "put", "Pages", "Replace labels", req=body(obj({"labels": arr(txt)})))
op("/pages/{id}/properties", "get", "Pages", "Page properties (typed key/value fields)", res=resp(obj({"properties": arr(S("PageProperty"))})), public=True)
op("/pages/{id}/properties", "put", "Pages", "Replace the page properties. Values: text, select and url strings, lists of labels for multiselect, numbers, YYYY-MM-DD dates, user ids, page ids, lists of attachment ids for file; null = empty", req=body(obj({"properties": arr(obj({"key": txt, "type": S("PropertyType"), "value": {}}))})), res=resp(obj({"properties": arr(S("PageProperty"))})))
op("/spaces/{key}/properties", "get", "Spaces", "Property names used in a space (most used first) with their common values, for suggestions", res=resp(arr(obj({"key": txt, "type": S("PropertyType"), "pages": num, "values": arr(txt), "colors": {"type": "object", "additionalProperties": txt, "description": "the colours chosen for these values"}}))), public=True)
_color = {"enum": ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]}
op("/spaces/{key}/properties/options", "get", "Spaces", "The values of a select or multi-select property on the pages of the space that the caller sees, with their colours", query=[q("property", "name of the property"), q("also", "comma-separated values to list too when no page has them, if a colour was chosen for them")], res=resp(arr(obj({"value": txt, "color": {"enum": [*_color["enum"], None], "description": "the colour chosen for it"}, "pages": num, "editable": {"type": "integer", "description": "how many of these pages the caller may edit"}}))), public=True)
op("/spaces/{key}/properties/options", "put", "Spaces", "Choose the colour of a value of a select or multi-select property in the space (space editors); null = none chosen", req=body(obj({"property": txt, "value": txt, "color": {"enum": [*_color["enum"], None]}}, ["property", "value"])), res=resp(obj({"color": {"type": ["string", "null"]}})))
op("/spaces/{key}/properties/options", "post", "Spaces", "Rename a value of a select or multi-select property on the pages of the space, or take it off them (space editors). Only pages the caller may edit are changed. A new name that is already in use merges both", req=body(obj({"property": txt, "value": txt, "to": {"type": ["string", "null"], "description": "the new name; null = remove the value"}, "color": {"description": "the colour of the new name, unless it is another value in use; without it, that of the old one", **_color}}, ["property", "value"])), res=resp(obj({"changed": {"type": "integer", "description": "pages changed"}, "kept": {"type": "integer", "description": "pages with the value that the caller sees but may not edit"}})))
op("/pages/{id}/favorite", "put", "Pages", "Star", res=NO)
op("/pages/{id}/favorite", "delete", "Pages", "Unstar", res=NO)
op("/pages/{id}/like", "put", "Pages", "Like a page", res=resp(obj({"count": num, "liked": boolean, "names": arr(txt)})))
op("/pages/{id}/like", "delete", "Pages", "Remove your like", res=resp(obj({"count": num, "liked": boolean, "names": arr(txt)})))
VERIFICATION = obj({"status": {"enum": ["none", "verified", "expired"]}, "verifiedBy": obj({"id": uuid, "name": txt}), "verifiedAt": txt, "expiresAt": txt, "note": txt, "editedSince": boolean})
op("/pages/{id}/verification", "get", "Pages", "Verification state of a page", res=resp(VERIFICATION), public=True)
op("/pages/{id}/verification", "put", "Pages", "Verify a page (editors), optionally until a number of days from now", req=body(obj({"days": num, "note": txt})), res=resp(VERIFICATION))
op("/pages/{id}/verification", "delete", "Pages", "Remove the verification (editors)", res=resp(None, "204", "Removed"))
op("/pages/{id}/owner", "put", "Pages", "Hand the page over to someone who can edit it (page admins or the owner)", req=body(obj({"userId": uuid}, ["userId"])), res=resp(obj({"ownerId": uuid, "ownerName": txt})))
op("/pages/{id}/archive", "post", "Pages", "Archive a page and everything under it (read-only, hidden from tree and search)", res=resp(None, "204", "Archived"))
op("/pages/{id}/unarchive", "post", "Pages", "Restore an archived page", res=resp(None, "204", "Restored"))
op("/spaces/{key}/archived", "get", "Spaces", "Archived pages of a space", res=resp(arr(obj({"id": uuid, "title": txt, "archivedAt": txt, "archivedBy": txt, "descendants": num, "canRestore": boolean}))))
op("/spaces/{key}/star", "put", "Spaces", "Star a space (shown first in the directory and in the sidebar)", res=NO)
op("/spaces/{key}/star", "delete", "Spaces", "Unstar a space", res=NO)
op("/spaces/{key}/default-template", "get", "Spaces", "The template a new page starts from (below parentId: the nearest page above with a template for its children, else the space's default)", res=resp(obj({"templateId": {"type": ["string", "null"]}, "from": {"description": "\"space\", {pageId, title} or null"}})), query=[q("parentId", "a page in the space")])
op("/spaces/{key}/copy", "post", "Spaces", "Copy the space (space admins): settings, templates, people (includePermissions), and every published, not archived page the caller sees with labels, properties, restrictions and attachments (includeAttachments); links between the pages point at the copies. Up to 10,000 pages", req=body(obj({"key": txt, "name": txt, "includeAttachments": boolean, "includePermissions": boolean})), res=resp(obj({"id": uuid, "key": txt, "pages": num, "truncated": boolean}), "201", "Created"))
op("/spaces/{key}/owner", "put", "Spaces", "Hand the space over (space admins): the new owner becomes a space admin and is notified", req=body(obj({"userId": uuid})), res=resp(S("Space")))
op("/spaces/{key}/watch", "put", "Spaces", "Watch the space (new and updated pages)", res=NO)
op("/spaces/{key}/watch", "delete", "Spaces", "Stop watching the space", res=NO)
op("/pages/{id}/access-request", "post", "Pages", "Ask the page's admins for access (always 204; reveals nothing about the page)", req=body(obj({"message": txt})), res=resp(None, "204", "Sent"))
op("/pages/{id}/access-grant", "post", "Pages", "Grant a request for access (people who may change the page's restrictions): the person becomes a space viewer if needed (space admins only) and gets view entries on the page and the restricted pages above it; they're notified", req=body(obj({"userId": uuid})), res=resp(obj({"granted": boolean, "hadAccess": boolean, "spaceAccess": boolean, "pagesAbove": num})))
op("/pages/{id}/access-dismiss", "post", "Pages", "Close a request for access without granting it", req=body(obj({"userId": uuid})), res=NO)
op("/pages/{id}/verification/request", "post", "Pages", "Ask someone who may edit the page to review and verify it", req=body(obj({"userId": uuid, "note": txt})), res=resp(None, "204", "Requested"))
op("/comments/{id}/like", "put", "Comments", "Like a comment", res=NO)
op("/comments/{id}/like", "delete", "Comments", "Remove your like", res=NO)
op("/pages/{id}/watch", "put", "Pages", "Watch (notifications); with includeChildren also the pages below it, including new ones (body optional)", req=body(obj({"includeChildren": boolean})), res=NO)
op("/pages/{id}/watch", "delete", "Pages", "Stop watching", res=NO)
op("/pages/{id}/export", "get", "Import & export", "Export one page (Markdown, HTML, Word, PDF or JSON)", query=[q("format", "md | html | docx | pdf | json"), q("tree", "docx, pdf: true = include every descendant page you can see"), q("toc", "pdf: true = a table of contents"), q("cover", "pdf: true = a cover page")], public=True)
op("/pages/{id}/collab", "get", "Pages", "Live collaboration WebSocket (y-websocket protocol)", public=True)
op("/pages/{id}/tasks/{idx}/toggle", "post", "Tasks", "Check / uncheck a task item")
op("/pages/{id}/share-links", "get", "Sharing", "Public links of a page", res=resp(obj({"enabled": boolean, "links": arr(S("ShareLink"))})))
op("/pages/{id}/share-links", "post", "Sharing", "Create a public link", req=body(obj({"includeChildren": boolean, "expiresInDays": num, "password": {"type": "string", "description": "visitors must enter it (6 to 200 characters)"}})), res=resp(obj({"id": uuid, "token": txt, "url": txt}), "201", "Created"))
op("/share-links/{id}", "delete", "Sharing", "Turn off a public link", res=NO)
op("/public/{token}", "get", "Sharing", "A publicly shared page (rendered HTML + shared tree)", public=True)
op("/public/{token}/unlock", "post", "Sharing", "Enter the password of a protected public link: this browser may open it for 12 hours (a cookie); 10 wrong passwords per 15 minutes", req=body(obj({"password": txt}, ["password"])), res=NO, public=True)
op("/public/{token}/pages/{id}", "get", "Sharing", "A sub-page of a public share", public=True)
op("/public/{token}/attachments/{id}", "get", "Sharing", "A file of a publicly shared page", public=True)
# comments, attachments
op("/pages/{id}/comments", "get", "Comments", "Comments (incl. inline)", res=resp(arr(S("Comment"))), public=True)
op("/pages/{id}/comments", "post", "Comments", "Add a comment or reply", req=body(obj({"text": {"type": "string", "description": "Markdown"}, "parentId": uuid, "inline": anyobj})), res=resp(S("Comment"), "201", "Created"))
op("/comments/{id}", "patch", "Comments", "Edit, resolve or reopen", req=body(obj({"text": txt, "resolved": boolean})))
op("/comments/{id}", "delete", "Comments", "Delete (with replies)", res=NO)
op("/pages/{id}/attachments", "get", "Attachments", "Attachments of a page", res=resp(arr(S("Attachment"))), public=True)
op("/pages/{id}/attachments", "post", "Attachments", "Upload files (new versions when the name exists)", req=multipart({}), res=resp(arr(S("Attachment")), "201", "Created"))
op("/pages/{id}/comment-images", "post", "Comments", "Upload an image for a comment (anyone who may comment): PNG, JPEG, GIF or WebP by content, stored as a page attachment under a name of its own; put ![alt](url) in the comment", req=multipart({}), res=resp(obj({"id": uuid, "filename": txt, "url": txt}), "201", "Created"))
op("/attachments/{id}", "patch", "Attachments", "Rename a file. Links to it keep working; 409 when the page has a file with that name", req=body(obj({"filename": txt}, ["filename"])), res=resp(obj({"id": uuid, "filename": txt})))
op("/attachments/{id}", "delete", "Attachments", "Delete an attachment", res=NO)
op("/attachments/{id}/content", "get", "Attachments", "Download (images/PDF inline, everything else as download)", public=True, query=[q("w", "a JPEG, PNG or WebP scaled down to this width: 640, 960, 1280 or 1920 (JPEG stays JPEG, the others become lossless WebP); the original when it isn't wider", num)])
op("/attachments/{id}/versions", "get", "Attachments", "Every uploaded version of a file, newest first", res=resp(arr(obj({"version": num, "size": num, "mediaType": txt, "createdByName": {"type": ["string", "null"]}, "createdAt": dt}))))
op("/attachments/{id}/versions/{version}/content", "get", "Attachments", "Download an earlier version", res={"200": {"description": "file", "content": {"application/octet-stream": {}}}})
op("/attachments/{id}/versions/{version}/restore", "post", "Attachments", "Make an earlier version current again (as a new version)", res=resp(obj({"version": num})))
# discovery
op("/cql", "get", "Discovery", "Pages matching a CQL query (Confluence's query language) that the caller may see, in the query's order (`order by`, default last modified first). Fields: space, space.title, title, text, label, type, creator, contributor, mention, favourite, watcher, created, lastModified, id, parent, ancestor, status, property[Name]; 400 with a message for queries it can't read", res=resp(arr(obj({"id": uuid, "title": txt, "kind": txt, "spaceKey": txt, "spaceName": txt, "createdAt": dt, "updatedAt": dt, "updatedByName": {"type": ["string", "null"]}, "labels": arr(txt), "excerpt": txt}))), query=[q("cql", "the query, e.g. space = ENG and label = runbook order by title"), q("space", "space key for currentSpace()"), q("limit", "max results (default 50, at most 500)")], public=True)
_passage = obj({"pageId": uuid, "title": txt, "spaceKey": txt, "spaceName": txt, "path": arr(txt), "headings": arr(txt), "blockId": {"type": ["string", "null"]}, "url": txt, "text": txt, "labels": arr(txt), "updatedAt": dt, "version": num, "attachment": {"type": ["object", "null"], "properties": {"id": uuid, "filename": txt, "url": txt}}, "score": num, "matchedBy": arr(txt)})
_retrieval = obj({"mode": txt, "passages": arr(_passage), "note": txt})
_retrieve_desc = "Passages for AI applications (RAG): the sections of pages (and of attached files' text) that best match a question, from pages the caller may open. Keyword retrieval (full-text search, then BM25 over each candidate page's passages) fused with semantic retrieval (nearest passage vectors, when an embeddings API is configured) by reciprocal rank fusion. Each passage carries its page, heading path, Markdown text and a URL to the exact block. `mode`: auto (hybrid when semantic retrieval is available), hybrid, keyword or semantic; `note` says why semantic retrieval didn't run when it was asked for"
op("/retrieve", "get", "Discovery", "Passages that best match a question (RAG)", desc=_retrieve_desc, res=resp(_retrieval), query=[q("q", "the question or topic (up to 2000 characters)"), q("space", "space keys, comma-separated"), q("label", "labels, comma-separated (pages with any of them)"), q("limit", "max passages (default 8, at most 50)"), q("perPage", "max passages from one page (default 3)"), q("mode", "auto | hybrid | keyword | semantic"), q("maxChars", "stop adding passages once their text reaches this many characters")], public=True)
op("/retrieve", "post", "Discovery", "Passages that best match a question (RAG), parameters in the body; open to read-only tokens", desc=_retrieve_desc, req=body(obj({"query": txt, "spaces": arr(txt), "labels": arr(txt), "limit": num, "perPage": num, "mode": txt, "maxChars": num}, ["query"])), res=resp(_retrieval), public=True)
op("/search", "get", "Discovery", "Full-text search over visible pages", res=resp(arr(S("SearchHit"))), query=[q("q", "query"), q("space", "space key"), q("kind", "page | blog"), q("label", "label"), q("contributor", "user id (created or edited)"), q("days", "modified within N days"), q("limit", "max results")], public=True)
op("/recent", "get", "Discovery", "Recently viewed and recently updated pages")
op("/favorites", "get", "Discovery", "Starred pages", res=resp(arr(S("PageListItem"))))
op("/popular", "get", "Search", "Most viewed pages you can see (last N days, signed-in viewers)", query=[q("days", "1-365, default 30")])
op("/me/searches", "get", "Search", "Your saved searches", res=resp(arr(obj({"id": uuid, "name": txt, "params": txt}))))
op("/me/searches", "post", "Search", "Save a search (the search page's query string)", req=body(obj({"name": txt, "params": txt}, ["name", "params"])), res=resp(obj({"id": uuid, "name": txt, "params": txt}), "201", "Saved"))
op("/me/searches/{id}", "delete", "Search", "Delete a saved search", res=NO)
op("/space-templates", "get", "Spaces", "Space templates (pass `template` when creating a space)", res=resp(arr(obj({"id": txt, "name": txt, "icon": txt, "description": txt, "pages": arr(txt)}))))
op("/markdown", "post", "Pages", "Convert Markdown to document content (paste)", req=body(obj({"markdown": txt}, ["markdown"])), res=resp(obj({"content": anyobj})))
op("/unfurl", "get", "Pages", "Link preview of an external page (title, description, site name), fetched with SSRF protections and cached", query=[q("url", "http(s) URL")], res=resp(obj({"url": txt, "title": txt, "description": txt, "siteName": txt})))
op("/unfurl/gist", "get", "Pages", "A GitHub gist's files (gists can't be framed), fetched from the GitHub API with the preview protections and cached", query=[q("url", "https://gist.github.com/<user>/<id>")], res=resp(obj({"url": txt, "description": {"type": ["string", "null"]}, "owner": {"type": ["string", "null"]}, "files": arr(obj({"filename": txt, "language": {"type": ["string", "null"]}, "content": txt, "truncated": boolean}))})))
op("/unfurl/issue", "get", "Pages", "An issue's key, title and state (GitHub issue or pull request, GitLab issue or merge request, Jira issue) for issue chips; members only, cached ten minutes. Jira needs WIKICRAFT_JIRA_URL; tokens (admin-configured) decide what members see", query=[{"name": "ref", "in": "query", "required": True, "description": "issue address or Jira key (OPS-42)", "schema": txt}], res=resp(obj({"tracker": {"enum": ["github", "gitlab", "jira"]}, "key": txt, "url": {"type": ["string", "null"]}, "title": {"type": ["string", "null"]}, "kind": {"type": ["string", "null"]}, "status": {"type": ["string", "null"]}, "color": {"type": ["string", "null"], "enum": ["green", "blue", "purple", "red", "grey", None]}, "error": txt})))
op("/unfurl/jira-search", "get", "Pages", "Issues a JQL query finds in the connected Jira (Confluence's Jira issues macro), as the configured account sees them; members only, cached five minutes", query=[{"name": "jql", "in": "query", "required": True, "schema": txt}, q("columns", "Confluence's column list (key,summary,type,created,updated,due,assignee,reporter,priority,status,resolution or field ids)"), q("max", "issues at most (1-100, default 20)", num)], res=resp(obj({"columns": arr(txt), "issues": arr(obj({"key": txt, "url": txt, "cells": anyobj, "statusColor": txt})), "searchUrl": {"type": ["string", "null"]}, "more": boolean, "total": {"type": ["integer", "null"]}, "error": txt})))
op("/labels", "get", "Discovery", "Label names for autocomplete: the most used ones starting with q, over pages the caller can see", res=resp(arr(obj({"name": txt, "count": num}))), query=[q("q", "prefix")])
op("/labels/{name}", "get", "Discovery", "Pages with a label", res=resp(arr(S("PageListItem"))), public=True)
op("/labels/{name}/attachments", "get", "Search", "Files with the label, on pages you can see", public=True)
op("/attachments/{id}/labels", "put", "Attachments", "Replace a file's labels (people who may edit its page; at most 20)", req=body(obj({"labels": arr(txt)}, ["labels"])), res=resp(arr(txt)))
op("/resolve", "get", "Discovery", "Find a page by space + title or slug (readable address /wiki/KEY/slug: exact title first, then slug, then addresses the page had before a rename or move) or by imported Confluence id", query=[q("space", "space key (also a former one)"), q("title", "page title"), q("slug", "slug of a readable address (the slug of GET /pages/{id})"), q("source", "confluence:<id>")], public=True)
op("/notifications", "get", "Notifications", "Notifications", res=resp(arr(S("Notification"))))
op("/notifications/read", "post", "Notifications", "Mark notifications as read", req=body(obj({"ids": arr(uuid)})), res=NO)
op("/tasks", "get", "Tasks", "Tasks assigned to me", res=resp(arr(S("Task"))), query=[q("status", "open | done | all")])
op("/reports/pages", "get", "Reports", "Pages by label / recently updated (contentbylabel, recently-updated)", query=[q("labels", "comma-separated"), q("spaces", "comma-separated keys"), q("operator", "all = every label"), q("sort", "title | updated | created"), q("max", "limit", num)], public=True)
op("/reports/properties", "get", "Reports", "Page properties report (detailssummary): page properties and properties tables of the matching pages", query=[q("labels", "comma-separated"), q("spaces", "comma-separated keys"), q("where", "conditions such as Status = Done; Effort >= 3 (=, !=, ~ contains, <, <=, >, >=); = and != take several values, Status = Done | Waiting, and an empty one for pages without a value"), q("parent", "only the pages directly below this one (page id)", {"type": "string", "format": "uuid"}), q("max", "rows (default 100, at most 2000)", num)], res=resp(desc="columns, total: how many pages match, complete: false when there are more pages than the 2000 that a report looks at, and rows with the page, its properties as text, its typed values, and canEdit: whether the caller may edit the page"), public=True)
op("/reports/properties/rename", "post", "Reports", "Give a property another name on pages of a report. Only pages the caller may edit are changed; refused when one of these has a property of the new name", req=body(obj({"pages": {"type": "array", "items": uuid, "maxItems": 2000}, "property": txt, "to": {"type": "string", "description": "the new name"}}, ["pages", "property", "to"])), res=resp(obj({"property": {"type": "string", "description": "the new name as it was saved"}, "changed": {"type": "integer", "description": "pages changed"}, "kept": {"type": "integer", "description": "pages with the property that the caller sees but may not edit"}})))
op("/ai/status", "get", "Search", "Whether Ask the wiki is enabled", res=resp(obj({"enabled": boolean, "model": txt})), public=True)
op("/ai/ask", "post", "Search", "Ask the wiki: an answer from the pages you can see, with sources", req=body(obj({"question": txt, "spaceKey": txt}, ["question"])), res=resp(obj({"answer": txt, "answerHtml": txt, "sources": arr(obj({"n": num, "pageId": uuid, "title": txt, "spaceKey": txt, "spaceName": txt, "headings": arr(txt), "blockId": {"type": ["string", "null"]}, "attachment": {"type": ["string", "null"]}})), "model": txt})))
op("/reports/verification", "get", "Reports", "Verified pages by state", query=[q("status", "expired | verified | edited"), q("space", "space key")], public=True)
op("/reports/tasks", "get", "Reports", "Task report (tasks-report-macro)", query=[q("spaces", "keys"), q("labels", "labels"), q("status", "open | done | all"), q("assignees", "user ids, me, or imported Confluence user keys"), q("dueFrom", "YYYY-MM-DD"), q("dueTo", "YYYY-MM-DD"), q("max", "rows", num)], public=True)
op("/reports/decisions", "get", "Reports", "Decision log (decisionreport): decision items of the matching pages", query=[q("spaces", "keys"), q("labels", "labels"), q("status", "decided = only decided items"), q("max", "rows")], public=True)
op("/templates", "get", "Templates", "Built-in and custom templates, each with the {{variables}} it asks for", query=[q("space", "space key")], res=resp(arr(obj({"id": txt, "name": txt, "description": {"type": ["string", "null"]}, "icon": {"type": ["string", "null"]}, "builtin": boolean, "spaceKey": {"type": ["string", "null"]}, "variables": arr(txt)}))))
op("/templates", "post", "Templates", "Save a template", req=body(obj({"name": txt, "description": txt, "spaceKey": txt, "content": S("PmNode"), "pageId": uuid})))
op("/templates/{id}", "delete", "Templates", "Delete a template (its creator, workspace admins, or the space's admins for a space template); spaces and pages that started new pages from it fall back to a blank page", res=NO)
op("/templates/{id}", "patch", "Templates", "Rename or describe a template, or take a page's current content again (same people as delete)", req=body(obj({"name": txt, "description": txt, "pageId": uuid})), res=NO)
op("/templates/{id}/preview", "get", "Templates", "What a page from the template looks like (title and rendered HTML) and the {{variables}} it asks for", res=resp(obj({"title": {"type": ["string", "null"]}, "html": txt, "variables": arr(txt)})))
# import / export / jobs
op("/imports/confluence", "post", "Import & export", "Import a Confluence space export (XML or Cloud CSV zip) as a job", req=multipart({"options": {"type": "string", "description": "JSON ImportOptions"}}), res=resp(obj({"jobId": uuid}), "202", "Queued"))
op("/imports/confluence/analyze", "post", "Import & export", "Dry run: what an import would create", req=multipart({}))
op("/imports/markdown", "post", "Import & export", "Import Word, Markdown, HTML, Notion or Obsidian (.docx, .md, .html or a .zip of them, incl. Confluence HTML exports)", req=multipart({"spaceKey": txt, "parentId": uuid, "splitHeadings": {"type": "string", "description": "Word: 1-3 = a page per heading of that level or above"}}), res=resp(obj({"pages": num, "attachments": num, "skippedFiles": arr(txt)}), "201", "Created"))
op("/imports/backup", "post", "Import & export", "Restore a space backup as a new space (job)", req=multipart({"spaceKey": txt, "spaceName": txt}), res=resp(obj({"jobId": uuid, "spaceKey": txt}), "202", "Queued"))
UPLOAD = obj({"id": uuid, "filename": txt, "size": num, "partSize": num, "parts": {"type": "integer", "description": "parts received: the next one to send has this number"}, "received": num, "complete": boolean})
op("/uploads", "post", "Import & export", "Start an upload in parts (admins; multi-GB imports)", req=body(obj({"filename": txt, "size": num}, ["filename", "size"])), res=resp(UPLOAD, "201", "Started"))
op("/uploads/{id}", "get", "Import & export", "How far an upload got", res=resp(UPLOAD))
op("/uploads/{id}", "delete", "Import & export", "Discard an upload", res=NO)
op("/uploads/{id}/parts/{n}", "put", "Import & export", "Part n (from 0), raw bytes: parts come in order and have partSize bytes except the last; a part sent again is acknowledged", req=body({"type": "string", "format": "binary"}, "application/octet-stream"), res=resp(UPLOAD))
op("/uploads/{id}/analyze-confluence", "post", "Import & export", "Dry run of an uploaded Confluence export (the upload stays for the import)")
op("/uploads/{id}/import-confluence", "post", "Import & export", "Import an uploaded Confluence export (uses the upload up)", req=body(obj({"options": {"type": "object", "description": "ImportOptions: spaceKey, skipHistory, skipDrafts, skipTrash, update, overwriteLocalChanges"}})), res=resp(obj({"jobId": uuid}), "202", "Queued"))
op("/jobs", "get", "Import & export", "Recent jobs (admins)", res=resp(arr(S("Job"))))
op("/jobs/{id}", "get", "Import & export", "A job", res=resp(S("Job")))
op("/jobs/{id}/cancel", "post", "Import & export", "Cancel a job: a queued one stops at once, a running one at its next progress update (cleaning up like on a failure)", res=resp(S("Job")))
op("/jobs/{id}/retry", "post", "Import & export", "Run a failed or cancelled job again (uploads are kept 7 days); a Confluence import continues as an update import", res=resp(S("Job"), "202"))
op("/jobs/{id}/download", "get", "Import & export", "Download an export archive (requester, 24 h)")
# admin
op("/admin/audit", "get", "Admin", "Audit log", query=[q("before", "id cursor", num), q("action", "action prefix")])
op("/admin/stats", "get", "Admin", "Workspace statistics")
op("/admin/live-pages", "get", "Admin", "Pages open in the live editor on this server, with the people connected to each (id, title, kind, spaceKey, spaceName, people: [{id, name}], anonymous: connections without sign-in)", res=resp(anyobj))
op("/admin/system", "get", "Admin", "System state: version, database (version, size, schema, connections), job queue, search index, retrieval passages and embeddings, AI model (provider, model, whether it runs in your own network), mail, file storage, sign-in providers, cluster", res=resp(anyobj))
op("/admin/reindex", "post", "Admin", "Rebuild the search index")
op("/admin/spaces", "get", "Admin", "All spaces incl. archived, with size and activity")
op("/admin/spaces/{key}", "delete", "Admin", "Permanently delete an archived space", req=body(obj({"confirm": {"type": "string", "description": "the space key"}})), res=NO)
op("/admin/spaces/{key}/unarchive", "post", "Admin", "Restore an archived space", res=NO)
SWITCHES = obj({"publicLinks": boolean, "exports": boolean, "ai": boolean, "personalSpaces": boolean, "trashRetentionDays": {"type": "integer", "minimum": 0, "maximum": 3650, "description": "days pages stay in the trash before they are deleted for good; 0 = forever"}, "viewerList": {"type": "boolean", "description": "editors can see who viewed a page (default off)"}, "requireTwoFactor": {"enum": ["off", "admins", "everyone"], "description": "who must set up two-factor authentication before using the wiki"}, "attachments": obj({"maxFileMb": {"type": "integer", "description": "largest file in MB (0 = the server's WIKICRAFT_MAX_UPLOAD_MB)"}, "blockedTypes": {"description": "file extensions that can't be uploaded (list or comma-separated)"}, "allowedTypes": {"description": "when not empty, only these extensions"}, "spaceQuotaMb": {"type": "integer", "description": "attachment storage per space, all versions (0 = no limit)"}, "workspaceQuotaMb": {"type": "integer", "description": "attachment storage of the wiki (0 = no limit)"}}), "serverMaxUploadMb": {"type": "integer", "readOnly": True}, "attachmentStorageBytes": {"type": "integer", "readOnly": True}, "maxFileMb": {"type": "integer", "readOnly": True, "description": "/features: the largest file the caller may upload"}})
op("/admin/settings", "get", "Admin", "Workspace switches (public links, exports, Ask the wiki, personal spaces), the trash retention period and the attachment rules", res=resp(SWITCHES))
op("/admin/settings", "put", "Admin", "Turn workspace switches on or off (only the ones named change)", req=body(SWITCHES), res=resp(SWITCHES))
op("/features", "get", "Admin", "The switches as they apply to the caller (admins can always export)", res=resp(SWITCHES))
op("/activity", "get", "Search", "Activity feed: pages created, edited and commented on, newest first (visible pages only)", query=[q("scope", "all | watching | following"), q("limit", "events (max 100)")], res=resp(arr(obj({"kind": {"enum": ["created", "edited", "commented"]}, "pageId": uuid, "pageTitle": txt, "spaceKey": txt, "spaceName": txt, "actorName": {"type": ["string", "null"]}, "at": dt, "detail": {"type": ["string", "null"]}, "count": num}))))
op("/admin/workspace", "put", "Admin", "Rename the workspace and set its look: accent colour (#rrggbb, \"\" = built-in), date format (auto, yyyy-mm-dd, dd.mm.yyyy, dd/mm/yyyy, mm/dd/yyyy, d mmm yyyy), default time zone (IANA, \"\" = the reader's browser) and default interface language (\"\" = the reader's browser)", req=body(obj({"name": txt, "accentColor": txt, "dateFormat": txt, "timeZone": txt, "defaultLanguage": txt})), res=resp(obj({"name": txt, "accentColor": {"type": ["string", "null"]}, "dateFormat": txt, "timeZone": {"type": ["string", "null"]}})))
op("/admin/workspace/logo", "post", "Admin", "Upload the workspace logo (PNG, JPEG or WebP, up to 1 MB)", req=body(obj({"file": {"type": "string", "format": "binary"}}), "multipart/form-data"), res=resp(obj({"logoVersion": txt})))
op("/admin/workspace/logo", "delete", "Admin", "Remove the workspace logo")
op("/workspace/logo", "get", "Admin", "The workspace logo image", public=True)
op("/workspace/favicon", "get", "Admin", "The workspace logo as a 64×64 PNG browser icon (redirects to /favicon.svg without a logo)", public=True)
op("/admin/mail", "get", "Admin", "E-mail configuration and outbox status")
op("/admin/mail/test", "post", "Admin", "Send a test e-mail", req=body(obj({"to": txt})))
op("/admin/webhooks", "get", "Webhooks", "Webhooks and available events", res=resp(obj({"hooks": arr(S("Webhook")), "events": arr(txt)})))
op("/admin/webhooks", "post", "Webhooks", "Add a webhook (returns the signing secret once)", req=body(obj({"name": txt, "url": txt, "events": arr(txt), "spaceKey": txt, "active": boolean, "format": {"enum": ["json", "slack", "teams", "googlechat"]}}, ["url"])), res=resp(obj({"id": uuid, "secret": txt}), "201", "Created"))
op("/admin/webhooks/{id}", "patch", "Webhooks", "Change a webhook", req=body(obj({"name": txt, "url": txt, "events": arr(txt), "spaceKey": txt, "active": boolean, "format": {"enum": ["json", "slack", "teams", "googlechat"]}})), res=NO)
op("/admin/webhooks/{id}", "delete", "Webhooks", "Delete a webhook", res=NO)
op("/admin/webhooks/{id}/test", "post", "Webhooks", "Queue a ping event", res={"202": {"description": "Queued"}})
op("/admin/webhooks/{id}/deliveries", "get", "Webhooks", "Latest deliveries")
op("/health", "get", "Operations", "Liveness", public=True)
op("/ready", "get", "Operations", "Readiness (503 while shutting down or without database)", public=True)
op("/metrics", "get", "Operations", "Prometheus metrics (bearer WIKICRAFT_METRICS_TOKEN when set)", public=True)
op("/openapi.yaml", "get", "Operations", "This document", public=True)

paths = {}
for path, method, tag, summary, req, res, public, desc, query in R:
    params = [{"name": p.strip("{}*"), "in": "path", "required": True, "schema": txt} for p in path.split("/") if p.startswith("{")]
    o = {"tags": [tag], "summary": summary, "operationId": (method + "_" + path.strip("/").replace("/", "_").replace("{", "").replace("}", "").replace("-", "_").replace(".", "_")) or method}
    if params or query:
        o["parameters"] = params + (query or [])
    if req:
        o["requestBody"] = req
    o["responses"] = {**(res or resp()), "4XX": {"description": "Error", "content": {"application/json": {"schema": S("Error")}}}}
    if public:
        o["security"] = [{}, {"session": []}, {"token": []}]
    paths.setdefault(path, {})[method] = o

doc = {
    "openapi": "3.1.0",
    "info": {
        "title": "WikiCraft API",
        "version": "0.1.0",
        "description": "All endpoints live under /api. Authenticate with a personal API token (`Authorization: Bearer wct_…`, create one under Settings) or the browser session cookie; cookie-authenticated requests that change data must send `x-wikicraft: 1`. Content is ProseMirror/Tiptap JSON (or Markdown where noted). Results are always filtered by the caller's permissions. Webhook payloads use the WebhookEvent schema.",
    },
    "servers": [{"url": "/api/v1", "description": "versioned (integrations)"}, {"url": "/api", "description": "unversioned alias used by the web app"}],
    "security": [{"token": []}, {"session": []}],
    "components": {
        "securitySchemes": {
            "token": {"type": "http", "scheme": "bearer", "description": "Personal API token (wct_…)"},
            "session": {"type": "apiKey", "in": "cookie", "name": "wc_session"},
        },
        "schemas": schemas,
    },
    "paths": paths,
}
out = pathlib.Path(__file__).resolve().parent.parent / "crates/server/openapi.yaml"
out.write_text("# Generated by scripts/gen-openapi.py — edit the script, not this file.\n" + yaml.safe_dump(doc, sort_keys=False, allow_unicode=True, width=120))
print(f"{len(R)} operations, {len(paths)} paths -> {out}")
