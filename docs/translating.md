# Translating WikiCraft

The interface texts live in `web/src/locales/<code>.json`, one file per language. The English text
is the key, so a catalog is a plain map:

```json
{
  "Save": "Speichern",
  "Delete {name}?": "{name} löschen?",
  "{count} pages": { "one": "{count} Seite", "other": "{count} Seiten" }
}
```

- **Placeholders** in braces (`{name}`, `{date}`) are filled in by the app; keep them, in whatever
  order the language needs.
- **Plurals**: messages with `{count}` take an object with the language's plural categories
  (`zero`, `one`, `two`, `few`, `many`, `other`, as `Intl.PluralRules` names them; English and
  German need `one` and `other`, Turkish too (the text is the same in both), French `one`, `many`
  and `other`, Polish `one`, `few`, `many` and `other`).
- A text without a translation shows in English, so a catalog can be completed step by step.
- Search keywords (lower-case word lists such as `new add template`) work best with the English
  words kept after the translated ones.

The languages offered are listed in `web/src/i18n.ts` (`LANGUAGES`, with `rtl: true` for Arabic and
Hebrew, which turn the layout around) and on the server in `routes/branding.rs` (`LANGUAGES`).

German addresses readers as *du* in `de.json`, including when German is detected from the
browser or already saved as `de`. The optional *Deutsch (Sie)* (`de-x-sie.json`) overrides
only the messages that address readers differently. Add both versions when translating a new
message that addresses the reader. The formal variant shares the German date and number formats.

## Workflow

```sh
cd web
node scripts/i18n.mjs extract     # src/locales/messages.json: every text the interface uses
node scripts/i18n.mjs check de de-x-sie fr    # catalog coverage and placeholders, including German overrides
```

Code wraps interface text in `t()` (`import { t } from '../i18n'`): `t('Saved')`,
`t('Moved {title} to the trash', { title })`. Whole sentences make better translations than
pieces glued together, so pass names and numbers as placeholders instead of splitting a sentence
around them.

The catalogs also hold texts from the server, which `extract` finds in `crates/server/src`:

- **E-mails** (invitations, password resets, notification summaries, the admin test mail) call
  `tr(lang, "…", &[("name", …)])` or, with `{count}`, `tr_n(…)` (`crates/server/src/i18n.rs`). The
  server builds the catalogs into its binary, so a changed translation needs a new build. An e-mail
  is written in the recipient's own language, else the workspace's default language, else English
  (sign-up confirmations: the language of the browser that asked). A new language catalog must also
  be added to `CATALOGS` in `i18n.rs` for e-mails.
- **Error messages** written as a literal (`ApiError::bad("title is required")`,
  `ApiError::NotFound("page")` → `page not found`) are translated by the browser when it shows
  them. A message with values in it uses placeholders instead of `format!`:
  `ApiError::bad_t("{name} is longer than {max} characters", &[("name", &name), ("max", &max)])`
  (also `conflict_t`, `denied_t`). The response's `message` stays English for API clients and
  carries `template` and `vars` beside it, which the browser looks up in its catalog.

- **Exports** (PDF, Word, HTML) are written in the language of the person exporting (else the
  workspace's default): footers, "Last updated" lines, the PDF contents and cover, the static
  site's index, and the titles, column headings and empty notes of report tables (tasks, page
  properties, labels, decisions, attachments). Dates there use the language's month names
  (`i18n::date`) unless the workspace set a fixed date format.

Not translated yet: technical server messages that pass on another library's error (`multipart:
…`, `invalid JSON: …`, CQL syntax errors, web address checks).
