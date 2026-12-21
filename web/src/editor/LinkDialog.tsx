// The dialog behind the toolbar's Link button and "Edit link" (issue #40): link to a web address,
// a page, a file of this page or a heading, and set the text people see.

import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getMarkRange, type Editor } from '@tiptap/react'
import type { Mark } from '@tiptap/pm/model'
import { FileText, Hash, Paperclip, Upload } from 'lucide-react'
import { t as tr } from '../i18n'
import { api, formatBytes, type Attachment, type PageListItem, type SearchHit, type Space } from '../api'
import { Modal, Spinner } from '../ui'
import { headingIds } from './HeadingIds'
import { isLinkable, withScheme } from './linkAddress'

type Tab = 'web' | 'pages' | 'files' | 'headings'

/** What a link command works on now: the link around the selection, or else the selection. */
function target(editor: Editor) {
  const { doc, schema, selection } = editor.state
  const { $from, from, to, empty } = selection
  const link = !empty || editor.isActive('link') ? getMarkRange($from, schema.marks.link) : undefined
  const range = link && link.from <= from && link.to >= to ? { from: link.from, to: link.to } : { from, to }
  // the text can be edited when the range is nothing but text in one block
  const $start = doc.resolve(range.from)
  let plain = $start.sameParent(doc.resolve(range.to)) && ($start.parent.inlineContent || empty)
  let marks: readonly Mark[] | null = null
  if (range.from < range.to) {
    doc.nodesBetween(range.from, range.to, (n, pos) => {
      if (pos < $start.start()) return
      if (!n.isText) plain = false
      else marks ??= n.marks
    })
  }
  return { ...range, plain, text: plain ? doc.textBetween(range.from, range.to) : '', marks: marks ?? editor.state.storedMarks ?? $from.marks() }
}

/** Whether a link can go where the cursor is (not into code blocks). */
export function canLink(editor: Editor): boolean {
  const { $from } = editor.state.selection
  return !$from.parent.isTextblock || $from.parent.type.allowsMarkType(editor.schema.marks.link)
}

/**
 * Links the selection (or the link around the cursor) to `href`. The range is looked up again
 * here: others may have typed while the dialog was open. Only a changed `text` replaces the
 * content, so formatting and comments inside the link stay otherwise.
 */
function applyLink(editor: Editor, href: string, text: string, textChanged: boolean) {
  const at = target(editor)
  if (at.from < at.to && (!at.plain || !textChanged)) {
    // an imported address we wouldn't accept (`wikilink:`) stays as it is
    if (!isLinkable(href)) editor.commands.focus()
    else editor.chain().focus().extendMarkRange('link').setLink({ href }).run()
    return
  }
  const { schema } = editor
  const link = schema.marks.link
  const rest = at.marks.filter((m) => m.type !== link)
  const node = schema.text(text, link.create({ href }).addToSet(rest))
  const $from = editor.state.doc.resolve(at.from)
  if (!$from.parent.inlineContent) {
    editor.chain().focus().insertContent({ type: 'paragraph', content: [node.toJSON()] }).run()
    return
  }
  // a new link at the end of a block gets a space, so that typing goes on after it
  const space = at.from === at.to && at.to === $from.end()
  editor
    .chain()
    .focus()
    .command(({ tr }) => {
      tr.replaceWith(at.from, at.to, space ? [node, schema.text(' ', rest)] : node)
      tr.setStoredMarks(rest).setMeta('preventAutolink', true)
      return true
    })
    .run()
}

export default function LinkDialog({ editor, pageId, onUpload, onClose }: { editor: Editor; pageId: string; onUpload: () => Promise<Attachment[]>; onClose: () => void }) {
  const [initial] = useState(() => ({ ...target(editor), href: (editor.getAttributes('link').href as string | undefined) ?? '' }))
  const [headings] = useState(() => headingIds(editor.state.doc).filter((h) => h.text))
  const [tab, setTab] = useState<Tab>(() => {
    if (initial.href.startsWith('/api/attachments/')) return 'files'
    return headings.some((h) => `#${h.id}` === initial.href) ? 'headings' : 'web'
  })
  const [address, setAddress] = useState(tab === 'web' ? initial.href : '')
  const [picked, setPicked] = useState<{ href: string; label: string } | null>(tab === 'web' ? null : { href: initial.href, label: initial.text })
  const [text, setText] = useState(initial.text)

  const typed = address.trim() === initial.href ? initial.href : withScheme(address)
  const href = tab === 'web' ? typed : (picked?.href ?? '')
  const label = tab === 'web' ? address.trim() : (picked?.label ?? '')
  const invalid = tab === 'web' && !!href && href !== initial.href && !isLinkable(href)
  const show = (t: Tab) => {
    setTab(t)
    setPicked(null)
  }
  const tabButton = (id: Tab, name: string) => (
    <button type="button" className={`tab ${tab === id ? 'active' : ''}`} aria-pressed={tab === id} onClick={() => show(id)}>{name}</button>
  )

  return (
    <Modal title={initial.href ? tr('Edit link') : tr('Insert link')} onClose={onClose} width={600}>
      <form
        className="link-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (!href || invalid) return
          applyLink(editor, href, text.trim() || label, text !== initial.text || !text.trim())
          onClose()
        }}
      >
        <div className="tabs">
          {tabButton('web', tr('Web link'))}
          {tabButton('pages', tr('Pages'))}
          {tabButton('files', tr('Files'))}
          {tabButton('headings', tr('Headings'))}
        </div>
        {tab === 'web' && (
          <div className="field">
            <label htmlFor="link-address">{tr('Address')}</label>
            <input id="link-address" className="input" autoFocus autoComplete="off" value={address} placeholder="https://" aria-invalid={invalid} aria-describedby="link-address-hint" onChange={(e) => setAddress(e.target.value)} />
            <span id="link-address-hint" className="faint small" role={invalid ? 'alert' : undefined}>
              {invalid ? tr('This kind of address can’t be linked. Use a web, e-mail or phone address.') : tr('A web, e-mail or phone address')}
            </span>
          </div>
        )}
        {tab === 'pages' && <Pages pageId={pageId} picked={picked?.href} onPick={setPicked} />}
        {tab === 'files' && <Files pageId={pageId} picked={picked?.href} onPick={setPicked} onUpload={onUpload} />}
        {tab === 'headings' && (
          <div className="link-choices">
            {headings.map((h) => (
              <Choice key={h.id} icon={<Hash size={15} />} title={h.text} selected={picked?.href === `#${h.id}`} onClick={() => setPicked({ href: `#${h.id}`, label: h.text })} />
            ))}
            {!headings.length && <p className="muted small">{tr('This page has no headings yet.')}</p>}
          </div>
        )}
        {initial.plain && (
          <div className="field">
            <label htmlFor="link-text">{tr('Link text')}</label>
            <input id="link-text" className="input" autoComplete="off" value={text} placeholder={label} onChange={(e) => setText(e.target.value)} />
          </div>
        )}
        <div className="row">
          {initial.href && (
            <button type="button" className="btn" onClick={() => { editor.chain().focus().extendMarkRange('link').unsetLink().run(); onClose() }}>{tr('Remove link')}</button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{tr('Cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={!href || invalid}>{initial.href ? tr('Save') : tr('Insert')}</button>
        </div>
      </form>
    </Modal>
  )
}

function Choice({ icon, title, detail, selected, onClick }: { icon: React.ReactNode; title: string; detail?: string; selected: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`link-choice ${selected ? 'selected' : ''}`} aria-pressed={selected} onClick={onClick}>
      {icon}
      <span className="link-choice-title">{title}</span>
      {detail && <span className="faint small">{detail}</span>}
    </button>
  )
}

type Pick = (link: { href: string; label: string }) => void

/** Pages by search, in all spaces or one; the recently viewed ones until something is typed. */
function Pages({ pageId, picked, onPick }: { pageId: string; picked?: string; onPick: Pick }) {
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  const [space, setSpace] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setTerm(q.trim()), 200)
    return () => clearTimeout(timer)
  }, [q])
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: () => api.get<Space[]>('/spaces') })
  const recent = useQuery({ queryKey: ['recent'], queryFn: () => api.get<{ viewed: PageListItem[] }>('/recent'), enabled: !term, retry: false })
  const found = useQuery({
    queryKey: ['link-search', term, space],
    queryFn: () => api.get<SearchHit[]>(`/search?q=${encodeURIComponent(term)}&limit=20${space ? `&space=${encodeURIComponent(space)}` : ''}`),
    enabled: !!term,
  })
  const pages = (term
    ? (found.data ?? []).map((h) => ({ id: h.pageId, title: h.title, spaceName: h.spaceName }))
    : (recent.data?.viewed ?? []).filter((p) => !space || p.spaceKey === space)
  ).filter((p) => p.id !== pageId)
  const loading = term ? found.isLoading : recent.isLoading
  const failed = term ? found.isError : recent.isError
  const pick = (p: { id: string; title: string }) => onPick({ href: `/pages/${p.id}`, label: p.title || tr('Untitled') })
  return (
    <>
      <div className="row link-search">
        <input
          className="input"
          type="search"
          autoFocus
          aria-label={tr('Search pages')}
          placeholder={tr('Search pages')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // Enter takes the first result, a second one inserts it
            if (e.key !== 'Enter' || picked) return
            e.preventDefault()
            if (pages[0] && q.trim() === term) pick(pages[0])
          }}
        />
        <select className="select" aria-label={tr('Space')} value={space} onChange={(e) => setSpace(e.target.value)}>
          <option value="">{tr('All spaces')}</option>
          {spaces.data?.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
        </select>
      </div>
      {!term && <div className="faint small">{tr('Recently viewed')}</div>}
      <div className="link-choices">
        {loading && <Spinner />}
        {pages.map((p) => <Choice key={p.id} icon={<FileText size={15} />} title={p.title || tr('Untitled')} detail={p.spaceName} selected={picked === `/pages/${p.id}`} onClick={() => pick(p)} />)}
        {!loading && !pages.length && <p className="muted small">{failed ? tr('Could not load') : tr('No pages found')}</p>}
      </div>
    </>
  )
}

/** The files attached to this page, and a button to attach another one. */
function Files({ pageId, picked, onPick, onUpload }: { pageId: string; picked?: string; onPick: Pick; onUpload: () => Promise<Attachment[]> }) {
  const qc = useQueryClient()
  const [error, setError] = useState('')
  const files = useQuery({ queryKey: ['attachments', pageId], queryFn: () => api.get<Attachment[]>(`/pages/${pageId}/attachments`) })
  const pick = (f: Attachment) => onPick({ href: `/api/attachments/${f.id}/content`, label: f.filename })
  const upload = async () => {
    setError('')
    try {
      const [added] = await onUpload()
      await qc.invalidateQueries({ queryKey: ['attachments', pageId] })
      if (added) pick(added)
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('Upload failed'))
    }
  }
  return (
    <>
      <div className="row link-search">
        <span className="faint small">{tr('Files attached to this page')}</span>
        <span className="spacer" />
        <button type="button" className="btn" onClick={upload}><Upload size={15} />{' '}{tr('Upload file')}</button>
      </div>
      {error && <p className="small" role="alert">{error}</p>}
      <div className="link-choices">
        {files.isLoading && <Spinner />}
        {files.data?.map((f) => <Choice key={f.id} icon={<Paperclip size={15} />} title={f.filename} detail={formatBytes(f.size)} selected={picked === `/api/attachments/${f.id}/content`} onClick={() => pick(f)} />)}
        {files.data?.length === 0 && <p className="muted small">{tr('No files are attached to this page yet.')}</p>}
      </div>
    </>
  )
}
