// Live rendering of Confluence's dynamic macros (imported as `macro` nodes): content by label,
// recently updated, page properties report, task report, attachments and page tree. Other
// macros keep the placeholder view.

import { t as tr } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, ArrowUpDown, CalendarRange, CheckSquare, ChevronRight, CircleDot, Clock, Columns3, Download, ExternalLink, Eye, EyeOff, FilePlus2, FileText, GripVertical, List, ListFilter, ListTree, Milestone, MoreHorizontal, Paperclip, Plus, Puzzle, Search, SlidersHorizontal, Table2, Tag, Trash2, X } from 'lucide-react'
import TemplatePicker from '../components/TemplatePicker'
import { useToast } from '../ui'
import { api, formatBytes, formatDate, formatDateOnly, type Attachment, type Page, type PageProperty } from '../api'
import { PropertyValue } from '../components/PageProperties'
import { LineIcon, parseSymbol } from '../icons'
import { TableScrollbar } from './TableScrollbar'

type Params = Record<string, string>

interface ReportPage {
  id: string
  title: string
  kind: string
  icon?: string | null
  spaceKey: string
  spaceName: string
  updatedAt: string
  updatedByName: string | null
  labels: string[]
}

export const LIVE_MACROS = new Set(['contentbylabel', 'recently-updated', 'detailssummary', 'content-report-table', 'tasks-report-macro', 'decisionreport', 'attachments', 'pagetree', 'livesearch', 'create-from-template', 'jira', 'jiraissues', 'roadmap'])

const csv = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)

/** Labels and spaces from classic parameters or a Cloud CQL query. */
export function querySpec(params: Params, currentSpace: string | undefined) {
  const cql = params.cql ?? ''
  const labels = new Set<string>([...csv(params.labels), ...csv(params.label)].map((l) => l.toLowerCase()))
  for (const m of cql.matchAll(/label\s*(?:=|in)\s*(?:\(([^)]*)\)|"([^"]*)"|'([^']*)'|([\w.-]+))/gi)) {
    csv(m[1] ?? m[2] ?? m[3] ?? m[4]).forEach((l) => labels.add(l.toLowerCase()))
  }
  let spaces = csv(params.spaces ?? params.space ?? params.spaceKey)
  for (const m of cql.matchAll(/space\s*(?:=|in)\s*(?:\(([^)]*)\)|"([^"]*)"|'([^']*)'|([\w.()-]+))/gi)) {
    spaces.push(...csv(m[1] ?? m[2] ?? m[3] ?? m[4]))
  }
  spaces = spaces.map((s) => (s === '@self' || /currentSpace\(\)/i.test(s) ? currentSpace ?? '' : s)).filter((s) => s && s !== '@all' && s !== '@global' && s !== '@personal')
  const all = (params.operator ?? '').toUpperCase() === 'AND' || /label\s*=.*\band\b.*label\s*=/i.test(cql)
  return { labels: [...labels], spaces: [...new Set(spaces.map((s) => s.toUpperCase()))], all }
}

function qs(o: Record<string, string | number | undefined>) {
  return Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&')
}

function Header({ icon, title, detail }: { icon: React.ReactNode; title: string; detail?: string }) {
  return (
    <div className="block-label">
      {icon} {title}
      {detail && <span className="faint" style={{ textTransform: 'none', fontWeight: 400 }}> · {detail}</span>}
    </div>
  )
}

function Empty({ q, text }: { q: { isLoading: boolean; error: unknown }; text: string }) {
  if (q.isLoading) return <div className="spinner" />
  if (q.error) return <div className="faint small">{tr('Could not load:')}{' '}{q.error instanceof Error ? q.error.message : tr('error')}</div>
  return <div className="faint small">{text}</div>
}

function PageList({ params, page, mode }: { params: Params; page: Page | undefined; mode: 'label' | 'recent' }) {
  const spec = querySpec(params, page?.spaceKey)
  // recently-updated defaults to the current space; contentbylabel to all spaces
  const spaces = spec.spaces.length ? spec.spaces : mode === 'recent' && !(params.spaces ?? '').includes('@all') && page ? [page.spaceKey] : []
  const max = Number(params.max ?? params.maxResults ?? (mode === 'recent' ? 15 : 20)) || 20
  const sort = mode === 'recent' ? 'updated' : params.sort === 'title' || !params.sort ? 'title' : params.sort === 'creation' ? 'created' : 'updated'
  // a CQL query is run as such on the server; its labels and spaces are the fallback
  const cql = (params.cql ?? '').trim()
  const enabled = mode === 'recent' || spec.labels.length > 0 || !!cql
  const q = useQuery({
    queryKey: ['report-pages', mode, spec.labels, spaces, spec.all, sort, max, cql],
    queryFn: () =>
      api.get<ReportPage[]>(
        `/reports/pages?${qs({ labels: spec.labels.join(','), spaces: spaces.join(','), operator: spec.all ? 'all' : undefined, sort, max, cql: cql || undefined, space: page?.spaceKey })}`,
      ),
    enabled,
  })
  let rows = (q.data ?? []).filter((r) => r.id !== page?.id || mode === 'recent')
  if (params.reverse === 'true') rows = [...rows].reverse()
  const showLabels = params.showLabels !== 'false' && mode === 'label'
  const showSpace = params.showSpace !== 'false' && spaces.length !== 1
  return (
    <>
      <Header
        icon={mode === 'recent' ? <Clock size={13} /> : <Tag size={13} />}
        title={mode === 'recent' ? tr('Recently updated') : tr('Content by label')}
        detail={cql ? cql : [spec.labels.length ? `labels: ${spec.labels.join(spec.all ? ' and ' : ', ')}` : '', spaces.length ? `in ${spaces.join(', ')}` : ''].filter(Boolean).join(' ')}
      />
      {!enabled ? (
        <div className="faint small">{tr('No labels in this macro.')}</div>
      ) : rows.length === 0 ? (
        <Empty q={q} text={tr('No pages found.')} />
      ) : (
        <ul className="macro-list">
          {rows.map((r) => (
            <li key={r.id}>
              <FileText size={14} className="faint" />
              <Link to={`/pages/${r.id}`}>{r.title}</Link>
              {showSpace && <span className="faint small">{r.spaceName}</span>}
              {mode === 'recent' && <span className="faint small">{tr('updated {date}', { date: formatDate(r.updatedAt) })}{r.updatedByName ? ' ' + tr('by {updatedByName}', { updatedByName: r.updatedByName }) + '' : ''}</span>}
              {showLabels && r.labels.length > 0 && (
                <span className="macro-labels">
                  {r.labels.map((l) => (
                    <Link key={l} to={`/labels/${encodeURIComponent(l)}`} className="label-chip">{l}</Link>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

interface ReportRow {
  page: ReportPage
  properties: Record<string, string>
  values?: Record<string, PageProperty>
  /** the reader may edit the page */
  canEdit?: boolean
}

/** A property by its name, in any case. */
const find = <T,>(m: Record<string, T> | undefined, col: string): T | undefined => (m ? m[col] ?? Object.entries(m).find(([k]) => k.toLowerCase() === col.toLowerCase())?.[1] : undefined)

const BOARD_COLORS = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']

const COLOR_NAMES: Record<string, string> = { gray: tr('Grey'), brown: tr('Brown'), orange: tr('Orange'), yellow: tr('Yellow'), green: tr('Green'), blue: tr('Blue'), purple: tr('Purple'), pink: tr('Pink'), red: tr('Red') }

/** Common states and the colour people expect, in the languages of the interface. */
const STATE_COLORS: [string, RegExp][] = [
  ['green', /^(done|completed?|closed|approved|finished|resolved|low|erledigt|fertig|abgeschlossen|geschlossen|genehmigt|gelöst|niedrig|terminée?|finie?|fermée?|approuvée?|résolue?|faible|bas(se)?)$/],
  ['blue', /^(in progress|doing|active|started|in review|in arbeit|in bearbeitung|aktiv|begonnen|in prüfung|en cours|actif|commencée?|en révision)$/],
  ['gray', /^(to[ -]?do|open|not started|backlog|new|planned|zu erledigen|offen|nicht begonnen|neu|geplant|à faire|ouverte?|non commencée?|nouveau|nouvelle|prévue?|planifiée?)$/],
  ['yellow', /^(medium|waiting|on hold|paused|mittel|wartet|wartend|pausiert|moyen(ne)?|en attente|en pause)$/],
  ['red', /^(blocked|overdue|failed|rejected|critical|high|blockiert|überfällig|fehlgeschlagen|abgelehnt|kritisch|hoch|bloquée?|en retard|échouée?|rejetée?|refusée?|critique|haute?|élevée?)$/],
]

/** Same value, same colour; common states get the colour people expect. */
function boardColor(v: string) {
  const s = v.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, '').trim()
  const state = STATE_COLORS.find(([, words]) => words.test(s))
  if (state) return state[0]
  let h = 0
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return BOARD_COLORS[1 + (h % (BOARD_COLORS.length - 1))]
}

function BoardTag({ text, color, dot }: { text: string; color?: string; dot?: boolean }) {
  return <span className="board-tag" data-color={color ?? boardColor(text)}>{dot && <i aria-hidden="true" />}{text}</span>
}

const parts = (text: string) => text.split(/,\s+/).map((p) => p.trim()).filter(Boolean)

const isMultiSelect = (rows: ReportRow[], col: string) => rows.some((r) => find(r.values, col)?.type === 'multiselect')

/** Does this property hold lists of labels: a multi-select, or text like `Ann, Ben`? */
function isList(rows: ReportRow[], col: string) {
  if (isMultiSelect(rows, col)) return true
  let several = false
  for (const r of rows) {
    const kind = find(r.values, col)?.type
    if (kind && kind !== 'text') return false
    const all = parts(find(r.properties, col) ?? '')
    if (all.some((p) => p.length > 60)) return false
    several ||= all.length > 1
  }
  return several
}

/** The colour of a property's value, if a board of the report sets one. */
type LabelColors = (property: string, value: string) => string | undefined

/** A property's value in a report: labels for select properties and lists. */
function ReportValue({ row, col, list, short, colors }: { row: ReportRow; col: string; list: boolean; short?: boolean; colors: LabelColors }) {
  const prop = find(row.values, col)
  const text = find(row.properties, col) ?? ''
  if (text && prop?.type === 'select') return <BoardTag text={text} color={colors(col, text)} />
  if (text && (list || (short && (!prop || prop.type === 'text') && parts(text).every((p) => p.length <= 32)))) return <>{parts(text).map((p, i) => <BoardTag key={i} text={p} color={colors(col, p)} />)}</>
  return prop && prop.value !== null ? <PropertyValue prop={prop} /> : <>{text}</>
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Property types whose value a board can set. */
const canHoldLabel = (type?: string) => type === 'select' || type === 'multiselect' || type === 'text'

/** How the parameters name the column of pages without a value. */
const NO_VALUE = '@none'

/** The columns a page is in: one, or one for each label of a list. */
function valuesOf(r: ReportRow, group: string, list: boolean) {
  const text = find(r.properties, group) ?? ''
  return list && text ? parts(text) : [text]
}

/** The board's columns: `first` (each may end in `:colour`), then the other values in use. */
function boardColumns(rows: ReportRow[], group: string, first: string[]) {
  const columns = first.map((f) => {
    const color = BOARD_COLORS.find((c) => f.toLowerCase().endsWith(`:${c}`))
    const name = color ? f.slice(0, -color.length - 1).trim() : f
    return same(name, NO_VALUE) ? { name: '', color: color ?? 'gray' } : { name, color: color ?? boardColor(name) }
  })
  const list = isList(rows, group)
  const values = rows.flatMap((r) => valuesOf(r, group, list))
  for (const v of [...new Set(values)].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b, undefined, { numeric: true }))) {
    if (!columns.some((c) => same(c.name, v))) columns.push({ name: v, color: v ? boardColor(v) : 'gray' })
  }
  return columns
}

/** Rows in the order of a property; pages without it come last. */
function sortRows(rows: ReportRow[], by: string, reverse: boolean) {
  if (!by) return rows
  const val = (r: ReportRow) => {
    const typed = find(r.values, by)
    return typed && (typed.type === 'date' || typed.type === 'number') && typed.value !== null ? String(typed.value) : find(r.properties, by) ?? ''
  }
  return [...rows].sort((a, b) => {
    const [x, y] = [val(a), val(b)]
    if (!x || !y) return Number(!x) - Number(!y)
    const order = Number(x) - Number(y)
    return (Number.isNaN(order) ? x.localeCompare(y, undefined, { numeric: true }) : order) * (reverse ? -1 : 1)
  })
}

/** A properties report as a board: a column for each value of the property `group`. Moving a
 *  card to another column gives its page that value. `first` orders the columns and can give
 *  them a colour (`Done:green`). */
function PropertiesBoard({ rows, group, first, hidden, hideEmpty, fields, colors, addUnder, onColumns, queryKey }: { rows: ReportRow[]; group: string; first: string[]; hidden: string[]; hideEmpty: boolean; fields: string[]; colors: LabelColors; addUnder?: Page; onColumns?: (columns: BoardColumn[]) => void; queryKey: unknown[] }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [over, setOver] = useState<string | null>(null)
  const [dragged, setDragged] = useState<{ id: string; from: string } | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const list = isList(rows, group)
  const isIn = (r: ReportRow, name: string) => valuesOf(r, group, list).some((v) => same(v, name))
  const lists = new Set(fields.filter((f) => isList(rows, f)))
  const columns = boardColumns(rows, group, first)
  const names = columns.map((c) => c.name)
  const [draggedCol, setDraggedCol] = useState<string | null>(null)
  const moveCol = (to: string) => {
    if (draggedCol !== null && draggedCol !== to) onColumns?.(placed(columns, names.indexOf(draggedCol), names.indexOf(to)))
  }
  const shown = columns.filter((c) => !hidden.some((h) => same(h, c.name || NO_VALUE)) && !(hideEmpty && !rows.some((r) => isIn(r, c.name))))
  // people, linked pages and values from a table in the page can't be set by moving a card,
  // nor those of a page the reader can't edit
  const movable = (r: ReportRow) => {
    if (!r.canEdit) return false
    const kind = find(r.values, group)?.type
    return canHoldLabel(kind) || (!kind && isIn(r, ''))
  }
  const move = async (id: string, from: string, to: string) => {
    const row = rows.find((r) => r.page.id === id)
    if (!row || !movable(row) || same(from, to)) return
    // in a list, only the label of the column the card comes from changes
    const value = list && to ? [...valuesOf(row, group, list).filter((v) => v && !same(v, from) && !same(v, to)), to].join(', ') : to || null
    const type = rows.map((r) => find(r.values, group)?.type).find(canHoldLabel) ?? 'select'
    try {
      const { properties } = await api.get<{ properties: PageProperty[] }>(`/pages/${id}/properties`)
      const next = properties.map((p) => ({ key: p.key, type: p.type, value: same(p.key, group) ? value : p.value }))
      if (!next.some((p) => same(p.key, group))) next.push({ key: group, type, value })
      await api.put(`/pages/${id}/properties`, { properties: next })
      qc.invalidateQueries({ queryKey: ['page', id] })
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    }
    await qc.invalidateQueries({ queryKey })
  }
  const add = async (title: string, value: string) => {
    setAdding(null)
    if (!title.trim() || !addUnder) return
    try {
      const { id } = await api.post<{ id: string }>('/pages', { spaceKey: addUnder.spaceKey, title: title.trim(), parentId: addUnder.id })
      const type = rows.map((r) => find(r.values, group)?.type).find(canHoldLabel) ?? 'select'
      await api.put(`/pages/${id}/properties`, { properties: [{ key: group, type, value: value || null }] })
      qc.invalidateQueries({ queryKey: ['tree'] })
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    }
    await qc.invalidateQueries({ queryKey })
  }
  // the browser's own scrollbar is below the longest column, often out of view
  const board = useRef<HTMLDivElement>(null)
  const checkWidth = useRef(() => {})
  useEffect(() => {
    const el = board.current!
    const bar = new TableScrollbar(el)
    checkWidth.current = () => bar.setActive(el.scrollWidth > el.clientWidth + 1)
    const size = new ResizeObserver(() => checkWidth.current())
    size.observe(el)
    return () => {
      size.disconnect()
      bar.destroy()
    }
  }, [])
  // columns come and go in a board of the same size
  useEffect(() => checkWidth.current())
  return (
    <div className="props-board" ref={board}>
      {shown.map(({ name, color }) => {
        const cards = rows.filter((r) => isIn(r, name))
        return (
          <section
            key={name}
            className="props-board-col"
            aria-label={name || tr('No value')}
            data-color={color}
            data-over={over === name || undefined}
            onDragOver={(e) => { if (dragged || draggedCol !== null) { e.preventDefault(); e.stopPropagation(); setOver(name) } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Element | null)) setOver(null) }}
            onDrop={(e) => { if (dragged || draggedCol !== null) { e.preventDefault(); e.stopPropagation(); if (dragged) void move(dragged.id, dragged.from, name); else moveCol(name) } setOver(null); setDragged(null); setDraggedCol(null) }}
          >
            <header
              draggable={!!onColumns}
              onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', name); setDraggedCol(name) }}
              onDragEnd={() => { setDraggedCol(null); setOver(null) }}
            ><BoardTag text={name || tr('No value')} color={color} dot /><span className="board-count">{cards.length}</span></header>
            {cards.map((r) => (
              <div
                key={r.page.id}
                className="props-board-card"
                draggable={movable(r)}
                onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', r.page.title); setDragged({ id: r.page.id, from: name }) }}
                onDragEnd={() => { setDragged(null); setOver(null) }}
              >
                <Link className="board-title" to={`/pages/${r.page.id}`} draggable={false}>
                  {parseSymbol(r.page.icon) ? <LineIcon group="symbols" name={parseSymbol(r.page.icon)!.name} size={15} /> : <FileText size={15} aria-hidden="true" />}
                  <span>{r.page.title}</span>
                </Link>
                {fields.filter((f) => !same(f, group) && find(r.properties, f)).map((f) => (
                  <div key={f} className="board-field" title={f} aria-label={`${f}: ${find(r.properties, f)}`} role="group"><ReportValue row={r} col={f} list={lists.has(f)} short colors={colors} /></div>
                ))}
                {movable(r) && (
                  <span className="board-move">
                    <MoreHorizontal size={15} aria-hidden="true" />
                    <select aria-label={tr('Move “{title}” to', { title: r.page.title })} title={tr('Move to')} value={name} onChange={(e) => void move(r.page.id, name, e.target.value)}>
                      {(names.includes('') ? names : [...names, '']).map((n) => <option key={n} value={n}>{n || tr('No value')}</option>)}
                    </select>
                  </span>
                )}
              </div>
            ))}
            {addUnder && name && (adding === name ? (
              <input
                className="input"
                autoFocus
                aria-label={tr('Title of the new page')}
                placeholder={tr('Title')}
                onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); void add(e.currentTarget.value, name) } else if (e.key === 'Escape') setAdding(null) }}
                onBlur={() => setAdding(null)}
              />
            ) : (
              <button className="board-add" onClick={() => setAdding(name)}><Plus size={14} aria-hidden="true" /> {tr('New page')}</button>
            ))}
          </section>
        )
      })}
    </div>
  )
}

/** What a view of a properties report sets; the rest (labels, spaces, parent) is shared by all. */
const VIEW_KEYS = ['headings', 'where', 'sortBy', 'reverseSort', 'group', 'groupValues', 'groupHidden', 'hideEmpty']

/** The views of a report. The first one is also in the plain parameters, for exports. */
function reportViews(params: Params): Params[] {
  try {
    const views: unknown = JSON.parse(params.views ?? '')
    if (Array.isArray(views) && views.length) {
      return views.map((v) => Object.fromEntries(Object.entries((v ?? {}) as object).filter(([k, x]) => (k === 'name' || VIEW_KEYS.includes(k)) && typeof x === 'string')) as Params)
    }
  } catch { /* one view, in the plain parameters */ }
  return [Object.fromEntries(Object.entries(params).filter(([k]) => VIEW_KEYS.includes(k)))]
}

function withViews(params: Params, views: Params[]): Params {
  const clean = views.map((v) => Object.fromEntries(Object.entries(v).filter(([, x]) => x)) as Params)
  const { name, ...first } = clean[0]
  const next = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'views' && !VIEW_KEYS.includes(k)))
  return { ...next, ...first, ...(clean.length > 1 || name ? { views: JSON.stringify(clean) } : {}) }
}

/** What decides which pages a report shows, in the parameters that the settings change: labels
 *  and spaces of an imported report can be in its CQL or in parameters with other names. */
function plainSource(params: Params): Params {
  const { cql: _cql, label: _label, space: _space, spaceKey: _spaceKey, ...rest } = params
  const { labels, spaces } = querySpec(params, '@self')
  return { ...rest, labels: labels.join(', '), spaces: spaces.map((s) => (s === '@SELF' ? '@self' : s)).join(', ') || '@all' }
}

const viewName = (v: Params) => v.name || (v.group ? tr('Board') : tr('Table'))

function PropertiesReport({ id, params, page, onParams }: { id?: string; params: Params; page: Page | undefined; onParams?: (p: Params) => void }) {
  const views = reportViews(params)
  // the reader's own choice of view, by name: others may add and move views
  const [active, setActive] = useState(() => (id && localStorage.getItem(`wc-view-${id}`)) || '')
  const at = Math.max(0, views.findIndex((v) => viewName(v) === active))
  const open = (name: string) => {
    setActive(name)
    if (id) localStorage.setItem(`wc-view-${id}`, name)
  }
  const view = views[at]
  const spec = querySpec(params, page?.spaceKey)
  const group = (view.group ?? '').trim()
  const max = Number(params.pageSize ?? params.max ?? params.maxResults ?? (group || views.length > 1 ? 500 : 100)) || 100
  const where = (view.where ?? '').trim()
  const parent = params.parent === '@self' ? page?.id : undefined
  const enabled = params.parent === '@self' ? !!parent : spec.labels.length > 0 || !!where || spec.spaces.length > 0
  const [menu, setMenu] = useState<'' | 'add' | 'settings'>('')
  const queryKey = ['report-props', spec.labels, spec.spaces, where, parent, max]
  const q = useQuery({
    queryKey,
    queryFn: () =>
      api.get<{ columns: string[]; rows: ReportRow[] }>(
        `/reports/properties?${qs({ labels: spec.labels.join(','), spaces: spec.spaces.join(','), where: where || undefined, parent, max, sort: 'title' })}`,
      ),
    enabled,
  })
  const headings = csv(view.headings)
  const columns = headings.length ? headings : (q.data?.columns ?? []).slice(0, 8)
  const lists = new Set((q.data?.rows ? columns : []).filter((c) => isList(q.data!.rows, c)))
  const rows = sortRows(q.data?.rows ?? [], (view.sortBy ?? '').trim(), view.reverseSort === 'true')
  const detail = [spec.labels.length ? `label: ${spec.labels.join(', ')}` : '', spec.spaces.length ? `in ${spec.spaces.join(', ')}` : '', where ? `where ${where}` : ''].filter(Boolean).join(' · ')
  const boards = views.filter((v) => v.group).map((v) => ({ group: v.group, columns: boardColumns([], v.group, csv(v.groupValues)) }))
  const colors: LabelColors = (property, value) => boards.filter((b) => same(b.group, property)).flatMap((b) => b.columns).find((c) => same(c.name, value))?.color
  const saveViews = (next: Params[]) => onParams?.(withViews(params, next))
  const freeName = (name: string, others: Params[]) => {
    let free = name
    for (let n = 2; others.some((v) => viewName(v) === free); n++) free = `${name} ${n}`
    return free
  }
  const change = (patch: Params) => {
    const next = { ...view, ...patch }
    if (patch.name) next.name = freeName(patch.name, views.filter((_, i) => i !== at))
    saveViews(views.map((v, i) => (i === at ? next : v)))
    open(viewName(next))
  }
  const add = (board: boolean) => {
    const by = (q.data?.columns ?? []).find((c) => q.data?.rows.some((r) => find(r.values, c)?.type === 'select')) ?? q.data?.columns[0] ?? ''
    const name = freeName(board ? tr('Board') : tr('Table'), views)
    saveViews([...views, board ? { name, group: by } : { name }])
    open(name)
    setMenu('')
  }
  const tabs = useReorder(views, (next, to) => { saveViews(next); open(viewName(next[to])) })
  const plain = views.length === 1 && !group && !view.name
  return (
    <>
      <div className="row view-bar">
        {plain ? (
          <Header icon={<Table2 size={13} />} title={tr('Page properties report')} detail={detail || undefined} />
        ) : (
          <div className="view-tabs" role="tablist" aria-label={tr('Views')}>
            {views.map((v, i) => (
              <span
                key={i}
                role="tab"
                tabIndex={i === at ? 0 : -1}
                aria-selected={i === at}
                className="view-tab"
                onClick={() => open(viewName(v))}
                onKeyDown={(e) => {
                  const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
                  if (!by) return
                  e.preventDefault()
                  const to = (i + by + views.length) % views.length
                  if (e.altKey && onParams) {
                    saveViews(placed(views, i, to))
                    return
                  }
                  open(viewName(views[to]))
                  ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
                }}
                {...(onParams ? tabs(i) : {})}
              >
                {v.group ? <Columns3 size={14} aria-hidden="true" /> : <Table2 size={14} aria-hidden="true" />}
                {viewName(v)}
              </span>
            ))}
          </div>
        )}
        {onParams && (
          <Popover open={menu === 'add'} onOpen={(o) => setMenu(o ? 'add' : '')} icon={<Plus size={14} />} title={tr('Add a view')} start>
            <button className="menu-item" onClick={() => add(false)}><Table2 size={15} /> {tr('Table')}</button>
            <button className="menu-item" onClick={() => add(true)}><Columns3 size={15} /> {tr('Board')}</button>
          </Popover>
        )}
        <span className="spacer" />
        {onParams && (
          <Popover open={menu === 'settings'} onOpen={(o) => setMenu(o ? 'settings' : '')} icon={<SlidersHorizontal size={14} />} title={tr('View settings')}>
            <ViewSettings
              key={at}
              view={view}
              source={plainSource(params)}
              known={q.data?.columns ?? []}
              rows={rows}
              onChange={change}
              onSource={(p) => onParams({ ...plainSource(params), ...p })}
              onRemove={views.length > 1 ? () => { saveViews(views.filter((_, i) => i !== at)); setMenu('') } : undefined}
            />
          </Popover>
        )}
      </div>
      {!enabled ? (
        <div className="faint small">{tr('No label, space or filter in this report.')}</div>
      ) : rows.length === 0 && !(group && view.groupValues && q.data) ? (
        <Empty q={q} text={spec.labels.length ? tr('No pages with page properties and this label.') : tr('No pages with matching properties.')} />
      ) : group ? (
        <PropertiesBoard
          rows={rows}
          group={group}
          first={csv(view.groupValues)}
          hidden={csv(view.groupHidden)}
          hideEmpty={view.hideEmpty === 'true'}
          fields={headings}
          colors={colors}
          addUnder={onParams && parent ? page : undefined}
          onColumns={onParams ? (c) => change({ groupValues: columnParam(c) }) : undefined}
          queryKey={queryKey}
        />
      ) : (
        <div className="macro-table-wrap">
          <table className="macro-table">
            <thead>
              <tr>
                <th>{params.firstcolumn || tr('Title')}</th>
                {columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.page.id}>
                  <td><Link to={`/pages/${r.page.id}`}>{r.page.title}</Link></td>
                  {columns.map((c) => <td key={c}><ReportValue row={r} col={c} list={lists.has(c)} colors={colors} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function placed<T>(list: T[], from: number, to: number) {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

/** Drag the items of a list to another place. Returns the properties for the item at `i`. */
function useReorder<T>(list: T[], onChange: (next: T[], to: number) => void) {
  const [from, setFrom] = useState<number | null>(null)
  const [to, setTo] = useState<number | null>(null)
  const end = () => { setFrom(null); setTo(null) }
  return (i: number) => ({
    draggable: true,
    'data-drop': from !== null && from !== i && to === i ? (i < from ? 'before' : 'after') : undefined,
    onDragStart: (e: React.DragEvent) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); setFrom(i) },
    onDragOver: (e: React.DragEvent) => { if (from !== null) { e.preventDefault(); e.stopPropagation(); setTo(i) } },
    onDrop: (e: React.DragEvent) => { if (from !== null) { e.preventDefault(); e.stopPropagation(); if (from !== i) onChange(placed(list, from, i), i) } end() },
    onDragEnd: end,
  })
}

/** A button with a panel below it; a click elsewhere or Escape closes it. */
function Popover({ open, onOpen, icon, title, start, children }: { open: boolean; onOpen: (open: boolean) => void; icon: React.ReactNode; title: string; start?: boolean; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const close = useRef(onOpen)
  close.current = onOpen
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) close.current(false) }
    // on the document: the focus is lost when the button that had it goes away
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      close.current(false)
      box.current?.querySelector('button')?.focus()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [open])
  return (
    <div className="view-pop" ref={box}>
      <button className="icon-btn" title={title} aria-expanded={open} onClick={() => onOpen(!open)}>{icon}</button>
      {open && <div className="dropdown menu view-menu" data-start={start || undefined} role="group" aria-label={title}>{children}</div>}
    </div>
  )
}

type BoardColumn = { name: string; color: string }
const columnParam = (columns: BoardColumn[]) => columns.map((c) => `${c.name || NO_VALUE}:${c.color}`).join(', ')

const CONDITION = /^(.+?)\s*(!=|<=|>=|=|~|<|>)\s*(.*)$/
const OPERATORS: Record<string, string> = { '=': tr('is'), '!=': tr('is not'), '~': tr('contains'), '<': '<', '>': '>', '<=': '≤', '>=': '≥' }

/** The settings of a view, as a menu: every change shows at once. */
function ViewSettings({ view, source, known, rows, onChange, onSource, onRemove }: { view: Params; source: Params; known: string[]; rows: ReportRow[]; onChange: (patch: Params) => void; onSource: (patch: Params) => void; onRemove?: () => void }) {
  const [panel, setPanel] = useState<'' | 'fields' | 'group' | 'filter' | 'sort' | 'source'>('')
  const [extra, setExtra] = useState('')
  const [cond, setCond] = useState({ key: '', op: '=', value: '' })
  const group = view.group ?? ''
  const chosen = csv(view.headings)
  const fields = [
    ...chosen.map((name) => ({ name, on: true })),
    ...known.filter((k) => !chosen.some((c) => same(c, k))).map((name, i) => ({ name, on: !chosen.length && !group && i < 8 })),
  ].filter((f) => !same(f.name, group))
  const saveFields = (next: typeof fields) => {
    const on = next.filter((f) => f.on)
    if (on.length || group) onChange({ headings: on.map((f) => f.name).join(', ') })
  }
  const columns = group ? boardColumns(rows, group, csv(view.groupValues)) : []
  const hidden = csv(view.groupHidden)
  const isHidden = (c: BoardColumn) => hidden.some((h) => same(h, c.name || NO_VALUE))
  const addColumn = () => {
    const name = extra.replace(/,/g, ' ').trim()
    if (name && !columns.some((c) => same(c.name, name))) onChange({ groupValues: columnParam([...columns, { name, color: boardColor(name) }]) })
    setExtra('')
  }
  const filters = (view.where ?? '').split(';').map((x) => x.trim()).filter(Boolean)
  const addFilter = () => {
    const value = cond.value.replace(/;/g, ' ').trim()
    if (!cond.key || !value) return
    onChange({ where: [...filters, `${cond.key} ${cond.op} ${value}`].join('; ') })
    setCond({ key: '', op: '=', value: '' })
  }
  const pick = (by: string) => onChange({ group: by, groupValues: '', groupHidden: '', hideEmpty: '' })
  const firstSelect = known.find((c) => rows.some((r) => find(r.values, c)?.type === 'select')) ?? known[0] ?? ''
  const field = useReorder(fields, saveFields)
  const column = useReorder(columns, (next) => onChange({ groupValues: columnParam(next) }))
  const options = (now: string) => [...new Set([...(now ? [now] : []), ...known])].map((k) => <option key={k} value={k}>{k}</option>)
  const row = (to: typeof panel, icon: React.ReactNode, label: string, value: string) => (
    <button className="menu-item" onClick={() => setPanel(to)}>{icon}<span className="spacer">{label}</span><span className="view-menu-value">{value}</span><ChevronRight size={14} className="faint" /></button>
  )
  const titles = { fields: tr('Properties'), group: tr('Group'), filter: tr('Filter'), sort: tr('Sort'), source: tr('Pages') }
  if (!panel) {
    return (
      <>
        <input key={viewName(view)} className="input view-name" aria-label={tr('Name of the view')} defaultValue={viewName(view)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }} onBlur={(e) => { const name = e.target.value.trim(); if (name && name !== viewName(view)) onChange({ name }) }} />
        <div className="view-layouts">
          <button aria-pressed={!group} onClick={() => group && pick('')}><Table2 size={18} />{tr('Table')}</button>
          <button aria-pressed={!!group} disabled={!group && !firstSelect} onClick={() => !group && pick(firstSelect)}><Columns3 size={18} />{tr('Board')}</button>
        </div>
        {row('fields', <List size={15} />, titles.fields, tr('{count} shown', { count: fields.filter((f) => f.on).length }))}
        {row('group', <Columns3 size={15} />, titles.group, group)}
        {row('filter', <ListFilter size={15} />, titles.filter, filters.length ? String(filters.length) : '')}
        {row('sort', <ArrowUpDown size={15} />, titles.sort, view.sortBy ?? '')}
        {row('source', <FileText size={15} />, titles.source, source.parent === '@self' ? tr('Below this page') : source.labels || (source.spaces === '@all' ? tr('All spaces') : ''))}
        {onRemove && <><div className="menu-sep" /><button className="menu-item" onClick={onRemove}><Trash2 size={15} /> {tr('Delete view')}</button></>}
      </>
    )
  }
  return (
    <>
      <button className="menu-item view-menu-back" onClick={() => setPanel('')}><ArrowLeft size={15} aria-label={tr('Back')} /> {titles[panel]}</button>
      {panel === 'fields' && fields.map((f, i) => (
        <PickRow key={f.name} name={f.name} on={f.on} onToggle={() => saveFields(fields.map((x) => (x === f ? { ...x, on: !x.on } : x)))} onMove={(d) => fields[i + d] && saveFields(placed(fields, i, i + d))} drag={field(i)}>{f.name}</PickRow>
      ))}
      {panel === 'group' && (
        <>
          <div className="view-menu-body">
            <select className="select" aria-label={tr('Group by')} value={group} onChange={(e) => pick(e.target.value)}>
              <option value="">{tr('Not grouped (table)')}</option>
              {options(group)}
            </select>
          </div>
          {columns.map((c, i) => (
            <PickRow
              key={c.name}
              name={c.name || tr('No value')}
              on={!isHidden(c)}
              onToggle={() => onChange({ groupHidden: (isHidden(c) ? hidden.filter((h) => !same(h, c.name || NO_VALUE)) : [...hidden, c.name || NO_VALUE]).join(', ') })}
              onMove={(d) => columns[i + d] && onChange({ groupValues: columnParam(placed(columns, i, i + d)) })}
              drag={column(i)}
            >
              <span className="board-swatch" data-color={c.color}>
                <select aria-label={tr('Colour of “{name}”', { name: c.name || tr('No value') })} value={c.color} onChange={(e) => onChange({ groupValues: columnParam(columns.map((x) => (x === c ? { ...x, color: e.target.value } : x))) })}>
                  {BOARD_COLORS.map((b) => <option key={b} value={b}>{COLOR_NAMES[b]}</option>)}
                </select>
              </span>
              {c.name || tr('No value')}
            </PickRow>
          ))}
          {group && (
            <div className="view-menu-body">
              <input className="input" value={extra} onChange={(e) => setExtra(e.target.value)} onBlur={addColumn} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addColumn() } }} aria-label={tr('Add a column')} placeholder={tr('Add a column')} />
              <label className="row small" style={{ gap: 6 }}>
                <input type="checkbox" checked={view.hideEmpty === 'true'} onChange={(e) => onChange({ hideEmpty: e.target.checked ? 'true' : '' })} />{' '}{tr('Hide empty columns')}</label>
            </div>
          )}
        </>
      )}
      {panel === 'filter' && (
        <>
          {filters.map((f, i) => {
            const m = CONDITION.exec(f)
            return (
              <div key={i} className="pick-row">
                <span className="pick-name">{m ? <>{m[1]} <span className="faint">{OPERATORS[m[2]]}</span> {m[3]}</> : f}</span>
                <button className="icon-btn" aria-label={tr('Remove the filter “{name}”', { name: f })} onClick={() => onChange({ where: filters.filter((_, x) => x !== i).join('; ') })}><X size={14} /></button>
              </div>
            )
          })}
          <div className="view-menu-body">
            <div className="row" style={{ gap: 6 }}>
              <select className="select" aria-label={tr('Property')} value={cond.key} onChange={(e) => setCond({ ...cond, key: e.target.value, op: isList(rows, e.target.value) && !isMultiSelect(rows, e.target.value) ? '~' : '=' })}>
                <option value="">{tr('Property')}</option>
                {options(cond.key)}
              </select>
              <select className="select" aria-label={tr('Condition')} value={cond.op} onChange={(e) => setCond({ ...cond, op: e.target.value })}>
                {Object.entries(OPERATORS).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
              </select>
            </div>
            <input className="input" list="view-filter-values" aria-label={tr('Value')} placeholder={tr('Value')} value={cond.value} onChange={(e) => setCond({ ...cond, value: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFilter() } }} />
            <datalist id="view-filter-values">{cond.key && [...new Set(rows.flatMap((r) => valuesOf(r, cond.key, isList(rows, cond.key))))].filter(Boolean).slice(0, 50).map((v) => <option key={v} value={v} />)}</datalist>
            <button className="btn btn-sm" disabled={!cond.key || !cond.value.trim()} onClick={addFilter}><Plus size={14} /> {tr('Add filter')}</button>
          </div>
        </>
      )}
      {panel === 'sort' && (
        <div className="view-menu-body">
          <select className="select" aria-label={tr('Sort by')} value={view.sortBy ?? ''} onChange={(e) => onChange({ sortBy: e.target.value, reverseSort: '' })}>
            <option value="">{tr('Title')}</option>
            {options(view.sortBy ?? '')}
          </select>
          {view.sortBy && (
            <select className="select" aria-label={tr('Order')} value={view.reverseSort ?? ''} onChange={(e) => onChange({ reverseSort: e.target.value })}>
              <option value="">{tr('Ascending')}</option>
              <option value="true">{tr('Descending')}</option>
            </select>
          )}
        </div>
      )}
      {panel === 'source' && (
        <div className="view-menu-body">
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={source.parent === '@self'} onChange={(e) => onSource({ parent: e.target.checked ? '@self' : '' })} />{' '}{tr('Only pages directly below this page')}</label>
          <label className="row small" style={{ gap: 6 }}>
            <input type="checkbox" checked={source.spaces === '@all'} onChange={(e) => onSource({ spaces: e.target.checked ? '@all' : '@self' })} />{' '}{tr('All spaces (not only this one)')}</label>
          <label className="small">{tr('Pages with these labels')}
            <input className="input" defaultValue={source.labels} placeholder={tr('project, active')} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }} onBlur={(e) => { if (e.target.value.trim() !== source.labels) onSource({ labels: e.target.value.trim() }) }} />
          </label>
        </div>
      )}
    </>
  )
}

/** A line of the view settings: show or hide it, drag it (or use the arrow keys) to move it. */
function PickRow({ name, on, onToggle, onMove, drag, children }: { name: string; on: boolean; onToggle: () => void; onMove: (by: number) => void; drag: object; children: React.ReactNode }) {
  return (
    <div className="pick-row" data-off={!on || undefined} {...drag}>
      <span className="pick-grip" role="button" tabIndex={0} aria-label={tr('Move “{name}”: arrow up or down', { name })} onKeyDown={(e) => { const by = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0; if (by) { e.preventDefault(); onMove(by) } }}><GripVertical size={14} /></span>
      <span className="pick-name">{children}</span>
      <button className="icon-btn" aria-pressed={on} aria-label={tr('Show “{name}”', { name })} onClick={onToggle}>{on ? <Eye size={15} /> : <EyeOff size={15} />}</button>
    </div>
  )
}

interface TaskRow {
  pageId: string
  idx: number
  text: string
  done: boolean
  due: string | null
  assigneeName: string | null
  pageTitle: string
}

function TasksReport({ params, page, onParams }: { params: Params; page: Page | undefined; onParams?: (p: Params) => void }) {
  const spec = querySpec(params, page?.spaceKey)
  const spaces = spec.spaces.length ? spec.spaces : page ? [page.spaceKey] : []
  const status = /^complete$/i.test(params.status ?? '') ? 'done' : /all/i.test(params.status ?? '') ? 'all' : 'open'
  const max = Number(params.pageSize ?? 20) || 20
  const assignees = params.assignees ?? params.assignee ?? ''
  const dueFrom = params.duedateFrom ?? ''
  const dueTo = params.duedateTo ?? ''
  const [editing, setEditing] = useState(false)
  const q = useQuery({
    queryKey: ['report-tasks', spaces, spec.labels, status, max, assignees, dueFrom, dueTo],
    queryFn: () =>
      api.get<TaskRow[]>(`/reports/tasks?${qs({ spaces: spaces.join(','), labels: spec.labels.join(','), status, max, assignees: assignees || undefined, dueFrom: dueFrom || undefined, dueTo: dueTo || undefined })}`),
  })
  const rows = q.data ?? []
  const detail = [
    status === 'open' ? 'open tasks' : status === 'done' ? 'completed tasks' : 'all tasks',
    /^(@?me|currentuser\(\))$/i.test(assignees) ? 'assigned to me' : assignees ? 'by assignee' : '',
    dueFrom || dueTo ? `due ${dueFrom ? `from ${dueFrom}` : ''}${dueFrom && dueTo ? ' ' : ''}${dueTo ? `until ${dueTo}` : ''}` : '',
    spaces.length ? `in ${spaces.join(', ')}` : '',
    spec.labels.length ? `labels: ${spec.labels.join(', ')}` : '',
  ].filter(Boolean).join(' ')
  return (
    <>
      <div className="row" style={{ gap: 6 }}>
        <Header icon={<CheckSquare size={13} />} title={tr('Task report')} detail={detail} />
        <span className="spacer" />
        {onParams && (
          <button className="icon-btn" title={tr('Filter tasks')} aria-expanded={editing} onClick={() => setEditing(!editing)}>
            <SlidersHorizontal size={14} />
          </button>
        )}
      </div>
      {editing && onParams && <TaskFilter params={params} status={status} onSave={(p) => { onParams(p); setEditing(false) }} />}
      {rows.length === 0 ? (
        <Empty q={q} text={tr('No tasks.')} />
      ) : (
        <div className="macro-table-wrap">
          <table className="macro-table">
            <thead>
              <tr><th style={{ width: 28 }} /><th>{tr('Task')}</th><th>{tr('Assignee')}</th><th>{tr('Due')}</th><th>{tr('Page')}</th></tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={`${t.pageId}-${t.idx}`}>
                  <td><input type="checkbox" checked={t.done} readOnly aria-label={t.done ? tr('done') : tr('open')} /></td>
                  <td>{t.text}</td>
                  <td>{t.assigneeName ?? <span className="faint">—</span>}</td>
                  <td>{t.due ?? ''}</td>
                  <td><Link to={`/pages/${t.pageId}`}>{t.pageTitle}</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

/** Editors pick which tasks a task report lists. */
function TaskFilter({ params, status, onSave }: { params: Params; status: string; onSave: (p: Params) => void }) {
  const [st, setSt] = useState(status)
  const [mine, setMine] = useState(/^(@?me|currentuser\(\))$/i.test(params.assignees ?? params.assignee ?? ''))
  const [from, setFrom] = useState(/^\d{4}-\d{2}-\d{2}$/.test(params.duedateFrom ?? '') ? params.duedateFrom! : '')
  const [to, setTo] = useState(/^\d{4}-\d{2}-\d{2}$/.test(params.duedateTo ?? '') ? params.duedateTo! : '')
  const [labels, setLabels] = useState(params.labels ?? params.label ?? '')
  const save = () => {
    const next: Params = { ...params, status: st === 'done' ? 'complete' : st === 'all' ? 'all' : 'incomplete', labels: labels.trim(), duedateFrom: from, duedateTo: to }
    if (mine) next.assignees = 'me'
    else if (/^(@?me|currentuser\(\))$/i.test(next.assignees ?? '')) delete next.assignees
    delete next.assignee
    delete next.label
    onSave(next)
  }
  return (
    <div className="report-filter">
      <label className="field">
        <span>{tr('Tasks')}</span>
        <select className="select" value={st} onChange={(e) => setSt(e.target.value)}>
          <option value="open">{tr('Open')}</option>
          <option value="done">{tr('Completed')}</option>
          <option value="all">{tr('All')}</option>
        </select>
      </label>
      <label className="row small" style={{ gap: 6 }}>
        <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />{' '}{tr('Only tasks assigned to the reader')}</label>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <label className="field"><span>{tr('Due from')}</span><input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="field"><span>{tr('Due until')}</span><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <label className="field">
        <span>{tr('Pages with these labels')}{' '}<span className="faint">{tr('(optional)')}</span></span>
        <input className="input" value={labels} onChange={(e) => setLabels(e.target.value)} placeholder={tr('sprint-12, team-a')} />
      </label>
      <div className="row"><button className="btn btn-primary btn-sm" onClick={save}>{tr('Apply')}</button></div>
    </div>
  )
}

interface DecisionRow {
  pageId: string
  pageTitle: string
  spaceKey: string
  text: string
  decided: boolean
  updatedAt: string
}

/** Decision log (`decisionreport`): the decisions recorded in a space's pages. */
function DecisionsReport({ params, page }: { params: Params; page: Page | undefined }) {
  const spec = querySpec(params, page?.spaceKey)
  const spaces = spec.spaces.length ? spec.spaces : page ? [page.spaceKey] : []
  const max = Number(params.max ?? params.maxResults ?? 30) || 30
  const q = useQuery({
    queryKey: ['report-decisions', spaces, spec.labels, max],
    queryFn: () => api.get<DecisionRow[]>(`/reports/decisions?${qs({ spaces: spaces.join(','), labels: spec.labels.join(','), max })}`),
    enabled: spaces.length > 0,
  })
  const rows = q.data ?? []
  return (
    <>
      <Header icon={<Milestone size={13} />} title={tr('Decision log')} detail={[spaces.length ? `in ${spaces.join(', ')}` : '', spec.labels.length ? `labels: ${spec.labels.join(', ')}` : ''].filter(Boolean).join(' ')} />
      {rows.length === 0 ? (
        <Empty q={q} text={tr('No decisions recorded yet. Add one with /decision on any page.')} />
      ) : (
        <div className="macro-table-wrap">
          <table className="macro-table">
            <thead>
              <tr><th>{tr('Decision')}</th><th>{tr('Page')}</th><th>{tr('Updated')}</th></tr>
            </thead>
            <tbody>
              {rows.map((d, i) => (
                <tr key={`${d.pageId}-${i}`}>
                  <td>{d.text}{!d.decided && <span className="badge badge-warning" style={{ marginLeft: 6 }}>{tr('open')}</span>}</td>
                  <td><Link to={`/pages/${d.pageId}`}>{d.pageTitle}</Link></td>
                  <td className="faint">{formatDate(d.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function globToRegex(glob: string) {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
}

function AttachmentsList({ params, pageId }: { params: Params; pageId: string }) {
  const q = useQuery({ queryKey: ['attachments', pageId], queryFn: () => api.get<Attachment[]>(`/pages/${pageId}/attachments`) })
  const patterns = csv(params.patterns).map(globToRegex)
  let rows = (q.data ?? []).filter((a) => !patterns.length || patterns.some((r) => r.test(a.filename)))
  const by = params.sortBy ?? 'date'
  rows = [...rows].sort((a, b) => (by === 'name' ? a.filename.localeCompare(b.filename) : by === 'size' ? b.size - a.size : b.createdAt.localeCompare(a.createdAt)))
  if ((params.sortOrder ?? '').toLowerCase() === 'ascending' && by !== 'name') rows.reverse()
  return (
    <>
      <Header icon={<Paperclip size={13} />} title={tr('Attachments')} detail={params.patterns ? params.patterns : undefined} />
      {rows.length === 0 ? (
        <Empty q={q} text={tr('No attachments on this page.')} />
      ) : (
        <ul className="macro-list">
          {rows.map((a) => (
            <li key={a.id}>
              <Paperclip size={14} className="faint" />
              <a href={`/api/attachments/${a.id}/content`} target="_blank" rel="noopener noreferrer">{a.filename}</a>
              <span className="faint small">{formatBytes(a.size)} · {formatDate(a.createdAt)}{a.createdByName ? ` · ${a.createdByName}` : ''}</span>
              <a className="icon-btn" title={tr('Download')} href={`/api/attachments/${a.id}/content`} download={a.filename}><Download size={14} /></a>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

interface TreeNode {
  id: string
  parentId: string | null
  title: string
}

function PageTree({ params, page }: { params: Params; page: Page | undefined }) {
  const q = useQuery({
    queryKey: ['tree', page?.spaceKey],
    queryFn: () => api.get<{ homePageId: string | null; nodes: TreeNode[] }>(`/spaces/${page!.spaceKey}/tree`),
    enabled: !!page,
  })
  const nodes = q.data?.nodes ?? []
  const byParent = new Map<string, TreeNode[]>()
  for (const n of nodes) byParent.set(n.parentId ?? '', [...(byParent.get(n.parentId ?? '') ?? []), n])
  const root = params.root ?? '@home'
  const rootId = root === '@self' ? page?.id : root === '@parent' ? page?.parentId ?? '' : root === '@home' || !root ? q.data?.homePageId ?? '' : nodes.find((n) => n.title.toLowerCase() === root.toLowerCase())?.id ?? ''
  const render = (parent: string, level: number): React.ReactNode => {
    const kids = byParent.get(parent)
    if (!kids?.length || level > 30) return null
    return (
      <ul>
        {kids.map((k) => (
          <li key={k.id}>
            <Link to={`/pages/${k.id}`} className={k.id === page?.id ? 'current' : undefined}>{k.title}</Link>
            {render(k.id, level + 1)}
          </li>
        ))}
      </ul>
    )
  }
  return (
    <>
      <Header icon={<ListTree size={13} />} title={tr('Page tree')} />
      {nodes.length === 0 ? <Empty q={q} text={tr('No pages.')} /> : <div className="macro-tree">{render(rootId ?? '', 0) ?? <div className="faint small">{tr('No child pages.')}</div>}</div>}
    </>
  )
}

/** Confluence's livesearch: a search box, limited to a space / label if the macro says so. */
function LiveSearch({ params, page }: { params: Params; page?: Page }) {
  const nav = useNavigate()
  const [q, setQ] = useState('')
  const space = params.spaceKey === '@self' ? page?.spaceKey : params.spaceKey
  const go = (e: React.FormEvent) => {
    e.preventDefault()
    const sp = new URLSearchParams({ q: q.trim() })
    if (space) sp.set('space', space)
    if (params.labels) sp.set('label', params.labels.split(',')[0].trim())
    nav(`/search?${sp}`)
  }
  return (
    <form className="macro-search" onSubmit={go} role="search">
      <Search size={15} />
      <input className="input" placeholder={params.placeholder || (space ? tr('Search {space}', { space }) : tr('Search the wiki'))} aria-label={tr('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
      <button type="submit" className="btn btn-sm">{tr('Search')}</button>
    </form>
  )
}

/** A button that creates a page below this one: from the template it names, or with the
 * Create dialog. */
function CreateFromTemplate({ params, page }: { params: Params; page?: Page }) {
  const nav = useNavigate()
  const qc = useQueryClient()
  const toast = useToast()
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!page) return null
  const create = async () => {
    if (!params.templateId) return setPicking(true)
    setBusy(true)
    try {
      const r = await api.post<{ id: string }>('/pages', { spaceKey: page.spaceKey, parentId: page.id, templateId: params.templateId, title: params.title || undefined, draft: true })
      qc.invalidateQueries({ queryKey: ['tree', page.spaceKey] })
      nav(`/pages/${r.id}?new=1`)
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('Could not create the page'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="macro-create">
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={create}>
        <FilePlus2 size={14} /> {params.buttonLabel || tr('Create a page')}
      </button>
      {picking && <TemplatePicker spaceKey={page.spaceKey} parentId={page.id} onClose={() => setPicking(false)} />}
    </div>
  )
}

interface JiraResult {
  columns: string[]
  issues: { key: string; url: string; cells: Record<string, string | null>; statusColor: string }[]
  searchUrl: string | null
  more: boolean
  total?: number | null
  error?: string
}

const JIRA_COLUMN_LABELS: Record<string, string> = {
  key: tr('Key'),
  summary: tr('Summary'),
  type: tr('Type'),
  issuetype: tr('Type'),
  created: tr('Created'),
  updated: tr('Updated'),
  due: tr('Due'),
  duedate: tr('Due'),
  assignee: tr('Assignee'),
  reporter: tr('Reporter'),
  priority: tr('Priority'),
  status: tr('Status'),
  resolution: tr('Resolution'),
}
const JIRA_DATES = new Set(['created', 'updated', 'due', 'duedate', 'resolved', 'resolutiondate'])

/** Confluence's Jira issues macro: the issues a JQL query finds, from the connected Jira. */
function JiraIssues({ params, onParams }: { params: Params; onParams?: (p: Params) => void }) {
  const jql = (params.jqlQuery ?? params.jql ?? '').trim()
  const max = Number(params.maximumIssues ?? 20) || 20
  const q = useQuery({
    queryKey: ['jira-search', jql, params.columns ?? '', max],
    queryFn: () => api.get<JiraResult>(`/unfurl/jira-search?${qs({ jql, columns: params.columns, max })}`),
    enabled: !!jql,
    staleTime: 5 * 60_000,
    retry: false,
  })
  const edit = () => {
    const next = window.prompt(tr('Jira query (JQL)'), jql)
    if (next !== null && next.trim()) onParams?.({ ...params, jqlQuery: next.trim() })
  }
  const d = q.data
  const columns = d?.columns ?? []
  return (
    <>
      <div className="block-label row">
        <CircleDot size={13} /> {tr('Jira issues')}
        {d?.searchUrl && (
          <a className="faint" style={{ textTransform: 'none', fontWeight: 400, marginInlineStart: 'auto' }} href={d.searchUrl} target="_blank" rel="noopener noreferrer">
            {tr('Open in Jira')} <ExternalLink size={11} />
          </a>
        )}
        {onParams && <button type="button" className="btn btn-ghost btn-sm" style={d?.searchUrl ? undefined : { marginInlineStart: 'auto' }} onClick={edit}>{tr('Edit query')}</button>}
      </div>
      {!jql ? (
        <div className="faint small">{tr('No query yet.')}</div>
      ) : q.isLoading ? (
        <div className="spinner" />
      ) : d?.error || q.error ? (
        <div className="faint small">
          <code className="jql">{jql}</code>
          <div>{d?.error === "Jira isn't connected" ? tr('Jira isn’t connected to this wiki, so the query can’t run here. An administrator connects it (WIKICRAFT_JIRA_URL).') : tr('Jira didn’t answer this query.')}</div>
        </div>
      ) : (d?.issues.length ?? 0) === 0 ? (
        <div className="faint small">{tr('No issues match this query.')}</div>
      ) : params.count === 'true' ? (
        <div>{d?.searchUrl ? <a href={d.searchUrl} target="_blank" rel="noopener noreferrer">{tr('{count} issues', { count: d?.total ?? d?.issues.length ?? 0 })}</a> : tr('{count} issues', { count: d?.total ?? d?.issues.length ?? 0 })}</div>
      ) : (
        <>
          <div className="macro-table-wrap jira-table-wrap">
            <table className="macro-table jira-table">
              <thead>
                <tr>{columns.map((c) => <th key={c}>{JIRA_COLUMN_LABELS[c] ?? c}</th>)}</tr>
              </thead>
              <tbody>
                {d!.issues.map((i) => (
                  <tr key={i.key}>
                    {columns.map((c) => {
                      if (c === 'key') return <td key={c} style={{ whiteSpace: 'nowrap' }}><a href={i.url} target="_blank" rel="noopener noreferrer">{i.key}</a></td>
                      const v = i.cells[c]
                      if (c === 'status' && v) return <td key={c}><span className="status-lozenge" data-color={i.statusColor}>{v}</span></td>
                      if (c === 'summary') return <td key={c} className="jira-summary-cell"><a href={i.url} target="_blank" rel="noopener noreferrer" className="jira-summary">{v}</a></td>
                      return <td key={c} className={JIRA_DATES.has(c) ? 'faint' : undefined}>{v ? (JIRA_DATES.has(c) ? formatDateOnly(v) : v) : ''}</td>
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {d!.more && <div className="faint small" style={{ marginTop: 6 }}>{tr('Showing the first {count}.', { count: d!.issues.length })}</div>}
        </>
      )}
    </>
  )
}

interface RoadmapBar {
  title?: string
  description?: string
  startDate: string
  duration: number
  rowIndex?: number
  pageLink?: { id?: string | number; title?: string }
}
interface RoadmapData {
  title?: string
  timeline?: { startDate?: string; endDate?: string; displayOption?: string }
  lanes?: { title?: string; color?: { lane?: string; bar?: string; text?: string }; bars?: RoadmapBar[] }[]
  markers?: { title?: string; markerDate: string }[]
}

/** Confluence keeps the roadmap as URL-encoded JSON in `source`. */
export function parseRoadmap(source: string | undefined): RoadmapData | null {
  if (!source?.trim()) return null
  try {
    const data = JSON.parse(decodeURIComponent(source.trim())) as RoadmapData
    return data && typeof data === 'object' && Array.isArray(data.lanes) ? data : null
  } catch {
    return null
  }
}

/** "2018-07-16 00:00:00" (Confluence's format) as a date. */
function roadmapDate(s: string | undefined): Date | null {
  if (!s) return null
  const d = new Date(s.trim().replace(' ', 'T'))
  return isNaN(d.getTime()) ? null : d
}

const hex = (c: string | undefined, fallback: string) => (c && /^#[0-9a-f]{3,8}$/i.test(c) ? c : fallback)
/** width of a month on the timeline */
const MONTH_PX = 96
const ROW_PX = 30
/** room for the lane's name above its bars */
const LANE_TOP = 22

/** The Roadmap Planner: lanes of bars over months, with milestones (read-only). */
function Roadmap({ params }: { params: Params }) {
  const data = parseRoadmap(params.source)
  if (!data) return <Header icon={<CalendarRange size={13} />} title={tr('Roadmap')} detail={tr('the roadmap’s data couldn’t be read')} />
  const bars = (data.lanes ?? []).flatMap((l) => l.bars ?? [])
  const dates = [roadmapDate(data.timeline?.startDate), ...bars.map((b) => roadmapDate(b.startDate))].filter((d): d is Date => !!d)
  const start = new Date(Math.min(...dates.map((d) => d.getTime())))
  const first = new Date(start.getFullYear(), start.getMonth(), 1)
  // fractional months since the first month shown
  const months = (d: Date) => (d.getFullYear() - first.getFullYear()) * 12 + d.getMonth() - first.getMonth() + (d.getDate() - 1) / new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  const weeks = data.timeline?.displayOption === 'WEEK'
  // bars' durations are months (weeks on a week timeline)
  const length = (b: RoadmapBar) => Math.max(0.1, Number(b.duration) || 1) / (weeks ? 4.345 : 1)
  const end = roadmapDate(data.timeline?.endDate)
  const span = Math.min(120, Math.max(3, Math.ceil(Math.max(end ? months(end) : 0, ...bars.map((b) => { const d = roadmapDate(b.startDate); return d ? months(d) + length(b) : 0 })))))
  const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' })
  const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'short' })
  const title = data.title ?? (params.title ? decodeURIComponent(params.title) : tr('Roadmap'))
  return (
    <>
      <Header icon={<CalendarRange size={13} />} title={title} />
      <div className="roadmap" style={{ ['--month' as string]: `${MONTH_PX}px` }}>
        <div className="roadmap-grid" style={{ width: span * MONTH_PX }}>
          <div className="roadmap-months">
            {Array.from({ length: span }, (_, i) => {
              const m = new Date(first.getFullYear(), first.getMonth() + i, 1)
              return <div key={i} className="roadmap-month">{m.getMonth() === 0 || i === 0 ? fmt.format(m) : monthLabel.format(m)}</div>
            })}
          </div>
          {(data.lanes ?? []).map((lane, li) => {
            const rows = Math.max(1, ...(lane.bars ?? []).map((b) => (b.rowIndex ?? 0) + 1))
            const laneColor = hex(lane.color?.lane, '#94a3b8')
            return (
              <div key={li} className="roadmap-lane" style={{ height: LANE_TOP + rows * ROW_PX + 6, borderInlineStartColor: laneColor }}>
                <div className="roadmap-lane-title" style={{ background: laneColor, color: hex(lane.color?.text, '#ffffff') }}>{lane.title}</div>
                {(lane.bars ?? []).map((b, bi) => {
                  const d = roadmapDate(b.startDate)
                  if (!d) return null
                  const until = new Date(d)
                  until.setDate(until.getDate() + Math.round(length(b) * 30.44))
                  const label = `${b.title ?? ''}: ${fmt.format(d)} – ${fmt.format(until)}`
                  const style = { left: months(d) * MONTH_PX, width: Math.max(18, length(b) * MONTH_PX - 3), top: LANE_TOP + (b.rowIndex ?? 0) * ROW_PX, background: hex(lane.color?.bar, '#cbd5e1'), color: hex(lane.color?.text, '#1f2937') }
                  const content = <span className="roadmap-bar-title">{b.title}</span>
                  const id = b.pageLink?.id
                  return id ? (
                    <a key={bi} className="roadmap-bar" style={style} title={[label, b.description].filter(Boolean).join('\n')} aria-label={label} href={`/pages/viewpage.action?pageId=${encodeURIComponent(String(id))}`}>{content}</a>
                  ) : (
                    <div key={bi} className="roadmap-bar" style={style} title={[label, b.description].filter(Boolean).join('\n')} aria-label={label} role="img">{content}</div>
                  )
                })}
              </div>
            )
          })}
          {(data.markers ?? []).map((m, i) => {
            const d = roadmapDate(m.markerDate)
            return d ? (
              <div key={i} className="roadmap-marker" style={{ left: months(d) * MONTH_PX }} title={`${m.title ?? ''} · ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(d)}`}>
                <span>{m.title}</span>
              </div>
            ) : null
          })}
        </div>
      </div>
    </>
  )
}

/** Live view for a supported macro; `null` for macros without one. */
export function LiveMacro({ id, name, params, pageId, onParams }: { id?: string; name: string; params: Params; pageId: string; onParams?: (p: Params) => void }) {
  const page = useQuery({ queryKey: ['page', pageId], queryFn: () => api.get<Page>(`/pages/${pageId}`), enabled: !!pageId, staleTime: 60_000 })
  switch (name) {
    case 'contentbylabel':
      return <PageList params={params} page={page.data} mode="label" />
    case 'recently-updated':
      return <PageList params={params} page={page.data} mode="recent" />
    case 'detailssummary':
    case 'content-report-table':
      return <PropertiesReport id={id} params={params} page={page.data} onParams={onParams} />
    case 'tasks-report-macro':
      return <TasksReport params={params} page={page.data} onParams={onParams} />
    case 'decisionreport':
      return <DecisionsReport params={params} page={page.data} />
    case 'attachments':
      return <AttachmentsList params={params} pageId={pageId} />
    case 'pagetree':
      return <PageTree params={params} page={page.data} />
    case 'livesearch':
      return <LiveSearch params={params} page={page.data} />
    case 'create-from-template':
      return <CreateFromTemplate params={params} page={page.data} />
    case 'jira':
    case 'jiraissues':
      return <JiraIssues params={params} onParams={onParams} />
    case 'roadmap':
      return <Roadmap params={params} />
    default:
      return (
        <div className="block-label">
          <Puzzle size={13} /> {name}
        </div>
      )
  }
}
