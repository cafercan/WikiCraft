# WikiCraft user guide

A quick tour for everyone who reads and writes in WikiCraft. Press **`Ctrl /`** (`Cmd /` on a
Mac) in the app for the keyboard shortcuts.

## Finding your way

- **Home** shows the pages you visited recently, your starred pages, open tasks assigned to you
  and the activity: everything, what you watch, or what the people you follow did.
- **Spaces** hold the pages of a team or project, as a tree in the sidebar. Drag pages in the
  tree to reorder or nest them. Opening a page there also shows its child pages; to use only the
  arrows for that, change it in *Settings → Appearance*. The space directory filters by name, category, starred, team or
  personal spaces, and shows the archived spaces you can still read.
- **Search** (`Ctrl K` / `Cmd K` jumps straight to a page or runs an action: create a page or
  folder, open the trash, dark mode …; start with `>` for actions only) finds pages, blog posts
  and comments; filter by space, type, label, contributor and date, and save searches you repeat.
  It matches other forms of a word in the workspace's language (*Seiten* finds *Seite*), ignores
  accents (*cafe* finds *Café*), forgives typos in words the wiki doesn't contain, finds Chinese,
  Japanese and Korean text, and completes the last word as you type. `"quotes"` search a phrase,
  `OR` either word, `-word` leaves pages with it out. When the words are in an attached file, the
  result names the file and shows the text around them.
- **Query** (Search → *Query*) finds pages with Confluence's query language (CQL), e.g.
  `space = ENG and label in (runbook, on-call) and lastModified > now("-30d") order by title`.
  Fields: `space`, `space.title`, `title`, `text`, `label`, `type` (page, blogpost, folder),
  `creator`, `contributor`, `mention`, `favourite`, `watcher`, `created`, `lastModified`, `id`,
  `parent`, `ancestor`, `status` and `property[Name]`; operators `=` `!=` `~` (contains, `*` and
  `?` wildcards) `!~` `<` `<=` `>` `>=` `in (…)` `not in (…)` with `and`, `or`, `not` and
  parentheses; functions `currentUser()`, `currentSpace()`, `now("-7d")`, `startOfDay()`,
  `startOfWeek("-1")`, `startOfMonth()`, `startOfYear()` and `endOf…()` (dates in UTC). Content
  by label blocks imported from Confluence run their CQL the same way.
- **Hide the sidebar** with the button at the left end of the top bar (or `Ctrl \`) to give the page
  its room; the same button brings it back. This browser remembers it.
- **Star** pages and spaces you use often: they come first in the sidebar and the space
  directory.
- **Folders** group pages without content of their own; create one with the folder icon in the
  page tree.
- **My tasks** lists every task assigned to you, across spaces.
- **Page addresses**: the address bar shows a readable address, `/wiki/<SPACE KEY>/<page-title>`
  (e.g. `/wiki/ENG/release-process`); you can also type one. After a rename or a move the old
  address still leads to the page, unless another page has taken that title since. Share →
  *Copy permanent link* gives the `/pages/<id>` address, which never changes. Typing the address
  of a page that doesn't exist offers to create it.

## Writing

New pages start as **private drafts**: only you see them (and pages you add below them) until
you press **Publish**; nobody is notified before that. Your drafts are listed on Home. Untick
*Start as a private draft* in the Create dialog to publish right away. **Schedule…** in the draft
banner publishes it by itself at a time you pick (up to a year ahead), as long as you can still
edit the page then.

Click into a page you may edit and start typing: there's no edit mode and no "save" button.
Everyone on the page edits together and sees each other's cursors; click a person's avatar to
jump to where they are.

- Type **`/`** for anything you can insert: headings, lists, task lists, tables, callouts (info,
  note, success, warning, error), expand blocks, code, Mermaid diagrams, drawings, images,
  files, embeds and link previews, table of contents, child pages, columns, status, dates, math,
  decisions and a decision log, task reports.
- **Issue** chips (`/issue`, or paste an issue address) show a GitHub or GitLab issue or pull
  request, or a Jira issue (`OPS-42`), with its title and current status. **Jira issues**
  (`/jira`) shows the issues a JQL query finds as a table that stays up to date.
- **Include page** shows another page's content inside this one, always the current version, or
  only its **excerpt**: wrap the text other pages should reuse with `/excerpt` (give excerpts
  names when a page has several; *Only where it's included* hides one on its own page). Readers
  see what they may open: a page they can't open shows "Page not available". Exports (Markdown,
  HTML, Word, PDF) contain the included content too.
- Markdown shortcuts work as you type: `#`, `##`, `-`, `1.`, `[]`, `>`, ```` ``` ````, `---`.
- **`@`** mentions a person (they are notified) or, from two letters on, links a page.
- **`[[`** links a page (or creates it), `[[#` a heading on this page; attachments too.
- **`:`** followed by a word inserts an emoticon (`:tick`, `:warning`, …).
- The **toolbar** above the page (while editing) has paragraph styles, formatting, lists, links,
  tables, images and *Insert* (the same menu as `/`); hide it with the button on its right if you
  prefer a clean page, and bring it back with the button that stays in its place.
- Select text for the formatting bar: bold, italic, code, highlight, links, or a comment.
- The **Link** button (toolbar or formatting bar) opens a dialog to link to a *web address*
  (also e-mail and phone), a *page* (search all spaces or one; recently viewed pages come first),
  a *file* attached to this page (or upload one) or a *heading* on it. **Link text** is what
  readers see instead of the address.
- **Links while editing**: a click puts the cursor into the link and shows its address with
  buttons to *open*, *edit* or *remove* it; Ctrl/Cmd+click opens it directly. An address typed
  without `https://` (e.g. `example.com`) gets it added.
- **Show as a link** in the toolbar of a selected image puts a link in its place: the text is the
  image’s caption or name, and a click on it opens the image.
- Paste Markdown, a table from a spreadsheet or an image: it becomes formatted content.
- The handle left of a block moves the block when you drag it. A click on it opens a menu to
  duplicate or delete the block, or to turn it into other text: a heading, a list, a quote, code.
- The link icon next to the handle copies a **link to that block**. Opening such a link scrolls to the block and highlights it.
- `Ctrl F` / `Ctrl H` find and replace within the page. Find also matches mentions (`@name`), statuses
  and issue keys; replacing leaves those as they are.
- **Tab** at the start of a paragraph or heading indents it (or `Ctrl ]`); **Shift Tab** (or
  `Ctrl [`) takes it back. The selection menu's text style button has indent buttons too.

**Diagrams:** `/drawing` opens a sketchpad (Excalidraw); `/draw.io diagram` opens draw.io for
flowcharts, architecture and network diagrams. Readers see a picture of it; editors click it to
change it. Diagrams imported from Confluence's draw.io app stay editable.

**Whiteboard pages:** Choose **Whiteboard** in **Create**, then **Blank whiteboard** or
**Retrospective board**. A retrospective board starts with three color-coded areas with English
headings: what went well, what could be improved, and action items. The areas are locked so they
don’t move while you add notes; right-click the canvas and choose **Unlock all** to change them.
For a blank board, choose **+ → Whiteboard** at the top of the page tree or beside the page that
should be its parent. The board opens straight onto its Excalidraw canvas. If you can edit the
page, it opens ready for drawing unless the workspace or your profile selects reading
mode. You can pan and zoom in reading mode and click **Edit** to start drawing. In editing mode,
click **Add sticky note** above the canvas to insert a colored note. Double-click the note to
change its text; moving, duplicating or deleting the note also moves, duplicates or deletes its
text. Click the title in the header to rename the board. While drawing together, you can see other
editors’ named cursors. Changes save automatically. If your connection drops, keep the
board open so it can sync your changes when you reconnect. Pasted images are page attachments
and need a connection to upload. Viewers can pan and zoom without changing the board. The page
history stores the editable scene; HTML, Word and PDF exports can show its PNG preview.

For a timed exercise, open **Workshop** on the right above the canvas in editing mode, enter a
duration (up to 120 minutes) and choose **Start timer**. The countdown stays visible when the
panel closes. Reopen **Workshop** to pause, resume, add a minute, or reset it.
Everyone who can read the board sees the shared time, including people who join after it starts
or reconnect. The timer keeps running if you close the board; it is separate from the drawing and
does not appear in page versions, copies or exports.

For a private round, choose **Anonymous reveal** or **Reveal with names** under **Workshop** before
starting. Choose **Add private sticky note** to place a note in the middle of your view. Double-click
to edit its text, drag the note to move it, and use its selection handles and the properties panel
to resize and style it. Changes save automatically. The lock marks a private note. Only you see your saved notes and their
positions until reveal, even after reloading. **Add sticky note** still adds a visible note directly
to the board. The facilitator (or a space admin with edit access) can **Reveal all notes** or cancel
and discard the round. While a private round is open, participants' cursors are hidden so pointer
movements do not give away where they are writing. Saved notes keep their style and position in
both reveal modes, except that notes from different participants at exactly the same position
are shifted slightly so they can be picked up. Other overlaps are unchanged.
In a named reveal, the author's name appears above the top-right corner without changing the note text.
**Go to revealed notes** brings them into view. Once revealed, they belong to the board and its
history, copies and exports. Unrevealed drafts are not included in WikiCraft backups and expire after
seven days without draft changes.

Tables have a toolbar for rows, columns, header rows, merged cells, cell colours, sorting and the
width (normal, wide, full).
While you edit, the row and the column under the mouse each have a small **handle**, before the row
and at the top of the column. A click on it opens a menu to insert a row or column beside it, move
it by one, duplicate it, clear its contents or delete it. In the menu of the first row and of the
first column, **Header row** and **Header column** turn the header on or off; a check mark shows
that it is on. Drag the handle to move the row or column further: a line shows where it will go, and
Esc leaves it where it was. The header row stays the first. Moving, duplicating and clearing are
greyed out where they would tear merged cells apart. The handle right beside a text in a cell is for
that text.
To change a column's width while editing, drag the border on its right.
A table fills the width of the page, so a column made narrower gives its space to the other
columns. With **Fixed column widths** (the ↔ button in the table's toolbar) every column keeps its
width instead: making one narrower or wider makes the whole table narrower or wider, and a table
wider than the page scrolls sideways. Turning the option off lets the columns share the page
width again. People who only read a page sort a table by clicking a header cell
(again for the reverse order, a third time for the order as written); the page stays as it is.
With several cells selected (drag across them), the list buttons and shortcuts put a list into
each of them.
The header row of a long table stays in view while you scroll through it. Images can be resized, aligned, captioned, annotated and opened full
size.

### Page properties

Properties are typed fields above the page body: *Status*, *Owner*, *Due date* and so on. **More
(…) → Add property** adds one; pick a type: text, select, multi-select, number, date, person, web
address, page or files. A name already used in the space brings its type along, and select properties
offer the values used before. A number can have a decimal comma or point:
`1,5` and `1.5` are the same. Only a single one before three digits, as in `1.200`, is read as in the language of
your browser, in which numbers are shown too. A multi-select holds several values: Enter or a comma adds the one
you typed. A person property takes one person or several: search for a name and click it, or press
Enter for the first one found. A files property holds one file or several: upload them there, drop them
on it, or pick from the files already attached to the page. They are attachments of the page like any other.
The **⋮** beside a file opens or renames it, takes it out of the property, or deletes it from the page.
Click a value to change it right there: `Enter` or a click elsewhere saves, `Esc` leaves it as it was. Where
the value is a link, use the pencil beside it. Click a property's name to rename it, change its type or remove it.

The values of a select or multi-select property are the same for the whole space. **Edit options…**, in the menu
of the property's name and below the values where you pick one, lists them with the number of their pages.
There you choose a value's colour, rename it on all pages at once (giving it the name of another value
turns both into one), or remove it from all pages. It asks first and says how many pages change;
pages that you may not edit keep the value. Filters and views of reports that name the old value have to be changed
by hand, and a colour that a view of a report sets is used there instead.

Properties are searchable, copied with
the page, and part of exports (a table in HTML, front matter in Markdown).

`/properties` inserts a **properties report**: a table of the pages in this space and their
properties. Editors choose what it shows with *View settings* at its top right: which properties
and in which order, filters (*is*, *contains*, and `<`, `>`, `≤`, `≥` for numbers and dates), the
sort order, and whether it lists the whole space, only the pages directly below this page, or the
pages with certain labels.

A long **table** has pages: below it you see how many rows there are, and pick how many to show at a time
(remembered in your browser). Click the head of a column to sort by it, again for the other direction, and a
third time for the order that the view has; this changes the table for you only. With `Shift`, the
column comes after those that the table is sorted by already. The arrow at the end of a head has more: move or hide
the column, and automatic widths. Drag a head to move its column, and the line at its end to change the width (or use
the arrow keys on it). As a reader you change this for yourself, in your browser, and *Columns as in the view* brings
back what everyone sees; while you edit the page, columns and widths are changed for everyone, and the order with *Save this order for
everyone* in the menu of a head. The button beside the search field lists all columns, to show, hide and move them.

*Calculate…* in the menu of a head puts a **total** below its column: how many pages have it filled in or empty, how many
different values there are, and for numbers the sum, average, smallest and largest, for days the earliest and latest. It
counts all rows that the search and the filters leave, not only those on this page of the table; in a grouped table
each group has its own too. A total is – when a value of the column can't be read as a number or a day. Word and PDF files have the totals of the
view, over all its rows, in the last row of the table. The download button beside the search
field (from ten pages on, for those who may export pages) saves these rows as a **CSV** file for a
spreadsheet, with the columns and the order that you see.

A group of a table and a column
of a board show their first 50 pages, and more with *Show more*. Print-outs and exports have all of them.
A report looks at up to 2000 pages, and says so if there are more.

A report with ten or more pages has a **search field** and **filters** for its readers. The search looks for all
its words in the titles and in the properties that the report shows. A filter button lists the values of a property
with the number of pages that have them; tick one or more, or enter a range for numbers and days. *Filter* adds a
button for any other property. Filters are remembered in your browser and change nothing for others. While you edit
the page, *Save for everyone* makes them the filter of the view. In *View settings → Filter*, one condition can have
several values too: *Status is Done | Waiting*.

As a **board**, the report has a column for each value of a property, such as *Status*. Drag a
card to another column, or use its **…** menu, to give the page that value; this is only offered
for pages you may edit. A property that holds several values (a multi-select, files, several persons, or text like `Ann,
Ben`) puts the page in the column of each. Columns can be moved, hidden and coloured, and *New page* in a column adds a page
with that value when the board shows the pages below its page.

A **table** can be grouped too (*View settings → Group*): it then has a section for each value, with the
number of its pages. Click a section's name to fold it; what you fold is remembered in your browser.
Switching a view between table and board keeps its groups, their order and their colours.

Click a **cell** of a table to change that property of the page, if you may edit the page: pick a value
used before or enter one. `Enter` or a click elsewhere saves, `Esc` leaves it as it was. While you edit
the page with the report, the **+** after the last column (or *New column…* in the list of columns) adds a
**column**: a property with a name and a type, which you then fill in for each page.

*Rename…* in the menu of a head, while you edit the page, gives the property another name on all pages of the report
that you may edit, also those that the filter of the view leaves out. The views of the report follow; other reports
that name the property don't. Pages that you can't edit, and those that have it only in a table of their text, keep the old
name: the column is empty for them, and a filter by it takes them for pages without a value.

The **…** beside the name of a row has *Duplicate*, which makes a copy of the page with its properties, and *Move to
trash*. They are there for those who may edit the page.

A report of the pages below its page can get a new **row** without editing the page, also where another page includes
it: *New* above the report, or *New page* at the end of the table or of a group, adds a page below. It gets the
value of its group, and what the filter of the view asks for with *is*. This is offered to those who may edit the
page of the report and add pages to its space.

The button that appears beside the name of a row or card opens its page **beside this one**, to read it and
change its properties without leaving the table. `Esc` closes it. With *View settings → Open pages*, a click
on the name itself opens the page there, or in a window **in the centre**. The choice belongs to the view. A button
in the preview moves it to the other place. Drag the edge of the preview beside the page, or use the arrow
keys on it, to make it wider or narrower. The width is remembered in your browser; a double click on the edge
brings back the default. `Ctrl`+click on such a name opens the page in a new tab, and in a
small window a click always opens the page itself.

The **+** next to the name adds
another view of the same pages, a table or a board, as a tab. Which tab is open is remembered for
each reader; exports contain the first one as a table, in its groups and sort order.

Confluence-style properties tables (a two-column table with the names in
header cells) count as properties too. Markdown files with front matter (`status: draft`,
`due: 2026-12-01`) get their keys as properties when imported, and so do the pages of a Notion
database (from its columns). A relation to one page becomes a link to that page; where rows have
several, the property is a list of their titles, and the database's table links to the pages. Date
ranges become two properties, such as *Due* with the start and *Due (end)* with the end.

## Templates

*Create* offers blank pages and templates (meeting notes, decision record, how-to,
retrospective, runbook, product requirements …), plus your space's own templates and those for
every space. Grey instructional text in a template disappears when you start typing there.

Page menu → *Save as template* turns what a page holds now into a template for its space, with a
name and a description; workspace admins can offer it to every space instead. Templates are
renamed, described or deleted in *Space settings → Details → Templates* (their creator and space
admins) and *Administration → Templates* (the ones for every space).

Meeting notes, decisions, retrospectives, postmortems, status reports, how-tos, runbooks and
requirements made from *Create* go under an index page of their kind (for example *Meeting notes*,
made the first time, listing them newest first) and get a matching label; create them below a page
to put them there instead.

A space can have a template new pages start from (*Space settings → Details*), and so can a page
for the pages below it (page menu → *Template for pages below…*, e.g. *Incident postmortem* on an
*Incidents* page); the nearest one above wins. *Create* lists it first, and you can still pick
another one or a blank page.

Templates can ask questions: write `{{Customer}}` (any name in double braces) in the page you save
as a template, and *Create* asks for the customer before making the page, then puts the answer
everywhere `{{Customer}}` appears, with its formatting. What you leave empty stays as a grey hint
in the page. Text in code blocks and inline code is never a question. The built-in templates ask
for what their title needs (*Postmortem: {{Incident}}*, *How to {{Task}}*, …).

## History

Every editing session ends in a version. The clock icon shows all versions with what changed
(per block, changed words marked) and lets you restore an older one; restoring creates a new
version, nothing is lost. *Compared with* picks any other version; *Side by side* shows both next
to each other.
After you've been away, a banner offers *what changed since your last visit*, and the new and
changed parts of the page are tinted until you hide the highlights or dismiss the banner. Uploading a file with
the same name as an attachment adds a new version of it; the attachments panel lists the versions
and can make an earlier one current again.

## Comments and tasks

- Select text and choose the comment icon for an **inline comment**, or comment on the whole
  page in the comments panel. Reply, @mention, like, resolve and reopen; filter by open, resolved
  or your own threads. Comments take Markdown, and images: paste or drop them in the comment
  box, or use its image button (PNG, JPEG, GIF or WebP; they're stored with the page's
  attachments).
- In a task list, `@`-mention someone to assign the task and add a date for the due date. On
  that day (from 8:00 in the time zone of their profile) they get a reminder, in the bell and by
  e-mail like other notifications; mute it under Settings if you don't want it.

## Appearance

The moon icon switches between light and dark. *Settings → Appearance* also offers a high-contrast
theme (black text, strong borders, underlined links, a clear focus ring); with *System*, WikiCraft
follows the device, including its "more contrast" setting.

*Settings → Appearance → Language* sets the language of the interface (menus, buttons, messages)
for you; without a choice WikiCraft uses the workspace's default language, else your browser's.
German uses informal *du* by default. Choose *Deutsch (Sie)* for formal address in the interface,
e-mails and exports.
Dates and "3 h ago" follow it too. Pages themselves stay in the language they were written in.

## People

*People* in the sidebar lists everybody with an account: search by name, job, department or
location, or pick a department. A profile shows what someone does, where they are and their local
time, their personal space and the pages they worked on lately (only the ones you can see). Click
an @mention (Ctrl/Cmd+click while editing) or an author's name to open their profile. **Follow**
on a profile puts their edits and comments in *Home → Activity → People I follow* (only on pages
you can see). Fill in
yours under *Settings → About you*, where you can also upload a picture (cropped to a square and
scaled down; photo metadata such as the location is not kept).

## Watching and notifications

You automatically watch pages you create, edit or are mentioned on (once you stop watching a
page, editing it doesn't sign you up again). Watch other pages, a page *and the pages below it*
(changes and new pages there), or whole spaces from the page menu, and mute a page you no longer
care about. Stopping to watch one page below a watched one leaves out just that page. The bell lists mentions, replies and
changes; e-mail summaries of what you missed come a few minutes after, hourly or daily (your
profile settings).

Fixing a typo? Switch on **Minor change** under the page title while you edit: when everybody who
edited in that session did, watchers aren't notified and the version is marked *minor* in the
history.

## Blogs

Every space has a blog (sidebar → *Blog*) for news, release notes and announcements; posts start as
drafts like pages. **Feed** on the blog page is an Atom feed of the latest posts for feed readers:
public spaces work as is, for others give the feed reader a read-only API token (Settings).

## Sharing

- **Share → Copy link**: a permanent link that survives renames and moves.
- **Public link** (if your admins allow it): readable without an account, optionally with the
  pages below it, an expiry date and a password (send it separately; a browser that entered it
  can read for 12 hours). Revoke it any time.
- **Restrictions** (lock icon): limit who can see or edit a page. View restrictions also apply
  to the pages below.
- **Inspect permissions** explains who can see a page and why.
- **Request access**: a page you can't open offers to ask its space admins. They get a
  notification with **Grant access** (you can then read it; restricted pages above it open for you
  too, and you're added to the space as a viewer if you couldn't see it) or **Dismiss**. You're
  notified when it's granted.

## Exporting

Page menu → *Export*: PDF, Word (.docx), Markdown, HTML or print. *PDF…* typesets A4 pages with
the space and title in the header and page numbers in the footer; it can include the pages below
(each starts on a new page), a table of contents and a cover page. Links between the exported
pages and to headings keep working inside the PDF. Space admins can export a whole space as a
browsable HTML site, a Markdown folder tree or a full backup.

## Keeping pages healthy

- **Owner**: who to ask about a page.
- **Verify** a page to mark it as accurate (optionally until a date); readers see when it was last
  verified, and you can ask someone to review it.
- **Archive** pages that are done but worth keeping; they leave the page tree and search but stay
  readable (Space settings → Archived).
- **Labels** group pages across spaces (suggestions show the labels already in use); click a
  label for all its pages. Files get labels too, in the attachments panel; the label's page lists
  them under *Files*.
- **Status** (page menu → *Set status…*): rough draft, in progress, ready for review, or your own.
- **Copy** or **move** a page (page menu), with the pages below it and its attachments, within the
  space or to another one.
- **Linked from**, below a page, lists the pages that link to it, include it or refer to it in a
  page-link property (only those you may open). Moving a page that others link to into the trash
  asks first, since their links would stop working.
- **Links report** (*Space settings → Links*): the space's **broken links** (to a page in the
  trash, a deleted page, or a page that doesn't exist, such as a Confluence link to a page that
  wasn't exported; follow it to create that page) and its **orphaned pages**, which no other page
  links to, includes or lists among its child pages.

## Spaces

Space admins manage a space in *Space settings → Details*: name, icon, description, category,
key, the template new pages start from, and its **owner**, the person responsible for it (hand
it over with *Change owner…*; the new owner becomes a space admin). **Sidebar shortcuts** pin links (a web address or a page,
label or search of this wiki) under the space name in the sidebar; the page menu's *Add to space
shortcuts* adds the page you're on. **Look** gives the space its own accent colour (instead of
the workspace's, while you're in the space) and can leave the blog out of its sidebar.
**Copy space…** makes a new
space with the published pages you can see, the settings, templates and (optionally) the
people of this one; links between its pages point at the copies. **Archive space** makes it
read-only and takes it out of search; workspace admins can restore it.

## Trash

Deleting a page moves it, with the pages below it, to the space's trash (*Space settings →
Trash*). Restore it from there; space admins can also delete pages for good.

## Your profile

Profile menu → *Profile, API tokens & AI*: name, password, passkeys, two-factor authentication (an
authenticator app), active sessions, e-mail notifications and API tokens (for scripts and AI
assistants that work with the wiki on your behalf).

**Passkeys** sign you in with your device's fingerprint, face or PIN (or a security key):
*Sign in with a passkey* on the sign-in page needs no password, and after a password the passkey
can be the second step instead of a code. A passkey only works on this wiki, so it can't be
phished. Add or remove one under *Passkeys* (right after signing in, or with your password);
passkeys synced by your password manager or phone show *Synced*. Sign-in methods can only be
changed in the browser, never with an API token.
