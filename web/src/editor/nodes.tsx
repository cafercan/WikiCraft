// Custom Tiptap nodes/marks. Names and attributes mirror crates/doc-model (server schema),
// so documents imported from Confluence or written via the API load without loss.

import { t as tr } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { Mark, Node, mergeAttributes } from '@tiptap/core'
import { EditorContent, NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type ReactNodeViewProps } from '@tiptap/react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { FileText, Paperclip, ListTree, Hash, Puzzle, Link2, Download, Settings2, Code2, Scissors, CircleDot, CircleCheck, GitPullRequest } from 'lucide-react'
import { api, formatDateOnly, type Page, type PmNode } from '../api'
import { Spinner } from '../ui'
import { Emoticon as EmoticonIcon, LineIcon, SYMBOL_COLORS, SymbolPicker, parseSymbol } from '../icons'
import { LIVE_MACROS, LiveMacro } from './MacroView'
import { useEditable } from './useEditable'
import { tocEntries, type TocAttrs, type TocEntry } from './toc'
import { contentExtensions } from './extensions'

const CALLOUT_TYPES = ['info', 'note', 'success', 'warning', 'error']

function CalloutView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const type = CALLOUT_TYPES.includes(node.attrs.type as string) ? (node.attrs.type as string) : 'info'
  const custom = parseSymbol(node.attrs.icon as string | null)
  const [open, setOpen] = useState(false)
  const editable = useEditable(editor)
  return (
    <NodeViewWrapper className="callout" data-callout={type}>
      <span
        className="callout-icon"
        contentEditable={false}
        onClick={() => editable && setOpen((o) => !o)}
        title={editable ? tr('Panel type and icon') : undefined}
        style={{ cursor: editable ? 'pointer' : 'default', ...(custom ? { color: SYMBOL_COLORS[custom.color] } : {}) }}
      >
        {custom ? <LineIcon group="symbols" name={custom.name} size={20} /> : <LineIcon group="callout" name={type} size={20} />}
      </span>
      {open && editable && (
        <div className="callout-menu" contentEditable={false} onMouseLeave={() => setOpen(false)}>
          <div className="callout-types">
            {CALLOUT_TYPES.map((t) => (
              <button key={t} type="button" className={`callout-type ${t === type ? 'active' : ''}`} data-callout={t} title={t} onClick={() => updateAttributes({ type: t })}>
                <LineIcon group="callout" name={t} size={16} /> {t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div className="faint small" style={{ margin: '8px 0 4px' }}>{tr('Icon')}</div>
          <SymbolPicker value={(node.attrs.icon as string | null) ?? null} onChange={(v) => updateAttributes({ icon: v, emoji: null })} />
          {custom && (
            <button type="button" className="btn btn-sm" style={{ marginTop: 6 }} onClick={() => updateAttributes({ icon: null })}>{tr('Use the panel\'s own icon')}</button>
          )}
        </div>
      )}
      <NodeViewContent className="callout-body" />
    </NodeViewWrapper>
  )
}

export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { type: { default: 'info' }, emoji: { default: null }, icon: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'callout', class: 'callout', 'data-callout': HTMLAttributes.type }), 0]
  },
  addNodeView() {
    return ReactNodeViewRenderer(CalloutView)
  },
})

function StatusView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const edit = () => {
    if (!editor.isEditable) return
    const text = window.prompt(tr('Status text'), node.attrs.text as string)
    if (text === null) return
    const color = window.prompt(tr('Color (grey, blue, green, yellow, red, purple)'), node.attrs.color as string) ?? node.attrs.color
    updateAttributes({ text, color })
  }
  return (
    <NodeViewWrapper as="span" className="status-lozenge" data-color={node.attrs.color} onClick={edit}>
      {(node.attrs.text as string) || tr('STATUS')}
    </NodeViewWrapper>
  )
}

/** Inline emoticon from our icon set (Confluence's tick, cross, smile, …). */
export const Emoticon = Node.create({
  name: 'emoticon',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { name: { default: 'smile' } }
  },
  parseHTML() {
    return [{ tag: 'span[data-type="emoticon"]', getAttrs: (el) => ({ name: (el as HTMLElement).dataset.name }) }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes({ 'data-type': 'emoticon', 'data-name': HTMLAttributes.name, class: 'emoticon-node' })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(({ node }: ReactNodeViewProps) => (
      <NodeViewWrapper as="span" className="emoticon-node">
        <EmoticonIcon name={node.attrs.name as string} />
      </NodeViewWrapper>
    ))
  },
})

export const Status = Node.create({
  name: 'status',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return { text: { default: 'TODO' }, color: { default: 'grey' } }
  },
  parseHTML() {
    return [{ tag: 'span[data-type="status"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'status', class: 'status-lozenge', 'data-color': HTMLAttributes.color }), HTMLAttributes.text]
  },
  addNodeView() {
    return ReactNodeViewRenderer(StatusView)
  },
})

/** Instructional text for authors (templates, Confluence's "instructional text"): shown in grey
 *  while editing, hidden from readers, never exported. Typing over it replaces it. */
export const InstructionalText = Node.create({
  name: 'instructionalText',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { text: { default: '', rendered: false } }
  },
  parseHTML() {
    return [{ tag: 'span[data-type="instructional-text"]', getAttrs: (el) => ({ text: (el as HTMLElement).textContent ?? '' }) }]
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'instructional-text', class: 'instructional-text', title: tr('Instructions: click and type to replace') }), node.attrs.text as string]
  },
})

function DateView({ node, updateAttributes, editor }: ReactNodeViewProps) {
  const raw = (node.attrs.date as string) || ''
  const label = formatDateOnly(raw)
  const edit = () => {
    if (!editor.isEditable) return
    const v = window.prompt(tr('Date (YYYY-MM-DD)'), raw.slice(0, 10))
    if (v) updateAttributes({ date: v })
  }
  return (
    <NodeViewWrapper as="span" className="date-chip" onClick={edit}>
      {label}
    </NodeViewWrapper>
  )
}

export const DateNode = Node.create({
  name: 'date',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return { date: { default: new Date().toISOString().slice(0, 10) } }
  },
  parseHTML() {
    return [{ tag: 'time[datetime]', getAttrs: (el) => ({ date: (el as HTMLElement).getAttribute('datetime') }) }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['time', { datetime: HTMLAttributes.date, class: 'date-chip' }, HTMLAttributes.date]
  },
  addNodeView() {
    return ReactNodeViewRenderer(DateView)
  },
})

function AttachmentView({ node }: ReactNodeViewProps) {
  const name = (node.attrs.name as string) || 'attachment'
  const href = node.attrs.href as string | null
  const lower = name.toLowerCase()
  const isImage = /\.(png|jpe?g|gif|webp)$/.test(lower)
  const isPdf = lower.endsWith('.pdf')
  // the server answers range requests, so players can seek without loading the whole file
  const isVideo = /\.(mp4|m4v|webm|mov|ogv)$/.test(lower)
  const isAudio = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/.test(lower)
  return (
    <NodeViewWrapper className="block-card" contentEditable={false}>
      <div className="attachment-card">
        <div className="file-icon">
          <Paperclip size={16} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</div>
          <div className="small faint">{node.attrs.missing ? tr('File was not included in the import') : tr('Attachment')}</div>
        </div>
        {href && (
          <a className="btn btn-sm" href={href} target="_blank" rel="noreferrer">
            <Download size={14} />{' '}{tr('Open')}</a>
        )}
      </div>
      {href && isImage && <img src={href} alt={name} style={{ marginTop: 10, maxHeight: 360 }} />}
      {href && isPdf && <iframe src={href} title={name} style={{ width: '100%', height: 420, border: 0, marginTop: 10, borderRadius: 6 }} />}
      {href && isVideo && <video className="attachment-media" src={href} controls preload="metadata" aria-label={name} />}
      {href && isAudio && <audio className="attachment-media" src={href} controls preload="metadata" aria-label={name} />}
    </NodeViewWrapper>
  )
}

export const AttachmentNode = Node.create({
  name: 'attachment',
  group: 'block',
  atom: true,
  addAttributes() {
    return { href: { default: null }, name: { default: null }, view: { default: null }, missing: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="attachment"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'attachment' }), ['a', { href: HTMLAttributes.href }, HTMLAttributes.name ?? 'attachment']]
  },
  addNodeView() {
    return ReactNodeViewRenderer(AttachmentView)
  },
})

/** Converts known provider URLs to embeddable iframe URLs (allowlist). */
export function embedUrl(url: string): string | null {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^www\./, '')
    if (host === 'youtube.com' && u.searchParams.get('v')) return `https://www.youtube-nocookie.com/embed/${u.searchParams.get('v')}`
    if (host === 'youtu.be') return `https://www.youtube-nocookie.com/embed${u.pathname}`
    if (host === 'vimeo.com' && /^\/\d+/.test(u.pathname)) return `https://player.vimeo.com/video${u.pathname}`
    if (host === 'loom.com' && u.pathname.startsWith('/share/')) return `https://www.loom.com/embed/${u.pathname.split('/')[2]}`
    if (host === 'figma.com') return `https://www.figma.com/embed?embed_host=wikicraft&url=${encodeURIComponent(url)}`
    if (host === 'docs.google.com') return url.replace(/\/edit.*$/, '/preview')
    if (host === 'miro.com' && u.pathname.startsWith('/app/board/')) return `https://miro.com/app/live-embed/${u.pathname.split('/')[3]}/`
    if (host === 'drive.google.com' && /^\/file\/d\/[\w-]+/.test(u.pathname)) return `https://drive.google.com/file/d/${u.pathname.split('/')[3]}/preview`
    // shared Airtable views and forms (shr…), with or without the base (app…)
    if (host === 'airtable.com') {
      const path = u.pathname.replace(/^\/embed/, '')
      if (/^\/(app\w+\/)?shr\w+\/?$/.test(path)) return `https://airtable.com/embed${path}`
    }
    if (host.endsWith('typeform.com') && /^\/to\/\w+/.test(u.pathname)) return `https://form.typeform.com/to/${u.pathname.split('/')[2]}`
    if (host === 'codepen.io' && /^\/[\w-]+\/(pen|full|details)\/\w+/.test(u.pathname)) {
      const [, user, , id] = u.pathname.split('/')
      return `https://codepen.io/${user}/embed/${id}?default-tab=result`
    }
  } catch {
    /* not a URL */
  }
  return null
}

/** A GitHub gist (`https://gist.github.com/<user>/<id>`): no frame embed exists, so the server
 * fetches its files and they show as code. */
export function isGist(url: string): boolean {
  return /^https:\/\/gist\.github\.com\/(?:[\w-]+\/)?[0-9a-f]{8,64}\/?$/i.test(url.trim())
}

interface GistData {
  url: string
  description: string | null
  owner: string | null
  files: { filename: string; language: string | null; content: string; truncated: boolean }[]
  error?: string
}

function GistView({ url }: { url: string }) {
  const q = useQuery({ queryKey: ['gist', url], queryFn: () => api.get<GistData>(`/unfurl/gist?url=${encodeURIComponent(url)}`), staleTime: 3_600_000, retry: false })
  const g = q.data
  return (
    <>
      <div className="block-label">
        <Code2 size={13} />{' '}{tr('GitHub gist')}{g?.owner ? ` · ${g.owner}` : ''}{g?.description ? ` · ${g.description}` : ''}</div>
      {q.isLoading ? (
        <Spinner />
      ) : !g || g.error || !g.files.length ? (
        <p className="faint small">{tr('The gist couldn’t be loaded.')}</p>
      ) : (
        g.files.map((f) => (
          <div key={f.filename} className="gist-file">
            <div className="gist-file-name small">{f.filename}{f.truncated ? ` · ${tr('shortened')}` : ''}</div>
            <pre className="gist-code"><code>{f.content}</code></pre>
          </div>
        ))
      )}
      <a href={url} target="_blank" rel="noreferrer noopener">{url}</a>
    </>
  )
}

function EmbedView({ node }: ReactNodeViewProps) {
  const url = (node.attrs.url as string) || ''
  const gist = isGist(url)
  const frame = gist ? null : embedUrl(url)
  // other sites get a preview card (title, description, site), fetched by the server
  const preview = useQuery({
    queryKey: ['unfurl', url],
    queryFn: () => api.get<{ title: string | null; description: string | null; siteName: string | null }>(`/unfurl?url=${encodeURIComponent(url)}`),
    enabled: !frame && !gist && /^https?:\/\//i.test(url),
    staleTime: 3_600_000,
    retry: false,
  })
  let host = ''
  try {
    host = new URL(url).hostname.replace(/^www\./, '')
  } catch {
    host = ''
  }
  const p = preview.data
  return (
    <NodeViewWrapper className="block-card" contentEditable={false}>
      {gist ? (
        <GistView url={url} />
      ) : frame ? (
        <>
          <div className="block-label">
            <Link2 size={13} />{' '}{tr('Embed')}</div>
          <iframe className="embed-frame" src={frame} title={url} sandbox="allow-scripts allow-same-origin allow-popups allow-presentation allow-forms" allowFullScreen />
          <a href={url} target="_blank" rel="noreferrer noopener">{url}</a>
        </>
      ) : (
        <a className="link-card" href={url} target="_blank" rel="noreferrer noopener">
          <span className="link-card-site faint small">
            <Link2 size={12} /> {p?.siteName || host || tr('Link')}
          </span>
          <span className="link-card-title">{p?.title || url}</span>
          {p?.description && <span className="link-card-desc faint small">{p.description}</span>}
          {p?.title && <span className="link-card-url faint small">{url}</span>}
        </a>
      )}
    </NodeViewWrapper>
  )
}

export const Embed = Node.create({
  name: 'embed',
  group: 'block',
  atom: true,
  addAttributes() {
    return { url: { default: '' } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="embed"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'embed' }), ['a', { href: HTMLAttributes.url }, HTMLAttributes.url]]
  },
  addNodeView() {
    return ReactNodeViewRenderer(EmbedView)
  },
})

export function slugify(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return out || 'section'
}

function TocView({ editor, node, updateAttributes }: ReactNodeViewProps) {
  const editable = useEditable(editor)
  const [settings, setSettings] = useState(false)
  const attrs = node.attrs as TocAttrs
  const items = tocEntries(editor.state.doc, attrs)
  const jump = (pos: number) => {
    const dom = editor.view.nodeDOM(pos) as HTMLElement | null
    dom?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const label = (i: TocEntry) => `${i.number ? `${i.number} ` : ''}${i.text || tr('Untitled heading')}`
  const flat = attrs.style === 'flat'
  const levels = [1, 2, 3, 4, 5, 6]
  return (
    <NodeViewWrapper className={`block-card toc-list${flat ? ' toc-flat' : ''}`} contentEditable={false}>
      <div className="block-label">
        <Hash size={13} />{' '}{tr('Table of contents')}{editable && (
          <button type="button" className="icon-btn toc-settings-btn" title={tr('Table of contents settings')} aria-label={tr('Table of contents settings')} aria-expanded={settings} onClick={() => setSettings((v) => !v)}>
            <Settings2 size={13} />
          </button>
        )}
      </div>
      {editable && settings && (
        <div className="toc-settings">
          <label>{tr('Levels')}<select className="select" value={attrs.minLevel ?? 1} onChange={(e) => updateAttributes({ minLevel: Number(e.target.value) === 1 ? null : Number(e.target.value) })} aria-label={tr('Highest heading level')}>
              {levels.map((l) => <option key={l} value={l}>{tr('H{l}', { l })}</option>)}
            </select>{tr('to')}<select className="select" value={attrs.maxLevel ?? 6} onChange={(e) => updateAttributes({ maxLevel: Number(e.target.value) === 6 ? null : Number(e.target.value) })} aria-label={tr('Lowest heading level')}>
              {levels.map((l) => <option key={l} value={l}>{tr('H{l}', { l })}</option>)}
            </select>
          </label>
          <label>
            <input type="checkbox" checked={!!attrs.numbered} onChange={(e) => updateAttributes({ numbered: e.target.checked || null })} />{' '}{tr('Numbered')}</label>
          <label>
            <input type="checkbox" checked={flat} onChange={(e) => updateAttributes({ style: e.target.checked ? 'flat' : null })} />{' '}{tr('On one line')}</label>
          <label className="toc-exclude">{tr('Leave out headings matching')}<input className="input" defaultValue={attrs.exclude ?? ''} placeholder={tr('e.g. ^Appendix')} onBlur={(e) => updateAttributes({ exclude: e.target.value.trim() || null })} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
          </label>
        </div>
      )}
      {items.length === 0 ? (
        <div className="faint small">{tr('Add headings to populate the table of contents.')}</div>
      ) : flat ? (
        <div className="toc-flat-line">
          {items.map((i, idx) => (
            <span key={idx}>
              {idx > 0 && <span className="faint"> · </span>}
              <a onClick={() => jump(i.pos)}>{label(i)}</a>
            </span>
          ))}
        </div>
      ) : (
        items.map((i, idx) => (
          <div key={idx} className={`toc-l${i.depth + 1}`}>
            <a onClick={() => jump(i.pos)}>{label(i)}</a>
          </div>
        ))
      )}
    </NodeViewWrapper>
  )
}

export const Toc = Node.create({
  name: 'toc',
  group: 'block',
  atom: true,
  addAttributes() {
    return {
      minLevel: { default: null },
      maxLevel: { default: null },
      include: { default: null },
      exclude: { default: null },
      numbered: { default: null },
      style: { default: null },
    }
  },
  parseHTML() {
    return [{ tag: 'nav[data-type="toc"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['nav', mergeAttributes(HTMLAttributes, { 'data-type': 'toc' })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(TocView)
  },
})

interface ChildRow {
  id: string
  title: string
  parentId: string | null
  excerpt: string
  createdAt?: string
  updatedAt?: string
}

/** Orders siblings the way Confluence's children macro does: tree order (default), title,
 * creation or modification date; `reverse` turns it around. */
function sortChildren(rows: ChildRow[], sort: string | null, reverse: boolean): ChildRow[] {
  const by = (sort ?? '').toLowerCase()
  const key = (r: ChildRow) => (by === 'creation' || by === 'created' ? r.createdAt ?? '' : by === 'modified' ? r.updatedAt ?? '' : '')
  let out = [...rows]
  if (by === 'title') out.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }))
  else if (key(rows[0] ?? ({} as ChildRow))) out.sort((a, b) => key(a).localeCompare(key(b)))
  if (reverse) out = out.reverse()
  return out
}

function ChildPagesView({ extension, node }: ReactNodeViewProps) {
  const pageId = extension.options.pageId as string
  const depth = (node.attrs.depth as number | null) ?? 1
  const sort = (node.attrs.sort as string | null) ?? null
  const reverse = !!node.attrs.reverse
  const limit = (node.attrs.limit as number | null) ?? null
  // Confluence's style "h2"…"h6": the first level as headings
  const heading = /^h[2-6]$/i.test((node.attrs.style as string | null) ?? '') ? ((node.attrs.style as string).toLowerCase() as 'h2' | 'h3' | 'h4' | 'h5' | 'h6') : null
  const [filter, setFilter] = useState('')
  const q = useQuery({ queryKey: ['children', pageId, depth], queryFn: () => api.get<ChildRow[]>(`/pages/${pageId}/children?depth=${depth}`), enabled: !!pageId })
  const rows = q.data ?? []
  const byParent = new Map<string, ChildRow[]>()
  for (const r of rows) byParent.set(r.parentId ?? '', [...(byParent.get(r.parentId ?? '') ?? []), r])
  const needle = filter.trim().toLowerCase()
  // with a search: the matching pages, flat
  const matches = needle ? rows.filter((r) => r.title.toLowerCase().includes(needle)) : []
  const render = (parent: string, level: number): React.ReactNode => {
    let kids = sortChildren(byParent.get(parent) ?? [], sort, reverse)
    if (level === 0 && limit) kids = kids.slice(0, limit)
    if (!kids.length || level > 50) return null
    if (level === 0 && heading) {
      const H = heading
      return kids.map((k) => (
        <div key={k.id} className="child-heading">
          <H>
            <Link to={`/pages/${k.id}`}>{k.title}</Link>
          </H>
          {render(k.id, level + 1)}
        </div>
      ))
    }
    return (
      <ul>
        {kids.map((k) => (
          <li key={k.id}>
            <Link to={`/pages/${k.id}`}>{k.title}</Link>
            {render(k.id, level + 1)}
          </li>
        ))}
      </ul>
    )
  }
  return (
    <NodeViewWrapper className="block-card" contentEditable={false}>
      <div className="block-label">
        <ListTree size={13} />{' '}{tr('Child pages')}</div>
      {node.attrs.search && (
        <input className="input input-sm child-search" placeholder={tr('Search these pages')} aria-label={tr('Search these pages')} value={filter} onChange={(e) => setFilter(e.target.value)} />
      )}
      {q.isLoading ? (
        <div className="spinner" />
      ) : rows.length === 0 ? (
        <div className="faint small">{tr('No child pages yet.')}</div>
      ) : needle ? (
        matches.length ? (
          <ul>
            {matches.slice(0, 50).map((k) => (
              <li key={k.id}>
                <Link to={`/pages/${k.id}`}>{k.title}</Link>
              </li>
            ))}
          </ul>
        ) : (
          <div className="faint small">{tr('No page matches.')}</div>
        )
      ) : (
        render(pageId, 0)
      )}
    </NodeViewWrapper>
  )
}

export const ChildPages = Node.create<{ pageId: string }>({
  name: 'childPages',
  group: 'block',
  atom: true,
  addOptions() {
    return { pageId: '' }
  },
  addAttributes() {
    return { depth: { default: null }, sort: { default: null }, reverse: { default: null }, style: { default: null }, limit: { default: null }, search: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="childPages"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'childPages' })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(ChildPagesView)
  },
})

/** How many pages deep includes go (a page including one that includes another …). */
const MAX_INCLUDE_DEPTH = 4

/** The excerpt to show: the one named `which`, else the first; null when the page has none. */
function findExcerpt(doc: PmNode, which: true | string): PmNode | null {
  const all: PmNode[] = []
  const walk = (n: PmNode) => {
    if (n.type === 'excerpt') all.push(n)
    else n.content?.forEach(walk)
  }
  walk(doc)
  const hit = (typeof which === 'string' && all.find((e) => (e.attrs?.name as string | undefined)?.toLowerCase() === which.toLowerCase())) || all[0]
  return hit ? { type: 'doc', content: hit.content ?? [] } : null
}

/** The first paragraph with text: what stands in for an excerpt on pages that don't mark one. */
function firstParagraph(doc: PmNode): PmNode | null {
  const hasText = (n: PmNode): boolean => !!n.text?.trim() || !!n.content?.some(hasText)
  const p = doc.content?.find((n) => n.type === 'paragraph' && hasText(n))
  return p ? { type: 'doc', content: [p] } : null
}

/** Content shown inside another page: the other page's comments stay on that page. */
function withoutComments(n: PmNode): PmNode {
  return { ...n, marks: n.marks?.filter((m) => m.type !== 'comment'), content: n.content?.map(withoutComments) }
}

/** Another page's content, read-only, with the same blocks and macros as the page itself. */
function IncludedContent({ pageId, doc, chain }: { pageId: string; doc: PmNode; chain: string[] }) {
  const json = JSON.stringify(doc)
  const editor = useEditor(
    {
      editable: false,
      extensions: contentExtensions(pageId, { chain, readOnly: true }),
      content: JSON.parse(json),
      enableContentCheck: true,
      onContentError: () => {},
      editorProps: { attributes: { class: 'included-content', 'aria-label': tr('Included content') } },
    },
    [pageId, chain.join('/')],
  )
  useEffect(() => {
    if (editor && !editor.isDestroyed && JSON.stringify(editor.getJSON()) !== json) editor.commands.setContent(JSON.parse(json), { emitUpdate: false })
  }, [editor, json])
  // the page around is an editor too: its drag handle and block links are for its own blocks,
  // not for the paragraphs of the included page
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const stop = (e: Event) => e.stopPropagation()
    el.addEventListener('mousemove', stop)
    return () => el.removeEventListener('mousemove', stop)
  }, [])
  return (
    <div ref={box}>
      <EditorContent editor={editor} />
    </div>
  )
}

interface IncludeHit {
  pageId: string
  title: string
  spaceName: string
}

/** Choosing the page to include, by title. */
function IncludePicker({ onPick }: { onPick: (hit: IncludeHit) => void }) {
  const [q, setQ] = useState('')
  const term = q.trim()
  const hits = useQuery({ queryKey: ['include-search', term], queryFn: () => api.get<IncludeHit[]>(`/search?q=${encodeURIComponent(term)}`), enabled: term.length >= 2 })
  return (
    <div className="include-picker">
      <input className="input input-sm" autoFocus placeholder={tr('Find the page to include')} aria-label={tr('Find the page to include')} value={q} onChange={(e) => setQ(e.target.value)} />
      {(hits.data?.length ?? 0) > 0 && (
        <ul className="include-hits">
          {hits.data!.slice(0, 8).map((h) => (
            <li key={h.pageId}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(h)}>
                <b>{h.title}</b> <span className="faint small">{h.spaceName}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function IncludeView({ node, editor, extension, updateAttributes }: ReactNodeViewProps) {
  const editable = useEditable(editor)
  const pageId = node.attrs.pageId as string | null
  const excerpt = node.attrs.excerpt as boolean | string | null
  const nopanel = !!node.attrs.nopanel
  // the pages around this content, outermost first (this page last)
  const chain = (extension.options.chain as string[]) ?? []
  const looped = !!pageId && (chain.includes(pageId) || chain.length >= MAX_INCLUDE_DEPTH)
  const [picking, setPicking] = useState(false)
  const q = useQuery({ queryKey: ['page', pageId], queryFn: () => api.get<Page>(`/pages/${pageId}`), enabled: !!pageId && !looped, retry: false })
  let body: PmNode | null = null
  let note: string | null = null
  if (q.data) {
    if (excerpt) {
      body = findExcerpt(q.data.content, excerpt === true || excerpt === 'true' ? true : String(excerpt))
      if (!body) {
        body = firstParagraph(q.data.content)
        if (editable) note = tr('That page marks no excerpt: its first paragraph stands in.')
      }
    } else {
      body = q.data.content
    }
  }
  const title = q.data?.title ?? (node.attrs.title as string)
  const showLabel = editable || !nopanel
  return (
    <NodeViewWrapper className={showLabel ? 'block-card include-block' : 'include-block include-plain'} contentEditable={false}>
      {showLabel && (
        <div className="block-label row">
          <FileText size={13} /> {excerpt ? tr('Excerpt from') : tr('Included page')}{' '}
          {pageId ? <Link to={`/pages/${pageId}`}>{title}</Link> : <span>{title || tr('(no page chosen)')}</span>}
          {editable && (
            <span className="include-tools">
              {pageId && (
                <select className="input input-sm" aria-label={tr('What to include')} value={excerpt ? 'excerpt' : 'page'} onChange={(e) => updateAttributes({ excerpt: e.target.value === 'excerpt' ? true : null })}>
                  <option value="page">{tr('Whole page')}</option>
                  <option value="excerpt">{tr('Excerpt only')}</option>
                </select>
              )}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicking((v) => !v)}>{pageId ? tr('Change page') : tr('Choose page')}</button>
            </span>
          )}
        </div>
      )}
      {editable && (picking || !pageId) && (
        <IncludePicker onPick={(h) => { updateAttributes({ pageId: h.pageId, title: h.title, href: null }); setPicking(false) }} />
      )}
      {looped ? (
        <div className="faint small">{tr('This page is already shown above, so it isn’t included again.')}</div>
      ) : q.isLoading ? (
        <Spinner />
      ) : q.isError ? (
        <div className="faint small">{tr('Page not available.')}</div>
      ) : body && pageId ? (
        <>
          {note && <div className="faint small">{note}</div>}
          <IncludedContent pageId={pageId} doc={withoutComments(body)} chain={[...chain, pageId]} />
        </>
      ) : excerpt && q.data ? (
        <div className="faint small">{tr('That page has no text to show here yet.')}</div>
      ) : null}
    </NodeViewWrapper>
  )
}

export const Include = Node.create<{ chain: string[] }>({
  name: 'include',
  group: 'block',
  atom: true,
  addOptions() {
    return { chain: [] }
  },
  addAttributes() {
    return { pageId: { default: null }, href: { default: null }, title: { default: '' }, excerpt: { default: null }, nopanel: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="include"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'include' })]
  },
  addNodeView() {
    return ReactNodeViewRenderer(IncludeView)
  },
})

function ExcerptView({ node, editor, updateAttributes }: ReactNodeViewProps) {
  const editable = useEditable(editor)
  const name = (node.attrs.name as string | null) ?? ''
  const hidden = !!node.attrs.hidden
  if (!editable) {
    // readers see the text as part of the page (or not at all when it's only for other pages)
    return (
      <NodeViewWrapper className="excerpt-block" style={hidden ? { display: 'none' } : undefined}>
        <NodeViewContent />
      </NodeViewWrapper>
    )
  }
  return (
    <NodeViewWrapper className="excerpt-block excerpt-editing">
      <div className="block-label row" contentEditable={false}>
        <Scissors size={13} /> {name ? tr('Excerpt “{name}”', { name }) : tr('Excerpt')}
        <span className="include-tools">
          <label className="small row" style={{ gap: 4 }}>
            <input type="checkbox" checked={hidden} onChange={(e) => updateAttributes({ hidden: e.target.checked || null })} />
            {tr('Only where it’s included')}
          </label>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { const n = window.prompt(tr('Name of this excerpt (for pages with more than one)'), name); if (n !== null) updateAttributes({ name: n.trim() || null }) }}>{tr('Name')}</button>
        </span>
      </div>
      <NodeViewContent />
    </NodeViewWrapper>
  )
}

/** A part of the page other pages can include on its own (Confluence's excerpt). */
export const Excerpt = Node.create({
  name: 'excerpt',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { name: { default: null }, hidden: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="excerpt"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'excerpt' }), 0]
  },
  addNodeView() {
    return ReactNodeViewRenderer(ExcerptView)
  },
})

interface IssueInfo {
  tracker: 'github' | 'gitlab' | 'jira'
  key: string
  url: string | null
  title: string | null
  kind: string | null
  status: string | null
  color: string | null
  error?: string
}

/** An issue in GitHub, GitLab or Jira: key, title and live status. */
function IssueView({ node, editor }: ReactNodeViewProps) {
  const key = (node.attrs.key as string) || ''
  const ref = (node.attrs.url as string | null) || key
  const q = useQuery({
    queryKey: ['issue', ref],
    queryFn: () => api.get<IssueInfo>(`/unfurl/issue?ref=${encodeURIComponent(ref)}`),
    enabled: !!ref,
    staleTime: 5 * 60_000,
    retry: false,
  })
  const info = q.data
  const href = info?.url ?? (node.attrs.url as string | null)
  const closed = info?.color === 'purple' || info?.color === 'red' || (info?.tracker === 'jira' && info?.color === 'green')
  const Icon = info?.kind === 'pull request' || info?.kind === 'merge request' ? GitPullRequest : closed ? CircleCheck : CircleDot
  const label = (
    <>
      <Icon size={13} aria-hidden />
      <span className="issue-key">{info?.key ?? key}</span>
      {info?.title && <span className="issue-title">{info.title}</span>}
      {info?.status && <span className="status-lozenge" data-color={info.color ?? 'grey'}>{info.status}</span>}
    </>
  )
  const tip = [info?.kind, info?.title, info?.status].filter(Boolean).join(' · ') || key
  // while editing a click selects the chip; Ctrl/Cmd+click opens it (like links)
  const onClick = (e: React.MouseEvent) => {
    if (editor.isEditable && !(e.metaKey || e.ctrlKey)) e.preventDefault()
  }
  return (
    <NodeViewWrapper as="span" className="issue-chip" title={tip}>
      {href ? <a className="issue-link" href={href} target="_blank" rel="noopener noreferrer" onClick={onClick}>{label}</a> : <span>{label}</span>}
    </NodeViewWrapper>
  )
}

/** Inline link to an issue (`tracker`, `key`, `url`); Confluence's Jira macro becomes one. */
export const Issue = Node.create({
  name: 'issue',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { tracker: { default: null }, key: { default: '' }, url: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'span[data-type="issue"]' }]
  },
  renderHTML({ HTMLAttributes, node }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'issue' }), node.attrs.key as string]
  },
  renderText({ node }) {
    return (node.attrs.key as string) || ''
  },
  addNodeView() {
    return ReactNodeViewRenderer(IssueView)
  },
})

/**
 * What an issue link looks like: the tracker and the key it shows before the lookup answers.
 * `pasted`: only unmistakable addresses (github.com, GitLab's `/-/issues/`, Jira's `/browse/`),
 * not every site with an `/issues/` path.
 */
export function issueRef(text: string, pasted = false): { tracker: string; key: string; url: string | null } | null {
  const s = text.trim()
  if (/^[A-Z][A-Z0-9_]{1,29}-\d{1,9}$/.test(s)) return pasted ? null : { tracker: 'jira', key: s, url: null }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (!/^https?:$/.test(u.protocol)) return null
  const parts = u.pathname.split('/').filter(Boolean)
  const gh = parts.length >= 4 && ['issues', 'pull', 'pulls'].includes(parts[2]) && /^\d+$/.test(parts[3])
  if (gh && u.hostname === 'github.com') return { tracker: 'github', key: `${parts[0]}/${parts[1]}#${parts[3]}`, url: s }
  const dash = parts.indexOf('-')
  if (dash >= 2 && ['issues', 'merge_requests', 'work_items'].includes(parts[dash + 1]) && /^\d+$/.test(parts[dash + 2] ?? '')) {
    const mr = parts[dash + 1] === 'merge_requests'
    return { tracker: 'gitlab', key: `${parts.slice(0, dash).join('/')}${mr ? '!' : '#'}${parts[dash + 2]}`, url: s }
  }
  const browse = parts.indexOf('browse')
  if (browse >= 0 && /^[A-Z][A-Z0-9_]{1,29}-\d{1,9}$/.test(parts[browse + 1] ?? '')) return { tracker: 'jira', key: parts[browse + 1], url: s }
  // GitHub Enterprise and other hosts: the server decides whether it knows them
  if (gh && !pasted) return { tracker: 'github', key: `${parts[0]}/${parts[1]}#${parts[3]}`, url: s }
  return null
}

export const Anchor = Node.create({
  name: 'anchor',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes() {
    return { name: { default: '' } }
  },
  parseHTML() {
    return [{ tag: 'a[data-type="anchor"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['a', { 'data-type': 'anchor', id: slugify(HTMLAttributes.name || ''), class: 'anchor-dot', title: tr('Anchor: {name}', { name: HTMLAttributes.name }) }]
  },
})

export const Columns = Node.create({
  name: 'columns',
  group: 'block',
  content: 'column+',
  addAttributes() {
    // Confluence's section types: two_equal, two_left_sidebar, two_right_sidebar, three_equal,
    // three_with_sidebars (null: equal columns)
    return {
      layout: {
        default: null,
        parseHTML: (el: HTMLElement) => el.getAttribute('data-layout'),
        renderHTML: (attrs: Record<string, unknown>) => (attrs.layout ? { 'data-layout': attrs.layout } : {}),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="columns"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'columns', class: 'columns' }), 0]
  },
})

export const Column = Node.create({
  name: 'column',
  content: 'block+',
  isolating: true,
  parseHTML() {
    return [{ tag: 'div[data-type="column"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-type': 'column', class: 'column' }), 0]
  },
})

export const DecisionList = Node.create({
  name: 'decisionList',
  group: 'block',
  content: 'decisionItem+',
  parseHTML() {
    return [{ tag: 'ul[data-type="decisionList"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['ul', mergeAttributes(HTMLAttributes, { 'data-type': 'decisionList', class: 'decision-list' }), 0]
  },
})

export const DecisionItem = Node.create({
  name: 'decisionItem',
  content: 'block+',
  defining: true,
  addAttributes() {
    return { state: { default: 'DECIDED' } }
  },
  addKeyboardShortcuts() {
    // Enter starts the next decision; on an empty one it leaves the list
    return { Enter: () => this.editor.commands.splitListItem(this.name) }
  },
  parseHTML() {
    return [{ tag: 'li[data-type="decisionItem"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['li', mergeAttributes(HTMLAttributes, { 'data-type': 'decisionItem' }), ['div', 0]]
  },
})

function MacroView({ node, extension, editor, updateAttributes }: ReactNodeViewProps) {
  const params = (node.attrs.params as Record<string, string> | null) ?? {}
  const name = node.attrs.name as string
  // pages turn editable after their first sync: follow that
  const editable = useEditable(editor)
  if (LIVE_MACROS.has(name)) {
    return (
      <NodeViewWrapper className="block-card live-macro" contentEditable={false} data-macro={name}>
        <LiveMacro id={(node.attrs.blockId as string | null) ?? undefined} name={name} params={params} pageId={extension.options.pageId as string} onParams={editable ? (p) => updateAttributes({ params: p }) : undefined} />
        {/* an imported macro's fallback text stays in the page, behind the live view */}
        {node.content.size > 0 && <NodeViewContent style={{ display: 'none' }} />}
      </NodeViewWrapper>
    )
  }
  const entries = Object.entries(params).filter(([, v]) => v)
  return (
    <NodeViewWrapper className="macro-box">
      <div className="block-label" contentEditable={false}>
        <Puzzle size={13} />{' '}{tr('Confluence macro: {name}', { name: node.attrs.name as string })}
        {entries.length > 0 && (
          <span className="faint" style={{ textTransform: 'none', fontWeight: 400 }}>
            {' '}
            ({entries.slice(0, 4).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join(', ')})
          </span>
        )}
      </div>
      {node.attrs.bodyText ? (
        <pre contentEditable={false} style={{ fontSize: 12, maxHeight: 200, overflow: 'auto' }}>
          {node.attrs.bodyText as string}
        </pre>
      ) : null}
      <NodeViewContent />
    </NodeViewWrapper>
  )
}

export const Macro = Node.create<{ pageId: string }>({
  name: 'macro',
  group: 'block',
  content: 'block*',
  addOptions() {
    return { pageId: '' }
  },
  addAttributes() {
    return { name: { default: 'macro' }, params: { default: null }, bodyText: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'div[data-type="macro"]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ 'data-type': 'macro', 'data-name': HTMLAttributes.name }), 0]
  },
  addNodeView() {
    return ReactNodeViewRenderer(MacroView)
  },
})

/** Anchors written into the document by older versions and the Confluence importer. */
export const CommentMark = Mark.create({
  name: 'comment',
  inclusive: false,
  excludes: '',
  addAttributes() {
    return { commentId: { default: null } }
  },
  parseHTML() {
    return [{ tag: 'span[data-comment-id]', getAttrs: (el) => ({ commentId: (el as HTMLElement).getAttribute('data-comment-id') }) }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', { 'data-comment-id': HTMLAttributes.commentId }, 0]
  },
})
