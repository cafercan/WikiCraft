// Live rendering of Confluence's dynamic macros (imported as `macro` nodes): content by label,
// recently updated, page properties report, task report, attachments and page tree. Other
// macros keep the placeholder view.

import { t as tr } from '../i18n'
import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, ArrowUpDown, CalendarRange, Check, CheckSquare, ChevronRight, CircleDot, Clock, Columns3, Download, ExternalLink, FilePlus2, FileText, List, ListFilter, ListTree, Milestone, MoreHorizontal, PanelRight, Paperclip, Pencil, Plus, Puzzle, Search, SlidersHorizontal, Table2, Tag, Trash2, X } from 'lucide-react'
import TemplatePicker from '../components/TemplatePicker'
import { useFeatures, useToast } from '../ui'
import { api, can, formatBytes, formatDate, formatDateOnly, type Attachment, type Page, type PropertyData, type PropertyType } from '../api'
import { FileMenu, fileUrl } from '../components/FileMenu'
import { CellEditor, PropertyValue, removeFile, setProperty } from '../components/PageProperties'
import { PropertyOptions } from '../components/PropertyOptions'
import { autoColor, chosenColor, COLOR_NAMES, LABEL_COLORS } from '../labelColors'
import { Popover } from '../components/Popover'
import { LineIcon, parseSymbol } from '../icons'
import { PickRow, placed, useReorder } from './PickRow'
import { RowMenu } from './RowMenu'
import { OpenPage } from '../components/trash'
import { BY_TITLE, ColumnHeads, columnWidths, ColumnsMenu, parseSort, parseWidths, sortParams, sortRows, TITLE, useWidths, widthsParam, withRenamed, type ColumnActions, type Sort, type Widths } from './ReportColumns'
import { csvOf, download, parseTotals, rowsOnce, totalName, totalOf, totalsParam, totalType, withTotal } from './reportTotals'
import { conditionsWith, filterRows, ReportFilters, ReportSearch, searchRows, useOwn, useReportFilters } from './ReportFilters'
import { find, holdsSeveral, isList, nameFromList, namesParam, parts, same, setFor, typeOf, valuesOf, type ReportPage, type ReportRow } from './reportRows'
import { TableScrollbar } from './TableScrollbar'
import { AddRow, canHoldLabel, mayHave, valueFor, wanted } from './ReportAdd'
import { AT_FIRST, keepSelection, pagerSizes, ReportFooter, ShowMore, shownOf, usePrinting } from './ReportPaging'

type Params = Record<string, string>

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

function BoardTag({ text, color, dot }: { text: string; color?: string; dot?: boolean }) {
  return <span className="board-tag" data-color={color ?? autoColor(text)}>{dot && <i aria-hidden="true" />}{text}</span>
}

/** The colour of a property's value, if a view of the report sets one. */
type LabelColors = (property: string, value: string) => string | undefined

/** A property's value in a report: labels for select properties and lists. */
function ReportValue({ row, col, list, short, colors }: { row: ReportRow; col: string; list: boolean; short?: boolean; colors: LabelColors }) {
  const prop = find(row.values, col)
  const text = find(row.properties, col) ?? ''
  const colorOf = (value: string) => colors(col, value) ?? chosenColor(prop?.colors, value)
  if (text && prop?.type === 'file') return <PropertyValue prop={prop} fileMenu={row.canEdit && !short ? (f) => <FileMenu file={f} page={row.page.id} mayRename={row.page.kind !== 'whiteboard'} onRemove={() => removeFile(row.page.id, prop.key, f.id)} /> : undefined} />
  if (text && prop?.type === 'user') return <PropertyValue prop={prop} />
  if (text && prop?.type === 'select') return <BoardTag text={text} color={colorOf(text)} />
  if (text && (list || (short && (!prop || prop.type === 'text') && parts(text).every((p) => p.length <= 32)))) return <>{parts(text).map((p, i) => <BoardTag key={i} text={p} color={colorOf(p)} />)}</>
  return prop && prop.value !== null ? <PropertyValue prop={prop} /> : <>{text}</>
}

/** How the parameters name the column of pages without a value. */
const NO_VALUE = '@none'

/** Adds a column at the end, but before the pages without a value when these are last. */
function withColumn(columns: BoardColumn[], column: BoardColumn) {
  const end = columns.at(-1)?.name === '' ? columns.length - 1 : columns.length
  return [...columns.slice(0, end), column, ...columns.slice(end)]
}

/** Adds a page below `under`. A report lists only pages with properties, so it gets some, if empty. */
async function addPage(under: Page, title: string, properties: { key: string; type: PropertyType; value: PropertyData }[]) {
  const { id } = await api.post<{ id: string }>('/pages', { spaceKey: under.spaceKey, title, parentId: under.id })
  await api.put(`/pages/${id}/properties`, { properties })
  return id
}

/** The place for the title of a page to add. */
function NewPageInput({ onAdd, onClose }: { onAdd: (title: string) => void; onClose: () => void }) {
  return (
    <input
      className="input"
      autoFocus
      aria-label={tr('Title of the new page')}
      placeholder={tr('Title')}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); onAdd(e.currentTarget.value) } else if (e.key === 'Escape') onClose() }}
      onBlur={onClose}
    />
  )
}

/** The colour chosen for a value in the space of a page that has it. */
const chosenIn = (rows: ReportRow[], col: string, value: string) => rows.reduce<string | undefined>((found, r) => found ?? chosenColor(find(r.values, col)?.colors, value), undefined)

/** The colours chosen for values that no page of a report has, by value. */
type Unused = Record<string, string>

/** The board's columns: `first` (each may end in `:colour`), then the other values in use. */
function boardColumns(rows: ReportRow[], group: string, first: string[], unused?: Unused) {
  const colorOf = (name: string) => chosenIn(rows, group, name) ?? chosenColor(unused, name) ?? autoColor(name)
  let columns: BoardColumn[] = first.map((f) => {
    const [, bare, given, picked] = f.match(COLUMN) ?? [f, f]
    const [name, color] = [bare.trim(), given?.toLowerCase()]
    if (same(name, NO_VALUE)) return { name: '', color: color ?? 'gray', own: color }
    // all names are stored with a colour: the usual one was only picked for the view if it says so
    const own = color === autoColor(name) && !picked ? undefined : color
    return { name, color: own ?? colorOf(name), own }
  })
  const list = isList(rows, group)
  const values = rows.flatMap((r) => valuesOf(r, group, list))
  for (const v of [...new Set(values)].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b, undefined, { numeric: true }))) {
    if (!columns.some((c) => same(c.name, v))) columns = withColumn(columns, { name: v, color: v ? colorOf(v) : 'gray' })
  }
  return columns
}

/** The groups a view shows, each with its rows, of which only the `listed` ones. */
function groupRows(rows: ReportRow[], listed: ReportRow[], group: string, first: string[], hidden: string[], hideEmpty: boolean, unused?: Unused) {
  const list = isList(rows, group)
  return boardColumns(rows, group, first, unused)
    .map((c) => ({ ...c, rows: listed.filter((r) => valuesOf(r, group, list).some((v) => same(v, c.name))) }))
    .filter((c) => !hidden.some((h) => same(h, c.name || NO_VALUE)) && !(hideEmpty && !c.rows.length))
}

/** A scrollbar that stays in view for a board or table wider than the page: the browser's own is
 *  below the last row, often out of the window. */
function useScrollbar() {
  const box = useRef<HTMLDivElement>(null)
  const checkWidth = useRef(() => {})
  useEffect(() => {
    const el = box.current!
    const bar = new TableScrollbar(el)
    checkWidth.current = () => {
      const wide = el.scrollWidth > el.clientWidth + 1
      el.toggleAttribute('data-fits', !wide)
      bar.setActive(wide)
    }
    const size = new ResizeObserver(() => checkWidth.current())
    size.observe(el)
    return () => {
      size.disconnect()
      bar.destroy()
    }
  }, [])
  // columns come and go in a board or table of the same size
  useEffect(() => checkWidth.current())
  return box
}

function WideTable({ style, children }: { style?: React.CSSProperties; children: React.ReactNode }) {
  return (
    <div className="macro-table-wrap wide" ref={useScrollbar()}>
      <table className="macro-table props-table" style={style}>{children}</table>
    </div>
  )
}

/** A properties report as a board: a column for each value of the property `group`. Moving a
 *  card to another column gives its page that value. `first` orders the columns and can give
 *  them a colour (`Done:green`). */
function PropertiesBoard({ rows, listed, group, first, unused, hidden, hideEmpty, fields, colors, onAdd, fresh, onColumns, direct, onPreview, queryKey }: { rows: ReportRow[]; listed: ReportRow[]; group: string; first: string[]; unused?: Unused; hidden: string[]; hideEmpty: boolean; fields: string[]; colors: LabelColors; onAdd?: (title: string, group: string) => void; fresh: string[]; onColumns?: (columns: BoardColumn[]) => void; direct: boolean; onPreview: (page: ReportRow['page']) => void; queryKey: unknown[] }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [over, setOver] = useState<string | null>(null)
  const [dragged, setDragged] = useState<{ id: string; from: string } | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const [more, setMore] = useState<Record<string, number>>({})
  const [kept, setKept] = useState<string[]>([])
  const printing = usePrinting()
  const list = isList(rows, group)
  const isIn = (r: ReportRow, name: string) => valuesOf(r, group, list).some((v) => same(v, name))
  const lists = new Set(fields.filter((f) => isList(rows, f)))
  const columns = boardColumns(rows, group, first, unused)
  const names = columns.map((c) => c.name)
  const [draggedCol, setDraggedCol] = useState<string | null>(null)
  const moveCol = (to: string) => {
    if (draggedCol !== null && draggedCol !== to) onColumns?.(placed(columns, names.indexOf(draggedCol), names.indexOf(to)))
  }
  const shown = groupRows(rows, listed, group, first, hidden, hideEmpty, unused)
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
      await setProperty(id, group, type, value)
      setKept((ids) => [...ids, id])
      qc.invalidateQueries({ queryKey: ['page', id] })
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    }
    await qc.invalidateQueries({ queryKey })
  }
  const add = (title: string, value: string) => {
    setAdding(null)
    onAdd?.(title, value)
  }
  const board = useScrollbar()
  return (
    <div className="props-board" ref={board}>
      {shown.map(({ name, color, rows: cards }) => {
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
            {(printing ? cards : shownOf(cards, more[name] ?? AT_FIRST, [...kept, ...fresh])).map((r) => (
              <div
                key={r.page.id}
                className="props-board-card"
                draggable={movable(r)}
                onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', r.page.title); setDragged({ id: r.page.id, from: name }) }}
                onDragEnd={() => { setDragged(null); setOver(null) }}
              >
                <PageLink className="board-title" draggable={false} page={r.page} direct={direct} onOpen={onPreview}>
                  {parseSymbol(r.page.icon) ? <LineIcon group="symbols" name={parseSymbol(r.page.icon)!.name} size={15} /> : <FileText size={15} aria-hidden="true" />}
                  <span>{r.page.title}</span>
                </PageLink>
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
            {!printing && <ShowMore shown={more[name] ?? AT_FIRST} of={cards.length} onMore={(n) => setMore({ ...more, [name]: n })} />}
            {onAdd && name && valueFor(rows, group, name) !== undefined && (adding === name ? (
              <NewPageInput onAdd={(title) => add(title, name)} onClose={() => setAdding(null)} />
            ) : (
              <button className="board-add" onClick={() => setAdding(name)}><Plus size={14} aria-hidden="true" /> {tr('New page')}</button>
            ))}
          </section>
        )
      })}
    </div>
  )
}

// not at once: it shows pages, which have reports
const PagePreview = lazy(() => import('../components/PagePreview'))

/** The name of a row or card. It leads to the page, with a button that opens it beside this one, or
 *  opens it over this one itself (`direct`). */
function PageLink({ page, direct, onOpen, children, ...rest }: { page: ReportRow['page']; direct: boolean; onOpen: (page: ReportRow['page']) => void; className?: string; draggable?: boolean; children: React.ReactNode }) {
  const open = (e: React.MouseEvent) => {
    // there is no room over a preview or in a small window
    if (e.currentTarget.closest('.page-preview') || window.matchMedia('(max-width: 800px)').matches) return
    e.stopPropagation() // the editor follows the links in it, in this tab
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return // the browser's: a new tab or window
    e.preventDefault()
    onOpen(page)
  }
  const link = <Link {...rest} to={`/pages/${page.id}`} onClick={direct ? open : undefined}>{children}</Link>
  if (direct) return link
  return <>{link}<button className="preview-btn" title={tr('Open beside this page')} aria-label={tr('Open “{title}” beside this page', { title: page.title })} onClick={() => onOpen(page)}><PanelRight size={14} aria-hidden="true" /></button></>
}

/** A properties report as a table. With a `group` it has a section for each value, which folds;
 *  what a reader folds is remembered in the browser under `memory`. `shown`: the rows of this page
 *  of the table, when it has no groups. */
function PropertiesTable({ rows, listed, shown, columns, title, group, groups, sort, viewSort, widths, actions, colors, memory, onAdd, onCopied, onTrashed, fresh, direct, onPreview }: { rows: ReportRow[]; listed: ReportRow[]; shown: ReportRow[]; columns: string[]; title: string; group: string; groups: ReturnType<typeof groupRows>; sort: Sort[]; viewSort: Sort[]; widths: Widths; actions: ColumnActions; colors: LabelColors; memory?: string; onAdd?: (title: string, group: string) => void; onCopied: (id: string) => Promise<void>; onTrashed: (id: string) => void; fresh: string[]; direct: boolean; onPreview: (page: ReportRow['page']) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [editing, setEditing] = useState<{ row: ReportRow; col: string; cell: HTMLElement } | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const [closed, setClosed] = useState<string[]>(() => {
    try {
      return JSON.parse((memory && localStorage.getItem(memory)) || '[]') as string[]
    } catch {
      return []
    }
  })
  const key = (name: string) => `${group}=${name}`.toLowerCase()
  const toggle = (name: string) => {
    const next = closed.includes(key(name)) ? closed.filter((c) => c !== key(name)) : [...closed, key(name)]
    setClosed(next)
    if (memory) localStorage.setItem(memory, JSON.stringify(next))
  }
  const [more, setMore] = useState<Record<string, number>>({})
  const printing = usePrinting()
  // (not again for each step while a width is dragged)
  const lists = useMemo(() => new Set(columns.filter((c) => isList(rows, c))), [rows, columns.join()])
  const types = columns.map((c) => typeOf(rows, c))
  // of all rows: the columns stay as they are on the next page
  const chars = useMemo(() => columnWidths(rows, columns, lists), [rows, columns.join(), lists])
  const sizing = useWidths(columns, chars, widths, actions.onWidths, !!actions.newColumn)
  // a value from a table in the page itself is changed there
  const editable = (r: ReportRow, c: string) => !!r.canEdit && (!!find(r.values, c) || find(r.properties, c) === undefined)
  const edit = (row: ReportRow, col: string, cell: HTMLElement) => setEditing({ row, col, cell })
  /** the property whose values are being edited for a whole space */
  const [options, setOptions] = useState<{ space: string; property: string } | null>(null)
  const current = useRef(editing)
  current.current = editing
  const close = () => {
    // another cell can be open by the time this one is saved
    if (current.current !== editing) return
    // back to the cell, unless the reader went elsewhere
    if (!document.activeElement || document.activeElement === document.body || document.activeElement.closest('.cell-editor')) editing?.cell.querySelector<HTMLElement>('.cell-edit')?.focus()
    setEditing(null)
  }
  const used = (c: string) => [...new Set(rows.flatMap((r) => valuesOf(r, c, lists.has(c))).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  const run = async (work: () => Promise<void>) => {
    try {
      await work()
      return true
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
      return false
    } finally {
      await qc.invalidateQueries({ queryKey: ['report-props'] })
    }
  }
  const save = (row: ReportRow, col: string, value: PropertyData) => run(async () => {
    await setProperty(row.page.id, col, typeOf(rows, col) ?? 'text', value)
    qc.invalidateQueries({ queryKey: ['page', row.page.id] })
  })
  const add = (name: string, value: string) => {
    setAdding(null)
    onAdd?.(name, value)
  }
  const span = columns.length + (actions.newColumn ? 2 : 1)
  const end = actions.newColumn && <td className="head-add" />
  const addLine = (value: string) => onAdd && valueFor(rows, group, value) !== undefined && (
    <tr className="table-add">
      <td colSpan={span}>
        {adding === value ? (
          <NewPageInput onAdd={(name) => add(name, value)} onClose={() => setAdding(null)} />
        ) : (
          <button className="board-add" onClick={() => setAdding(value)}><Plus size={14} aria-hidden="true" /> {tr('New page')}</button>
        )}
      </td>
    </tr>
  )
  const line = (r: ReportRow) => (
    <tr key={r.page.id} className="table-row">
      <td className="cell-title" ref={keepSelection}><PageLink page={r.page} direct={direct} onOpen={onPreview}>{r.page.title}</PageLink>{r.canEdit && <RowMenu page={r.page} onCopied={onCopied} onTrashed={onTrashed} />}</td>
      {columns.map((c, i) => !editable(r, c) ? <td key={c} data-num={types[i] === 'number' || undefined}><ReportValue row={r} col={c} list={lists.has(c)} colors={colors} /></td> : (
        <td
          key={c}
          className="cell-editable"
          data-num={types[i] === 'number' || undefined}
          ref={keepSelection}
          onClick={(e) => {
            // not for a link in the cell, or when text in it was selected
            if (!(e.target as Element).closest('a, button') && window.getSelection()?.isCollapsed !== false) edit(r, c, e.currentTarget)
          }}
        >
          <ReportValue row={r} col={c} list={lists.has(c)} colors={colors} />
          <button className="cell-edit" title={tr('Change')} aria-label={tr('Change {property} of “{title}”', { property: c, title: r.page.title })} onClick={(e) => edit(r, c, e.currentTarget.parentElement!)}><Pencil size={13} aria-hidden="true" /></button>
        </td>
      ))}
      {end}
    </tr>
  )
  // of all rows that are listed, not only of those on this page of the table
  const totalLine = (of: ReportRow[]) => columns.some((c) => setFor(actions.totals, c)) && (
    <tr className="table-total">
      <td />
      {columns.map((c, i) => {
        const total = setFor(actions.totals, c)
        const type = total && actions.totalType(c)
        return <td key={c} data-num={types[i] === 'number' || undefined}>{total && <><span className="faint">{totalName(total, type)}</span> {totalOf(of, c, total, type, lists.has(c)) || '–'}</>}</td>
      })}
      {end}
    </tr>
  )
  const allTotals = totalLine(group ? rowsOnce(groups) : listed)
  return (
    <>
    <WideTable style={sizing.style}>
      {sizing.cols}
      <ColumnHeads title={title} columns={columns} types={types} chars={chars} sort={sort} viewSort={viewSort} sizing={sizing} auto={!Object.keys(widths).length} actions={actions} />
      {!group ? <tbody>{(printing ? listed : shown).map(line)}{addLine('')}</tbody> : groups.map((g) => {
        const most = printing ? g.rows.length : more[key(g.name)] ?? AT_FIRST
        const open = !closed.includes(key(g.name))
        return (
          <tbody key={g.name}>
            <tr className="table-group">
              <th scope="rowgroup" colSpan={span} data-color={g.color}>
                <div>
                  <button aria-expanded={open} onClick={() => toggle(g.name)}><ChevronRight size={15} aria-hidden="true" /><BoardTag text={g.name || tr('No value')} color={g.color} dot /></button>
                  <span className="board-count">{g.rows.length}</span>
                </div>
              </th>
            </tr>
            {open && shownOf(g.rows, most, fresh).map(line)}
            {open && g.rows.length > most && <tr className="table-add"><td colSpan={span}><ShowMore shown={most} of={g.rows.length} onMore={(n) => setMore({ ...more, [key(g.name)]: n })} /></td></tr>}
            {open && groups.length > 1 && totalLine(g.rows)}
            {open && addLine(g.name)}
          </tbody>
        )
      })}
      {allTotals && <tfoot>{allTotals}</tfoot>}
    </WideTable>
    {editing && (
      <CellEditor
        key={`${editing.row.page.id} ${editing.col}`}
        cell={editing.cell}
        page={editing.row.page.id}
        name={tr('Change {property} of “{title}”', { property: editing.col, title: editing.row.page.title })}
        type={find(editing.row.values, editing.col)?.type ?? typeOf(rows, editing.col) ?? 'text'}
        initial={find(editing.row.values, editing.col)}
        suggestions={used(editing.col)}
        colorOf={(label) => colors(editing.col, label) ?? chosenIn([editing.row, ...rows.filter((r) => r.page.spaceKey === editing.row.page.spaceKey)], editing.col, label) ?? autoColor(label)}
        onOptions={() => setOptions({ space: editing.row.page.spaceKey, property: editing.col })}
        onSave={(value) => save(editing.row, editing.col, value)}
        onClose={close}
      />
    )}
    {options && <PropertyOptions {...options} onClose={() => setOptions(null)} />}
    </>
  )
}

/** What a view of a properties report sets; the rest (labels, spaces, parent) is shared by all. */
const VIEW_KEYS = ['headings', 'where', 'sortBy', 'reverseSort', 'layout', 'group', 'groupValues', 'groupHidden', 'hideEmpty', 'openIn', 'widths', 'totals']

/** A view with a `group` is a board, unless its layout is a table (with a section for each value). */
const isBoard = (v: Params) => !!v.group && v.layout !== 'table'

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

const viewName = (v: Params) => v.name || (isBoard(v) ? tr('Board') : tr('Table'))

function PropertiesReport({ id, params, page, onParams }: { id?: string; params: Params; page: Page | undefined; onParams?: (p: Params) => void }) {
  const features = useFeatures()
  const views = reportViews(params)
  // the reader's own choice of view, by name: others may add and move views
  const [active, setActive] = useState(() => (id && localStorage.getItem(`wc-view-${id}`)) || '')
  const at = Math.max(0, views.findIndex((v) => viewName(v) === active))
  const remember = (name: string) => {
    setActive(name)
    if (id) localStorage.setItem(`wc-view-${id}`, name)
  }
  const open = (name: string) => {
    if (name !== viewName(views[at])) {
      setFirstRow(0)
      setOwnSort(null)
      setSearch('')
      setFresh([])
    }
    remember(name)
  }
  const view = views[at]
  const spec = querySpec(params, page?.spaceKey)
  const group = (view.group ?? '').trim()
  // the rows are sorted, grouped and paged here, so all of them are loaded, unless the report has a limit
  const max = Number(params.max ?? params.maxResults) || 2000
  const where = (view.where ?? '').trim()
  const parent = params.parent === '@self' ? page?.id : undefined
  const enabled = params.parent === '@self' ? !!parent : spec.labels.length > 0 || !!where || spec.spaces.length > 0
  const opened = useContext(OpenPage)
  const [menu, setMenu] = useState<'' | 'add' | 'settings'>('')
  const [preview, setPreviewed] = useState<ReportRow['page'] | null>(null)
  // where the names of rows and cards open their pages: '' is the page itself
  const openIn = view.openIn === 'side' || view.openIn === 'center' ? view.openIn : ''
  // of the open preview: the reader can move it, and it stays there when the view or its setting changes
  const [center, setCenter] = useState(false)
  const opener = useRef<Element | null>(null)
  const setPreview = (page: ReportRow['page']) => {
    opener.current = document.activeElement
    if (!preview) setCenter(openIn === 'center')
    setPreviewed(page)
  }
  const closePreview = () => {
    // back to the row, when the keyboard was in the preview
    if (!document.activeElement || document.activeElement === document.body || document.activeElement.closest('.page-preview')) (opener.current as HTMLElement | null)?.focus({ preventScroll: true })
    setPreviewed(null)
  }
  const nav = useNavigate()
  const qc = useQueryClient()
  const toast = useToast()
  const reportUrl = (where: string) => `/reports/properties?${qs({ labels: spec.labels.join(','), spaces: spec.spaces.join(','), where: where || undefined, parent, max, sort: 'title' })}`
  const queryKey = ['report-props', spec.labels, spec.spaces, where, parent, max]
  const q = useQuery({
    queryKey,
    queryFn: () =>
      api.get<{ columns: string[]; rows: ReportRow[]; total: number; complete: boolean; otherFilter?: boolean }>(reportUrl(where)),
    enabled,
    // while another filter or view loads: settings changed meanwhile are saved with the known columns
    // (their rows are shown only if just the number of pages, last in the key, differs)
    placeholderData: (last, query) => last && { ...last, otherFilter: JSON.stringify(query?.queryKey.slice(0, -1)) !== JSON.stringify(queryKey.slice(0, -1)) },
  })
  // the reader's own columns, until those of the view are changed; while the page is edited they are the view's
  const [ownColumns, setOwnColumns, moveColumns] = useOwn<Params>('columns', id, viewName(view))
  const columnsOver = `${view.headings ?? ''}|${view.widths ?? ''}|${view.totals ?? ''}|${group}`
  const own = !onParams && ownColumns?.over === columnsOver ? ownColumns : undefined
  const headings = csv(own?.headings ?? view.headings).map(nameFromList)
  const widths = parseWidths(own?.widths ?? view.widths)
  const totals = parseTotals(own?.totals ?? view.totals)
  const changeColumns = (patch: Params) => (onParams ? change(patch) : setOwnColumns({ ...own, ...patch, over: columnsOver }))
  // the groups of a table already show the property they are made of
  const columns = (headings.length ? headings : (q.data?.columns ?? []).slice(0, 8)).filter((c) => !same(c, group))
  // the reader's own order, until another view is opened or the order of this one is changed
  const [ownSort, setOwnSort] = useState<{ sort: Sort[]; over: string } | null>(null)
  const sortSet = parseSort(view.sortBy, view.reverseSort, q.data?.columns ?? [])
  const viewSort = sortSet.length ? sortSet : BY_TITLE
  const over = `${viewName(view)} ${JSON.stringify(viewSort)}`
  const sort = ownSort?.over === over ? ownSort.sort : viewSort
  const loaded = q.data?.rows
  // (the server has them by title)
  const rows = useMemo(() => sortRows(loaded ?? [], sort === viewSort ? sortSet : sort), [loaded, sort === viewSort, JSON.stringify(sort)])
  // the reader's search and filters. A page that was just added is there anyway
  const [search, setSearch] = useState('')
  const [filters, setFilters, moveFilters] = useReportFilters(id, viewName(view))
  const [fresh, setFresh] = useState<string[]>([])
  // (the cards of a board show no other properties than those that were picked)
  const seen = [...(isBoard(view) ? headings : columns), group].filter(Boolean)
  const searched = useMemo(() => searchRows(rows, search, seen), [rows, search, seen.join()])
  const listed = useMemo(() => {
    const matching = filterRows(searched, rows, filters)
    if (matching.length === rows.length || !fresh.length) return matching
    const all = new Set([...matching.map((r) => r.page.id), ...fresh])
    return rows.filter((r) => all.has(r.page.id))
  }, [rows, searched, JSON.stringify(filters), fresh])
  const narrowed = !!search.trim() || Object.keys(filters).length > 0
  const look = (change: () => void) => {
    setFirstRow(0)
    setFresh([])
    change()
  }
  const sortBy = (next: Sort[] | null) => {
    setFirstRow(0)
    setOwnSort(next && { sort: next, over })
  }
  // one page of a table without groups: the reader picks how many rows it has
  const [size, setSize] = useState(() => Number(id && localStorage.getItem(`wc-rows-${id}`)) || Math.max(0, Number(params.pageSize)) || AT_FIRST)
  const [firstRow, setFirstRow] = useState(0)
  const pageAt = Math.min(Math.floor(firstRow / size), Math.max(0, Math.ceil(listed.length / size) - 1))
  const shown = listed.slice(pageAt * size, (pageAt + 1) * size)
  const pickSize = (n: number) => {
    setSize(n)
    if (id) localStorage.setItem(`wc-rows-${id}`, String(n))
  }
  // to the page with a row that was just added
  const [added, setAdded] = useState('')
  const addedAt = added ? listed.findIndex((r) => r.page.id === added) : -1
  useEffect(() => {
    if (addedAt < 0) return
    setFirstRow(addedAt)
    setAdded('')
  }, [addedAt])
  // a report lists only pages with properties: a new one gets its columns, if empty, and what the view asks for
  const given = isBoard(view) ? headings : columns
  const addUnder = parent && page?.access.edit && can(page.access, 'page.add') && q.data && !q.data.otherFilter && (group || given.length || wanted(where).length) ? page : undefined
  // another view can be open by the time something is saved
  const latest = useRef<{ where: string; showColumn: (view: string, before: string[], name: string) => void; renamed: (from: string, to: string) => void }>({ where, showColumn: () => {}, renamed: () => {} })
  /** Adds a page to the report, in a group of it, with what the view asks of its pages. */
  const addRow = async (title: string, value: string) => {
    const name = title.trim()
    if (!name || !addUnder) return
    const properties = new Map<string, { key: string; type: PropertyType; value: PropertyData }>()
    const asked = wanted(where)
    try {
      // a property that no page here has can have a type on other pages of the space
      const unknown = [group, ...asked.map((c) => c.key), ...given].some((c) => c && !typeOf(rows, c))
      const uses = unknown ? await qc.fetchQuery({ queryKey: ['space-properties', addUnder.spaceKey], queryFn: () => api.get<{ key: string; type: PropertyType }[]>(`/spaces/${addUnder.spaceKey}/properties`), staleTime: 30_000 }) : []
      const set = (key: string, text: string, usual: PropertyType) => {
        const type = typeOf(rows, key) ?? uses.find((u) => same(u.key, key))?.type ?? usual
        if (!properties.has(key.toLowerCase())) properties.set(key.toLowerCase(), { key, type, value: valueFor(rows, key, text, type) ?? null })
      }
      if (group && value) {
        set(group, value, 'select')
        // (a person or page that no row has yet)
        if (properties.get(group.toLowerCase())?.value === null) throw new Error(tr('It isn’t clear which “{name}” is meant.', { name: value }))
      }
      for (const c of asked) set(c.key, c.value, 'select')
      if (group) set(group, '', 'select')
      for (const c of given) set(c, '', 'text')
      const id = await addPage(addUnder, name, [...properties.values()])
      setAdded(id)
      setFresh((pages) => [...pages, id])
      await qc.invalidateQueries({ queryKey: ['report-props'] })
      // (not when a limit leaves it out, or another view is open by now)
      const now = qc.getQueryData<{ rows: ReportRow[]; total: number; complete: boolean }>(queryKey)
      if (latest.current.where === where && now?.complete && now.total <= now.rows.length && !now.rows.some((r) => r.page.id === id)) toast(tr('“{title}” was added, but the filter of this view leaves it out.', { title: name }))
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
      qc.invalidateQueries({ queryKey: ['report-props'] })
    } finally {
      qc.invalidateQueries({ queryKey: ['tree'] })
    }
  }
  const first = csv(view.groupValues)
  // columns without a page: their colours don't come with the rows
  const empty = q.data ? boardColumns([], group, first).map((c) => c.name).filter((name) => name && chosenIn(rows, group, name) === undefined && !rows.some((r) => valuesOf(r, group, true).some((v) => same(v, name)))) : []
  const space = rows[0]?.page.spaceKey ?? spec.spaces[0] ?? page?.spaceKey
  const unused = useQuery({
    queryKey: ['property-options', space, group.toLowerCase(), 'unused', empty],
    queryFn: async () => Object.fromEntries((await api.get<{ value: string; color: string | null }[]>(`/spaces/${space}/properties/options?${qs({ property: group, also: empty.join(',') })}`)).flatMap((o) => (o.color ? [[o.value, o.color]] : []))),
    enabled: !!group && !!space && !space.startsWith('@') && empty.length > 0,
    // the board stays as it is while a column gets its first page or loses its last
    placeholderData: (last: Unused | undefined, query) => (query?.queryKey[2] === group.toLowerCase() ? last : undefined),
  }).data
  const groups = group ? groupRows(rows, listed, group, first, csv(view.groupHidden), view.hideEmpty === 'true' || (narrowed && !isBoard(view)), unused) : []
  const detail = [spec.labels.length ? `label: ${spec.labels.join(', ')}` : '', spec.spaces.length ? `in ${spec.spaces.join(', ')}` : '', where ? `where ${where}` : ''].filter(Boolean).join(' · ')
  const boards = views.filter((v) => v.group).map((v) => ({ group: v.group, columns: boardColumns([], v.group, csv(v.groupValues)) }))
  const colors: LabelColors = (property, value) => boards.filter((b) => same(b.group, property)).flatMap((b) => b.columns).find((c) => c.own && same(c.name, value))?.own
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
    moveFilters(viewName(view), viewName(next))
    moveColumns(viewName(view), viewName(next))
    remember(viewName(next))
  }
  /** Makes the reader's filters those of the view, if the server finds the same pages by them. */
  const saveFilters = async () => {
    try {
      const conditions = conditionsWith(where, filters)
      if (conditions !== null) {
        const found = await api.get<{ rows: ReportRow[]; total: number }>(reportUrl(conditions))
        const [here, there] = [filterRows(rows, rows, filters), found.rows].map((list) => new Set(list.map((r) => r.page.id)))
        if (found.total > found.rows.length || rows.every((r) => here.has(r.page.id) === there.has(r.page.id))) {
          setFilters({})
          change({ where: conditions })
          return
        }
      }
      toast(tr('This filter can’t be saved: the view would show other pages than you see now.'))
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    }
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
  // a short report needs no search
  const tools = !!q.data && !q.data.otherFilter && (rows.length >= 10 || narrowed)
  // the type of a property is that of a page that has it, if empty: a new one is given to one of them
  const typed = (property: string) => typeOf(rows, property)
  const lender = rows.find((r) => r.canEdit)
  const newColumn = onParams && !isBoard(view) && lender ? {
    space: lender.page.spaceKey,
    taken: [...columns, group].filter(Boolean),
    hidden: (q.data?.columns ?? []).filter((c) => ![...columns, group].some((x) => same(x, c))).map((name) => ({ name, type: typed(name) })),
    onAdd: async (name: string, type: PropertyType) => {
      try {
        // (a property from a table in the pages has no type, and must not get another value)
        if (!q.data?.columns.some((c) => same(c, name))) {
          await setProperty(lender.page.id, name, type, null)
          qc.invalidateQueries({ queryKey: ['page', lender.page.id] })
          qc.invalidateQueries({ queryKey: ['space-properties', lender.page.spaceKey] })
          await qc.invalidateQueries({ queryKey: ['report-props'] })
        }
        latest.current.showColumn(viewName(view), columns, name)
        return true
      } catch (e) {
        toast(e instanceof Error ? e.message : tr('error'))
        return false
      }
    },
  } : undefined
  latest.current = {
    where,
    showColumn: (of, before, name) => {
      const i = views.findIndex((v) => viewName(v) === of)
      if (i === at) change({ headings: namesParam([...columns.filter((c) => !same(c, name)), name]) })
      else saveViews(views.map((v, j) => (j === i ? { ...v, headings: namesParam([...before, name]) } : v)))
    },
    renamed: (from, to) => {
      saveViews(views.map((v) => withRenamed(v, from, to, q.data?.columns ?? [])))
      setFilters(Object.fromEntries(Object.entries(filters).map(([key, f]) => [same(key, from) ? to : key, f])))
      setOwnSort(null)
    },
  }
  const renamed = onParams && !isBoard(view) ? {
    report: `${id} ${reportUrl('')}`,
    can: (name: string) => !!typeOf(rows, name),
    // also those that the filter of this view leaves out: they are pages of the other views. A report that
    // is only a filter has the pages of all its views
    pages: async () => {
      const all = !!parent || spec.labels.length > 0 || spec.spaces.length > 0
      const wheres = all ? [''] : [...new Set(views.map((v) => (v.where ?? '').trim()).filter(Boolean))]
      const found = await Promise.all(wheres.map((w) => api.get<{ rows: ReportRow[]; complete: boolean }>(`/reports/properties?${qs({ labels: spec.labels.join(','), spaces: spec.spaces.join(','), where: w || undefined, parent, max: 2000, sort: 'title' })}`)))
      const pages = new Map(found.flatMap((r) => r.rows).map((r) => [r.page.id, r]))
      if (found.some((r) => !r.complete) || pages.size > 2000) throw new Error(tr('There are too many pages to look at all of them, so the column can’t be renamed here.'))
      return [...pages.values()]
    },
    taken: [...(q.data?.columns ?? []), ...views.flatMap((v) => [...csv(v.headings).map(nameFromList), (v.group ?? '').trim()])].filter(Boolean),
    onRename: async (name: string, to: string, pages: string[]) => {
      try {
        const r = await api.post<{ property: string; changed: number }>('/reports/properties/rename', { pages, property: name, to })
        if (r.changed) latest.current.renamed(name, r.property)
        toast(tr('Pages changed: {count}', { count: r.changed }))
        for (const key of [['report-props'], ['page'], ['space-properties'], ['property-options']]) qc.invalidateQueries({ queryKey: key })
        return true
      } catch (e) {
        toast(e instanceof Error ? e.message : tr('error'))
        return false
      }
    },
  } : undefined
  const columnsMenu = !isBoard(view) && <ColumnsMenu newColumn={newColumn} columns={columns} known={(q.data?.columns ?? []).filter((c) => !same(c, group))} onColumns={(next) => changeColumns({ headings: namesParam(next) })} onReset={own && (() => setOwnColumns())} />
  const hasColumnsMenu = tools || (!!own && rows.length > 0) || !!newColumn
  // pages without a value are offered as well, unless the view doesn't show them
  const noGroup = !csv(view.groupHidden).some((h) => same(h, NO_VALUE))
  const addTo = group ? [...new Set([...groups.map((g) => g.name), ...(noGroup ? [''] : [])])].filter((g) => mayHave(where, group, g) && valueFor(rows, group, g) !== undefined) : undefined
  const searchField = (hasColumnsMenu || addUnder) && (
    <span className="report-tools">
      {tools && <ReportSearch key={viewName(view)} value={search} onChange={(text) => look(() => setSearch(text))} />}
      {hasColumnsMenu && columnsMenu}
      {tools && !isBoard(view) && features.exports !== false && can(page?.access, 'export') && (
        <button className="icon-btn" ref={keepSelection} title={tr('Download the table as CSV')} aria-label={tr('Download the table as CSV')} disabled={!listed.length} onClick={() => download(`${page?.title ?? ''} ${plain ? '' : viewName(view)}`, csvOf(group ? rowsOnce(groups) : listed, params.firstcolumn || tr('Title'), group ? [group, ...columns] : columns))}><Download size={15} /></button>
      )}
      {addUnder && <AddRow key={`add ${viewName(view)}`} groups={addTo} onAdd={(title, value) => void addRow(title, value)} />}
    </span>
  )
  const bar = !plain || !!onParams
  const actions: ColumnActions = {
    onSort: sortBy,
    onSaveSort: onParams && sort !== viewSort ? () => { setOwnSort(null); change(sortParams(sort)) } : undefined,
    onColumns: (next) => changeColumns({ headings: namesParam(next) }),
    onWidths: (next) => changeColumns({ widths: widthsParam(next) }),
    totals,
    totalType: (col) => totalType(rows, col),
    onTotal: (col, total) => changeColumns({ totals: totalsParam(withTotal(totals, col, total)) }),
    newColumn,
    renamed,
    onReset: own && (() => setOwnColumns()),
  }
  return (
    <>
      {bar && <div className="row view-bar">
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
                {isBoard(v) ? <Columns3 size={14} aria-hidden="true" /> : <Table2 size={14} aria-hidden="true" />}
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
        {searchField}
        {onParams && (
          <Popover open={menu === 'settings'} onOpen={(o) => setMenu(o ? 'settings' : '')} icon={<SlidersHorizontal size={14} />} title={tr('View settings')}>
            <ViewSettings
              key={at}
              view={view}
              source={plainSource(params)}
              known={q.data?.columns ?? []}
              rows={rows}
              unused={unused}
              onChange={change}
              onSource={(p) => onParams({ ...plainSource(params), ...p })}
              onRemove={views.length > 1 ? () => { moveFilters(viewName(view), null); moveColumns(viewName(view), null); saveViews(views.filter((_, i) => i !== at)); setMenu('') } : undefined}
            />
          </Popover>
        )}
      </div>}
      {!tools && !bar && searchField && <div className="report-filters"><div />{searchField}</div>}
      {tools && (
        <ReportFilters
          key={at}
          rows={rows}
          found={searched}
          columns={columns}
          known={q.data?.columns ?? []}
          filters={filters}
          onFilters={(next) => look(() => setFilters(next))}
          label={(property, value) => canHoldLabel(typed(property)) && (typed(property) !== 'text' || isList(rows, property)) ? <BoardTag text={value} color={colors(property, value) ?? chosenIn(rows, property, value)} /> : value}
          onSave={onParams && (() => void saveFilters())}
        >
          {!bar && searchField}
        </ReportFilters>
      )}
      {!enabled ? (
        <div className="faint small">{tr('No label, space or filter in this report.')}</div>
      ) : q.data?.otherFilter ? (
        <div className="spinner" />
      ) : rows.length === 0 && !(group && view.groupValues && q.data) && !(onParams && parent && !where && !group && headings.length && q.data) ? (
        <Empty q={q} text={spec.labels.length ? tr('No pages with page properties and this label.') : tr('No pages with matching properties.')} />
      ) : narrowed && !listed.length && !(isBoard(view) && groups.length) ? (
        <div className="faint small">{tr('No page matches the search and the filters.')}</div>
      ) : isBoard(view) ? (
        <PropertiesBoard
          key={viewName(view)}
          rows={rows}
          listed={listed}
          group={group}
          first={first}
          unused={unused}
          hidden={csv(view.groupHidden)}
          hideEmpty={view.hideEmpty === 'true'}
          fields={headings}
          colors={colors}
          onAdd={addUnder && addRow}
          fresh={fresh}
          onColumns={onParams ? (c) => change({ groupValues: columnParam(c) }) : undefined}
          direct={!!openIn}
          onPreview={setPreview}
          queryKey={queryKey}
        />
      ) : group && !groups.length ? (
        <Empty q={q} text={tr('No pages with matching properties.')} />
      ) : (
        <PropertiesTable
          key={viewName(view)}
          rows={rows}
          listed={listed}
          shown={shown}
          columns={columns}
          title={params.firstcolumn || tr('Title')}
          group={group}
          groups={groups}
          sort={sort}
          viewSort={viewSort}
          widths={widths}
          actions={actions}
          colors={colors}
          memory={id && `wc-closed-${id}-${viewName(view)}`}
          onAdd={addUnder && addRow}
          onCopied={async (id) => {
            setAdded(id)
            setFresh((pages) => [...pages, id])
            await qc.invalidateQueries({ queryKey: ['report-props'] })
          }}
          onTrashed={(id) => {
            if (preview?.id === id) closePreview()
            // the page that is open, or one above it
            if (opened && [opened.id, ...opened.breadcrumbs.map((b) => b.id)].includes(id)) nav(`/spaces/${opened.spaceKey}`)
          }}
          fresh={fresh}
          direct={!!openIn}
          onPreview={setPreview}
        />
      )}
      {/* (a search that finds nothing has to say so too when not all pages were looked at) */}
      {q.data && !q.data.otherFilter && (listed.length > 0 || !q.data.complete) && (
        <ReportFooter
          // (a page can be in several groups, or only in a hidden one)
          count={group ? new Set(groups.flatMap((g) => g.rows)).size : listed.length}
          of={narrowed ? rows.length : undefined}
          more={q.data.total - rows.length}
          complete={q.data.complete}
          paged={!group && !isBoard(view) && listed.length > Math.min(size, pagerSizes[0])}
          size={size}
          page={pageAt}
          onPage={(n) => setFirstRow(n * size)}
          onSize={pickSize}
        />
      )}
      {preview && <Suspense fallback={null}><PagePreview pageId={preview.id} title={preview.title} center={center} onCenter={setCenter} onClose={closePreview} /></Suspense>}
    </>
  )
}

/** A value and its colour; `own`: the one that the view gives it. */
type BoardColumn = { name: string; color: string; own?: string }
const COLUMN = new RegExp(`^(.*):(${LABEL_COLORS.join('|')})(!?)$`, 'i')
/** `Done:green`, with a `!` when the colour it usually has was picked for the view. */
const columnParam = (columns: BoardColumn[]) => columns.map((c) => {
  const usual = c.name ? autoColor(c.name) : 'gray'
  return `${c.name || NO_VALUE}:${c.own ?? usual}${c.name && c.own === usual ? '!' : ''}`
}).join(', ')

const CONDITION = /^(.+?)\s*(!=|<=|>=|=|~|<|>)\s*(.*)$/
const OPERATORS: Record<string, string> = { '=': tr('is'), '!=': tr('is not'), '~': tr('contains'), '<': '<', '>': '>', '<=': '≤', '>=': '≥' }

/** The settings of a view, as a menu: every change shows at once. */
function ViewSettings({ view, source, known, rows, unused, onChange, onSource, onRemove }: { view: Params; source: Params; known: string[]; rows: ReportRow[]; unused?: Unused; onChange: (patch: Params) => void; onSource: (patch: Params) => void; onRemove?: () => void }) {
  const [panel, setPanel] = useState<'' | 'fields' | 'group' | 'filter' | 'sort' | 'source' | 'open'>('')
  const [extra, setExtra] = useState('')
  const [cond, setCond] = useState({ key: '', op: '=', value: '' })
  const group = view.group ?? ''
  const board = isBoard(view)
  const chosen = csv(view.headings).map(nameFromList)
  const fields = [
    ...chosen.map((name) => ({ name, on: true })),
    ...known.filter((k) => !chosen.some((c) => same(c, k))).map((name, i) => ({ name, on: !chosen.length && !board && i < 8 })),
  ].filter((f) => !same(f.name, group))
  const saveFields = (next: typeof fields) => {
    const on = next.filter((f) => f.on)
    if (on.length || board) onChange({ headings: namesParam(on.map((f) => f.name)) })
  }
  const columns = group ? boardColumns(rows, group, csv(view.groupValues), unused) : []
  const hidden = csv(view.groupHidden)
  const isHidden = (c: BoardColumn) => hidden.some((h) => same(h, c.name || NO_VALUE))
  const addColumn = () => {
    const name = extra.replace(/,/g, ' ').trim()
    if (name && !columns.some((c) => same(c.name, name))) onChange({ groupValues: columnParam(withColumn(columns, { name, color: autoColor(name) })) })
    setExtra('')
  }
  const filters = (view.where ?? '').split(';').map((x) => x.trim()).filter(Boolean)
  const addFilter = () => {
    const value = cond.value.replace(/;/g, ' ').trim()
    if (!cond.key || !value) return
    onChange({ where: [...filters, `${cond.key} ${cond.op} ${value}`].join('; ') })
    setCond({ key: '', op: '=', value: '' })
  }
  const pick = (by: string, layout = board ? '' : 'table') => onChange({ group: by, layout: by && layout, groupValues: '', groupHidden: '', hideEmpty: '' })
  const firstSelect = known.find((c) => rows.some((r) => find(r.values, c)?.type === 'select')) ?? known[0] ?? ''
  const field = useReorder(fields, saveFields)
  const column = useReorder(columns, (next) => onChange({ groupValues: columnParam(next) }))
  const options = (now: string) => [...new Set([...(now ? [now] : []), ...known])].map((k) => <option key={k} value={k}>{k}</option>)
  const row = (to: typeof panel, icon: React.ReactNode, label: string, value: string) => (
    <button className="menu-item" onClick={() => setPanel(to)}>{icon}<span className="spacer">{label}</span><span className="view-menu-value">{value}</span><ChevronRight size={14} className="faint" /></button>
  )
  const sorts = parseSort(view.sortBy, view.reverseSort, known)
  const saveSorts = (next: Sort[]) => onChange(sortParams(next))
  const titles = { fields: tr('Properties'), group: tr('Group'), filter: tr('Filter'), sort: tr('Sort'), source: tr('Pages'), open: tr('Open pages') }
  const places = [['', tr('As a page')], ['side', tr('Beside this page')], ['center', tr('In the centre')]]
  const place = places.find(([to]) => to === view.openIn) ?? places[0]
  if (!panel) {
    return (
      <>
        <input key={viewName(view)} className="input view-name" aria-label={tr('Name of the view')} defaultValue={viewName(view)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }} onBlur={(e) => { const name = e.target.value.trim(); if (name && name !== viewName(view)) onChange({ name }) }} />
        <div className="view-layouts">
          <button aria-pressed={!board} onClick={() => board && onChange({ layout: 'table' })}><Table2 size={18} />{tr('Table')}</button>
          <button aria-pressed={board} disabled={!group && !firstSelect} onClick={() => !board && (group ? onChange({ layout: '' }) : pick(firstSelect, ''))}><Columns3 size={18} />{tr('Board')}</button>
        </div>
        {row('fields', <List size={15} />, titles.fields, tr('{count} shown', { count: fields.filter((f) => f.on).length }))}
        {row('group', <Columns3 size={15} />, titles.group, group)}
        {row('filter', <ListFilter size={15} />, titles.filter, filters.length ? String(filters.length) : '')}
        {row('sort', <ArrowUpDown size={15} />, titles.sort, sorts.map((s) => s.by ?? tr('Title')).join(', '))}
        {row('source', <FileText size={15} />, titles.source, source.parent === '@self' ? tr('Below this page') : source.labels || (source.spaces === '@all' ? tr('All spaces') : ''))}
        {row('open', <PanelRight size={15} />, titles.open, place[1])}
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
                <select aria-label={tr('Colour of “{name}”', { name: c.name || tr('No value') })} value={c.color} onChange={(e) => onChange({ groupValues: columnParam(columns.map((x) => (x === c ? { ...x, own: e.target.value } : x))) })}>
                  {LABEL_COLORS.map((b) => <option key={b} value={b}>{COLOR_NAMES[b]}</option>)}
                </select>
              </span>
              {c.name || tr('No value')}
            </PickRow>
          ))}
          {group && (
            <div className="view-menu-body">
              <input className="input" value={extra} onChange={(e) => setExtra(e.target.value)} onBlur={addColumn} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addColumn() } }} aria-label={board ? tr('Add a column') : tr('Add a group')} placeholder={board ? tr('Add a column') : tr('Add a group')} />
              <label className="row small" style={{ gap: 6 }}>
                <input type="checkbox" checked={view.hideEmpty === 'true'} onChange={(e) => onChange({ hideEmpty: e.target.checked ? 'true' : '' })} />{' '}{board ? tr('Hide empty columns') : tr('Hide empty groups')}</label>
            </div>
          )}
        </>
      )}
      {panel === 'open' && places.map((p) => (
        <button key={p[0]} className="menu-item" aria-pressed={p === place} onClick={() => onChange({ openIn: p[0] })}><span className="spacer">{p[1]}</span>{p === place && <Check size={15} aria-hidden="true" />}</button>
      ))}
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
              <select className="select" aria-label={tr('Property')} value={cond.key} onChange={(e) => setCond({ ...cond, key: e.target.value, op: isList(rows, e.target.value) && !holdsSeveral(rows, e.target.value) ? '~' : '=' })}>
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
          {[...sorts, ...(sorts.length && sorts.length < 3 ? [null] : []), ...(sorts.length ? [] : [undefined])].map((s, i) => (
            <div key={i} className="view-sort">
              <select className="select" aria-label={i ? tr('Then by') : tr('Sort by')} value={s ? s.by ?? TITLE : ''} onChange={(e) => saveSorts(e.target.value || (!i && sorts.length > 1) ? [...sorts.slice(0, i), { by: !e.target.value || e.target.value === TITLE ? null : e.target.value, reverse: false }, ...sorts.slice(i + 1)] : sorts.filter((_, x) => x !== i))}>
                <option value="">{i ? tr('Then by…') : tr('Title')}</option>
                {(i > 0 || s?.by === null) && <option value={TITLE}>{tr('Title')}</option>}
                {options(s?.by ?? '')}
              </select>
              {s && (
                <select className="select" aria-label={tr('Order')} value={String(s.reverse)} onChange={(e) => saveSorts(sorts.map((x, n) => (n === i ? { ...x, reverse: e.target.value === 'true' } : x)))}>
                  <option value="false">{tr('Ascending')}</option>
                  <option value="true">{tr('Descending')}</option>
                </select>
              )}
            </div>
          ))}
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
          <option value="open">{tr('Open [[task filter]]')}</option>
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
              <a href={fileUrl(a)} target="_blank" rel="noopener noreferrer">{a.filename}</a>
              <span className="faint small">{formatBytes(a.size)} · {formatDate(a.createdAt)}{a.createdByName ? ` · ${a.createdByName}` : ''}</span>
              <a className="icon-btn" title={tr('Download')} href={fileUrl(a)} download={a.filename}><Download size={14} /></a>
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
