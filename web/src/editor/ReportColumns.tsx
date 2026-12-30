// The columns of a properties report: their order, their width and what the rows are sorted by.
// A reader changes them for themselves; while the page is edited they are those of the view.

import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronDown, Columns3, Eye, EyeOff, ListPlus, MoveHorizontal, Pencil, Plus, RotateCcw, Save, Sigma } from 'lucide-react'
import { t as tr } from '../i18n'
import type { PropertyType } from '../api'
import { Popover } from '../components/Popover'
import { PropIcon } from '../components/PageProperties'
import { useFloatingMenu } from '../components/floatingMenu'
import { PickRow, placed, useReorder } from './PickRow'
import { AddColumn, ColumnForm, type NewColumn, RenameForm, type RenamedColumn } from './ReportAdd'
import { keepSelection } from './ReportPaging'
import { totalName, totalsFor, type Total, type Totals } from './reportTotals'
import { find, nameFromList, nameInList, namesParam, type ReportRow, same, setFor, typeOf, valuesOf } from './reportRows'

/** What a table is sorted by: a property, or the title (null). Rows that are equal in it are in
 *  the order of the next one. */
export type Sort = { by: string | null; reverse: boolean }

/** The titles, where a parameter names columns. */
export const TITLE = '@title'

const sameColumn = (a: string | null, b: string | null) => (a === null || b === null ? a === b : same(a, b))

/** The order of a view that sets none: as the server has the rows. */
export const BY_TITLE: Sort[] = [{ by: null, reverse: false }]

/** The order in the parameters `sortBy` and `reverseSort`: `Status, Due` and `false, true`. The
 *  name of one of the `known` properties can have a comma itself. */
export function parseSort(by: string | undefined, reverse: string | undefined, known: string[]): Sort[] {
  const whole = (by ?? '').trim()
  const names = known.some((c) => same(c, whole)) ? [whole] : whole.split(',').map((c) => nameFromList(c.trim().replace(/^["']|["']$/g, ''))).filter(Boolean)
  const down = (reverse ?? '').split(',').map((r) => r.trim() === 'true')
  return names.map((name, i) => ({ by: name === TITLE ? null : name, reverse: !!down[i] }))
}

export const sortParams = (sort: Sort[]) => ({
  sortBy: namesParam(sort.map((s) => s.by ?? TITLE)),
  reverseSort: sort.some((s) => s.reverse) ? sort.map((s) => String(s.reverse)).join(', ') : '',
})

/** The order after a click on a head: up, down, and (null) as the view has it again. With `add` the
 *  column comes after those that the table is sorted by already. */
export function nextSort(sort: Sort[], view: Sort[], col: string | null, add: boolean): Sort[] | null {
  const at = sort.findIndex((s) => sameColumn(s.by, col))
  if (add) {
    if (at < 0) return [...(sort === BY_TITLE ? [] : sort), { by: col, reverse: false }]
    if (!sort[at].reverse) return sort.map((s, i) => (i === at ? { ...s, reverse: true } : s))
    const rest = sort.filter((_, i) => i !== at)
    return rest.length ? rest : sort === view ? [{ by: col, reverse: false }] : null
  }
  if (sort.length !== 1 || at < 0) return [{ by: col, reverse: false }]
  // after down: the order of the view, or up again if that is down too
  const viewIsDown = view.length === 1 && view[0].reverse && sameColumn(view[0].by, col)
  return sort[0].reverse && sort !== view && !viewIsDown ? null : [{ by: col, reverse: !sort[0].reverse }]
}

/** Rows in the order of the properties; pages without one come last. */
export function sortRows(rows: ReportRow[], sort: Sort[]) {
  const compare = sort.map(({ by, reverse }) => {
    const up = reverse ? -1 : 1
    if (by === null) return (a: ReportRow, b: ReportRow) => a.page.title.localeCompare(b.page.title, undefined, { numeric: true }) * up
    const values = new Map(rows.map((r) => {
      const typed = find(r.values, by)
      return [r, typed && (typed.type === 'date' || typed.type === 'number') && typed.value !== null ? String(typed.value) : find(r.properties, by) ?? ''] as const
    }))
    return (a: ReportRow, b: ReportRow) => {
      const [x, y] = [values.get(a)!, values.get(b)!]
      if (!x || !y) return Number(!x) - Number(!y)
      const order = Number(x) - Number(y)
      return (Number.isNaN(order) ? x.localeCompare(y, undefined, { numeric: true }) : order) * up
    }
  })
  return compare.length ? [...rows].sort((a, b) => compare.reduce((order, c) => order || c(a, b), 0)) : rows
}

/** The widths that were chosen, in pixels, by the column's name in lower case. */
export type Widths = Record<string, number>

/** The parameter `widths`: `Status:120, @title:300`. */
export const parseWidths = (s: string | undefined): Widths => Object.fromEntries((s ?? '').split(',').flatMap((w) => {
  const [, name, px] = w.match(/^\s*(.+):(\d+)\s*$/) ?? []
  return name ? [[nameFromList(name).toLowerCase(), Math.max(MIN_WIDTH, Number(px))]] : []
}))
export const widthsParam = (widths: Widths) => Object.entries(widths).map(([name, px]) => `${nameInList(name)}:${px}`).join(', ')
const MIN_WIDTH = 60
/** of the button for one more column */
const ADD_WIDTH = '36px'

/** How many characters wide each column is at least: as its longest value, up to a point. The
 *  columns share the rest of the page; when there is none, the table scrolls sideways. */
export function columnWidths(rows: ReportRow[], columns: string[], lists: Set<string>) {
  // (most letters are narrower than the 0 that `ch` stands for)
  const longest = (values: string[]) => Math.ceil(values.reduce((n, v) => Math.max(n, v.length), 0) * 0.9)
  const fit = (n: number, most: number) => Math.min(most, Math.max(6, n))
  return {
    title: Math.max(16, fit(longest(rows.map((r) => r.page.title)), 34)),
    columns: columns.map((c) => {
      const type = typeOf(rows, c)
      // (a date as the reader's language writes it; labels have a margin)
      const value = type === 'date' ? 12 : longest(rows.flatMap((r) => valuesOf(r, c, lists.has(c)))) + (lists.has(c) || type === 'select' ? 3 : 0)
      // the head has an icon, and an arrow when it is sorted by
      return fit(Math.max(value, longest([c]) + 4), 26)
    }),
  }
}

/** Puts the focus on the menu of a column, whose head may still have to appear: the table loads again. */
function focusHead(report: Element | null, name: string, tries = 40) {
  // (the reader went on)
  if (document.activeElement && document.activeElement !== document.body) return
  const head = report?.querySelector<HTMLElement>(`thead th[aria-label="${CSS.escape(name)}"] .head-menu-btn`)
  if (head) head.focus({ preventScroll: true })
  else if (tries) setTimeout(() => focusHead(report, name, tries - 1), 100)
}

/** The parameters of a view after a property got another name; `known` are the columns there are. */
export function withRenamed(view: Record<string, string>, from: string, to: string, known: string[]): Record<string, string> {
  const named = (name: string) => (same(name, from) ? to : name)
  const once = (names: string[]) => names.filter((n, i) => names.findIndex((x) => same(x, n)) === i)
  const inList = (list: string) => namesParam(once(list.split(',').map((c) => c.trim()).filter(Boolean).map((c) => named(nameFromList(c.replace(/^["']|["']$/g, ''))))))
  const pairs = (list: string) => list.split(',').map((c) => c.trim()).filter(Boolean).map((c) => {
    const at = c.lastIndexOf(':')
    return at > 0 && same(nameFromList(c.slice(0, at)), from) ? `${nameInList(to.toLowerCase())}${c.slice(at)}` : c
  }).join(', ')
  const next = { ...view }
  if (view.headings) next.headings = inList(view.headings)
  if (view.widths) next.widths = pairs(view.widths)
  if (view.totals) next.totals = pairs(view.totals)
  if (view.sortBy) next.sortBy = namesParam(parseSort(view.sortBy, view.reverseSort, known).map((s) => named(s.by ?? TITLE)))
  if (view.group && same(view.group.trim(), from)) next.group = to
  if (view.where) next.where = view.where.split(';').map((c) => c.replace(/^(\s*)(.*?)(\s*(?:!=|<=|>=|=|~|<|>))/, (all, space, key, op) => (same(key.replace(/\s+/g, ' '), from) ? `${space}${to}${op}` : all))).join(';')
  return next
}

/** What can be done with the columns. */
export interface ColumnActions {
  onSort: (sort: Sort[] | null) => void
  /** makes the reader's order the one of the view */
  onSaveSort?: () => void
  /** the columns to show, in this order */
  onColumns: (columns: string[]) => void
  onWidths: (widths: Widths) => void
  /** what is worked out below the columns */
  totals: Totals
  /** what the values are, for what can be worked out */
  totalType: (col: string) => PropertyType | undefined
  onTotal: (col: string, total?: Total) => void
  /** for a property that becomes one more column */
  newColumn?: NewColumn
  /** for a property that gets another name */
  renamed?: RenamedColumn
  /** back to the columns of the view */
  onReset?: () => void
}

/** The widths of a table: as its values need, until one was chosen. From then on the last column has
 *  the rest of the page. */
export function useWidths(columns: string[], chars: ReturnType<typeof columnWidths>, widths: Widths, onWidths: (widths: Widths) => void, more = false) {
  const row = useRef<HTMLTableRowElement>(null)
  // while one is dragged: all of them before that, and now
  const before = useRef<Widths>({})
  const [dragged, setDragged] = useState<Widths | null>(null)
  const all = [TITLE, ...columns]
  const now = dragged ?? widths
  const fixed = Object.keys(now).length > 0
  const css = all.map((c, i) => {
    const px = setFor(now, c)
    return px ? `${px}px` : `calc(${i ? chars.columns[i - 1] : chars.title}ch + 24px)`
  })
  // all at once: the others stay as they are when one is changed. Only the last has none of its
  // own, or the table would not fit the page any more when another gets wider
  const start = (col: string | null) => {
    const key = (col ?? TITLE).toLowerCase()
    before.current = Object.fromEntries([...row.current!.cells].slice(0, all.length).flatMap((cell, i) => {
      const name = all[i].toLowerCase()
      return i < all.length - 1 || name === key ? [[name, Math.round(cell.getBoundingClientRect().width)]] : setFor(widths, name) ? [[name, widths[name]]] : []
    }))
  }
  const changed = (col: string | null, by: number) => {
    const key = (col ?? TITLE).toLowerCase()
    return { ...before.current, [key]: Math.max(MIN_WIDTH, Math.round(before.current[key] + by)) }
  }
  return {
    row,
    start,
    drag: (col: string | null, by: number) => setDragged(changed(col, by)),
    end: (col: string | null, by: number) => {
      setDragged(null)
      if (by) onWidths({ ...widths, ...changed(col, by) })
    },
    fixed,
    /** about how wide a column is, for screen readers */
    of: (col: string | null, chars: number) => setFor(now, col ?? TITLE) ?? chars * 8 + 24,
    style: fixed ? { tableLayout: 'fixed' as const, minWidth: `calc(${[...css, ...(more ? [ADD_WIDTH] : [])].join(' + ')})` } : undefined,
    cols: fixed && <colgroup>{css.map((w, i) => <col key={all[i]} style={i < all.length - 1 ? { width: w } : undefined} />)}{more && <col style={{ width: ADD_WIDTH }} />}</colgroup>,
  }
}

export function ColumnHeads({ title, columns, types, chars, sort, viewSort, sizing, auto, actions }: { title: string; columns: string[]; types: (PropertyType | undefined)[]; chars: ReturnType<typeof columnWidths>; sort: Sort[]; viewSort: Sort[]; sizing: ReturnType<typeof useWidths>; auto: boolean; actions: ColumnActions }) {
  const drag = useReorder(columns, actions.onColumns)
  const common = { sort, viewSort, sizing, actions, onAutoWidths: auto ? undefined : () => actions.onWidths({}) }
  return (
    <thead>
      <tr ref={sizing.row}>
        <ColumnHead {...common} name={title} col={null} width={chars.title} />
        {columns.map((c, i) => (
          <ColumnHead
            {...common}
            key={c}
            name={c}
            col={c}
            type={types[i] ?? 'text'}
            width={chars.columns[i]}
            drag={drag(i)}
            onMove={(by) => actions.onColumns(placed(columns, i, i + by))}
            first={i === 0}
            last={i === columns.length - 1}
            onHide={columns.length > 1 ? () => actions.onColumns(columns.filter((x) => x !== c)) : undefined}
          />
        ))}
        {actions.newColumn && <AddColumn column={actions.newColumn} />}
      </tr>
    </thead>
  )
}

/** The head of a column. A click sorts by it, with Shift after the columns before. */
function ColumnHead({ name, col, type, width, sort, viewSort, sizing, drag, first, last, onMove, onHide, onAutoWidths, actions }: { name: string; col: string | null; type?: PropertyType; width: number; sort: Sort[]; viewSort: Sort[]; sizing: ReturnType<typeof useWidths>; drag?: object; first?: boolean; last?: boolean; onMove?: (by: number) => void; onHide?: () => void; onAutoWidths?: () => void; actions: ColumnActions }) {
  const { button, menu, place, setPlace, open, style } = useFloatingMenu(230, 340)
  // the menu shows what can be worked out
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const report = useRef<Element | null>(null)
  const total = col === null ? undefined : setFor(actions.totals, col)
  const at = sort.findIndex((s) => sameColumn(s.by, col))
  const on = at >= 0 ? sort[at] : undefined
  const from = useRef<number | null>(null)
  const rtl = document.documentElement.dir === 'rtl'
  const by = (x: number) => (from.current === null ? 0 : (x - from.current) * (rtl ? -1 : 1))
  const item = (icon: React.ReactNode, text: string, run: () => void, disabled = false, chosen?: boolean) => (
    <button className="menu-item" aria-pressed={chosen} disabled={disabled} onClick={() => {
      const heads = button.current?.closest('tr')
      setPlace(null)
      button.current?.focus({ preventScroll: true })
      run()
      // a hidden column takes the focus with it
      requestAnimationFrame(() => { if (document.activeElement === document.body) heads?.querySelector('button')?.focus({ preventScroll: true }) })
    }}>{icon} {text}</button>
  )
  return (
    <th scope="col" ref={keepSelection} aria-label={name} data-num={type === 'number' || undefined} data-open={open || undefined} aria-sort={on ? (on.reverse ? 'descending' : 'ascending') : undefined} {...drag}>
      <button className="sort-head" style={sizing.fixed ? undefined : { minWidth: `${width}ch` }} title={tr('Sort by {name}', { name })} aria-label={name} onClick={(e) => actions.onSort(nextSort(sort, viewSort, col, e.shiftKey))}>
        {type && <PropIcon type={type} />}
        <span>{name}</span>
        {on && (on.reverse ? <ArrowDown size={13} aria-hidden="true" /> : <ArrowUp size={13} aria-hidden="true" />)}
        {on && sort.length > 1 && <small>{at + 1}</small>}
      </button>
      <button ref={button} className="head-menu-btn" title={tr('Column “{name}”', { name })} aria-label={tr('Column “{name}”', { name })} aria-expanded={open} onClick={(e) => { setAdding(false); setRenaming(false); setPlace(open ? null : e.currentTarget.getBoundingClientRect()) }}><ChevronDown size={14} aria-hidden="true" /></button>
      <span
        className="head-resize"
        role="separator"
        aria-orientation="vertical"
        aria-valuemin={MIN_WIDTH}
        aria-valuenow={sizing.of(col, width)}
        aria-label={tr('Width of “{name}”: arrow left or right', { name })}
        title={tr('Drag to change the width')}
        tabIndex={0}
        // (not the head itself)
        draggable
        onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
        onPointerDown={(e) => {
          if (e.button) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          from.current = e.clientX
          sizing.start(col)
        }}
        onPointerMove={(e) => { if (from.current !== null) sizing.drag(col, by(e.clientX)) }}
        onPointerUp={(e) => { sizing.end(col, by(e.clientX)); from.current = null }}
        onPointerCancel={() => { sizing.end(col, 0); from.current = null }}
        onKeyDown={(e) => {
          const step = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0
          if (!step) return
          e.preventDefault()
          e.stopPropagation()
          sizing.start(col)
          sizing.end(col, rtl ? -step : step)
        }}
      />
      {place && createPortal(
        <div ref={menu} className="menu head-menu" role="group" aria-label={tr('Column “{name}”', { name })} style={style} onClick={(e) => e.stopPropagation()}>
          {renaming && col !== null && actions.renamed ? <RenameForm name={col} column={actions.renamed} onDone={(to) => { setPlace(null); setTimeout(() => focusHead(report.current, to)) }} /> : adding && col !== null ? <>
            {[undefined, ...totalsFor(actions.totalType(col))].map((t) => <span key={t ?? ''}>{item(t === total ? <Check size={15} aria-hidden="true" /> : <i className="no-icon" />, t ? totalName(t, actions.totalType(col)) : tr('Nothing'), () => actions.onTotal(col, t), false, t === total)}</span>)}
          </> : <>
          {item(<ArrowUp size={15} aria-hidden="true" />, tr('Sort ascending'), () => actions.onSort([{ by: col, reverse: false }]))}
          {item(<ArrowDown size={15} aria-hidden="true" />, tr('Sort descending'), () => actions.onSort([{ by: col, reverse: true }]))}
          {!on && sort !== BY_TITLE && item(<ListPlus size={15} aria-hidden="true" />, tr('Then sort by this'), () => actions.onSort([...sort, { by: col, reverse: false }]))}
          {actions.onSaveSort && item(<Save size={15} aria-hidden="true" />, tr('Save this order for everyone'), actions.onSaveSort)}
          <div className="menu-sep" />
          {onMove && item(<ArrowLeft size={15} aria-hidden="true" />, tr('Move to the left'), () => onMove(rtl ? 1 : -1), rtl ? last : first)}
          {onMove && item(<ArrowRight size={15} aria-hidden="true" />, tr('Move to the right'), () => onMove(rtl ? -1 : 1), rtl ? first : last)}
          {col !== null && actions.renamed?.can(col) && <button className="menu-item" onClick={() => { report.current = button.current?.closest('[data-macro]') ?? null; setRenaming(true) }}><Pencil size={15} aria-hidden="true" /> {tr('Rename…')}</button>}
          {onHide && item(<EyeOff size={15} aria-hidden="true" />, tr('Hide this column'), onHide)}
          {onAutoWidths && item(<MoveHorizontal size={15} aria-hidden="true" />, tr('Automatic widths'), onAutoWidths)}
          {col !== null && <button className="menu-item" onClick={() => { setAdding(true); requestAnimationFrame(() => menu.current?.querySelector('button')?.focus()) }}><Sigma size={15} aria-hidden="true" /> {tr('Calculate…')}</button>}
          {actions.onReset && item(<RotateCcw size={15} aria-hidden="true" />, tr('Columns as in the view'), actions.onReset)}
          </>}
        </div>, document.body)}
    </th>
  )
}

/** Which columns to show, and in what order. */
export function ColumnsMenu({ columns, known, onColumns, onReset, newColumn }: { columns: string[]; known: string[]; onColumns: (columns: string[]) => void; onReset?: () => void; newColumn?: NewColumn }) {
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const all = [...columns, ...known].filter((c, i, list) => list.findIndex((x) => same(x, c)) === i).map((name, i) => ({ name, on: i < columns.length }))
  const save = (next: typeof all) => {
    const shown = next.filter((c) => c.on).map((c) => c.name)
    if (shown.length) onColumns(shown)
  }
  const drag = useReorder(all, save)
  return (
    <span className="columns-menu" ref={keepSelection}>
      <Popover open={open} onOpen={(o) => { setOpen(o); setAdding(false) }} title={tr('Columns')} icon={<Columns3 size={15} />}>
        {adding && newColumn ? <ColumnForm column={newColumn} onDone={() => setAdding(false)} /> : <>
        {all.map((c, i) => (
          <PickRow key={c.name} name={c.name} on={c.on} onToggle={() => save(all.map((x) => (x === c ? { ...x, on: !x.on } : x)))} onMove={(by) => all[i + by] && save(placed(all, i, i + by))} drag={drag(i)}>{c.name}</PickRow>
        ))}
        {all.some((c) => !c.on) && <><div className="menu-sep" /><button className="menu-item" onClick={() => onColumns(all.map((c) => c.name))}><Eye size={15} aria-hidden="true" /> {tr('Show all')}</button></>}
        {onReset && <><div className="menu-sep" /><button className="menu-item" onClick={onReset}><RotateCcw size={15} aria-hidden="true" /> {tr('Columns as in the view')}</button></>}
        {newColumn && <><div className="menu-sep" /><button className="menu-item" onClick={() => setAdding(true)}><Plus size={15} aria-hidden="true" /> {tr('New column…')}</button></>}
        </>}
      </Popover>
    </span>
  )
}
