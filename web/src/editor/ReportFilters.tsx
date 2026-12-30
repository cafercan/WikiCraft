// What a reader looks for in a properties report: a search field, and a button for each property
// to filter by. The rows are filtered here; only an editor can make it the filter of the view.

import { startTransition, useEffect, useRef, useState } from 'react'
import { ChevronDown, Plus, Search, X } from 'lucide-react'
import { t as tr } from '../i18n'
import { formatDateOnly } from '../api'
import { Popover } from '../components/Popover'
import { NumberInput, PropIcon } from '../components/PageProperties'
import { keepSelection } from './ReportPaging'
import { find, isList, same, typeOf, valuesOf, type ReportRow } from './reportRows'

/** One of these values ('': none), or a number or day in a range. */
export interface Filter {
  values?: string[]
  from?: string
  to?: string
}

/** The reader's filters, by property. */
export type Filters = Record<string, Filter>

const isRange = (type?: string) => type === 'date' || type === 'number'
const isSet = (f?: Filter) => !!f && !!(f.values?.length || f.from || f.to)

/** What a reader chose for each view of a report, remembered in the browser. */
export function useOwn<T>(kind: string, id: string | undefined, view: string) {
  const key = `wc-${kind}-${id}`
  const [all, setAll] = useState<Record<string, T>>(() => {
    try {
      const saved: unknown = JSON.parse((id && localStorage.getItem(key)) || '{}')
      return saved && typeof saved === 'object' ? saved as Record<string, T> : {}
    } catch {
      return {}
    }
  })
  const save = (now: Record<string, T>) => {
    setAll(now)
    if (!id) return
    if (Object.keys(now).length) localStorage.setItem(key, JSON.stringify(now))
    else localStorage.removeItem(key)
  }
  const setOwn = (own?: T) => {
    const { [view]: _, ...others } = all
    save(own === undefined ? others : { ...others, [view]: own })
  }
  /** The view has another name now, or (null) is gone. */
  const move = (from: string, to: string | null) => {
    const { [from]: moved, ...others } = all
    if (moved && from !== to) save(to === null ? others : { ...others, [to]: moved })
  }
  return [all[view], setOwn, move] as const
}

export function useReportFilters(id: string | undefined, view: string) {
  const [filters, setOwn, move] = useOwn<Filters>('filter', id, view)
  const setFilters = (next: Filters) => {
    const set = Object.fromEntries(Object.entries(next).filter(([, f]) => isSet(f)))
    setOwn(Object.keys(set).length ? set : undefined)
  }
  return [filters ?? {}, setFilters, move] as const
}

/** Upper and lower case, accents and the Turkish ı don't matter for a search. */
const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i')

/** The rows that have every word of the search in their title or in one of these properties. */
export function searchRows(rows: ReportRow[], search: string, columns: string[]) {
  const words = plain(search).split(/\s+/).filter(Boolean)
  if (!words.length) return rows
  return rows.filter((r) => {
    const text = plain([r.page.title, ...columns.flatMap((c) => {
      const value = find(r.properties, c) ?? ''
      // a day is found as it is written here too
      return find(r.values, c)?.type === 'date' && value ? [value, formatDateOnly(value)] : [value]
    })].join('\n'))
    return words.every((w) => text.includes(w))
  })
}

/** The rows that meet the filters, or all of them but the one of the property `except`. What a
 *  property holds is decided by `all` rows of the report. */
export function filterRows(rows: ReportRow[], all: ReportRow[], filters: Filters, except?: string) {
  const tests = Object.entries(filters).filter(([c]) => except === undefined || !same(c, except)).map(([c, f]) => {
    const type = typeOf(all, c)
    const list = isList(all, c)
    return (r: ReportRow) => {
      if (f.values?.length) return valuesOf(r, c, list).some((v) => f.values!.some((x) => same(x, v)))
      // (a value from a table in the page has no type)
      const value = find(r.values, c)?.value ?? find(r.properties, c)
      if (value === undefined || value === '' || (type === 'number' ? Number.isNaN(Number(value)) : !/^\d{4}-\d{2}-\d{2}$/.test(String(value)))) return false
      if (type === 'number') return (!f.from || Number(value) >= Number(f.from)) && (!f.to || Number(value) <= Number(f.to))
      return (!f.from || String(value) >= f.from) && (!f.to || String(value) <= f.to)
    }
  })
  return tests.length ? rows.filter((r) => tests.every((t) => t(r))) : rows
}

/** The conditions of a view with the reader's filters added; null when one can't be written as
 *  a condition. */
export function conditionsWith(where: string, filters: Filters): string | null {
  let conditions = where.split(';').map((c) => c.trim()).filter(Boolean)
  for (const [key, f] of Object.entries(filters)) {
    if (/[=~<>!;]/.test(key)) return null
    if (f.values?.length) {
      if (f.values.some((v) => /[;|]|^"|"$/.test(v))) return null
      // fewer of the values that the view already asks for
      conditions = conditions.filter((c) => {
        const at = c.indexOf('=')
        if (at < 0 || !same(c.slice(0, at).trim(), key)) return true
        const before = c.slice(at + 1).split('|').map((v) => v.trim())
        return !f.values!.every((v) => before.some((b) => same(b, v)))
      })
      // (no value comes last: `Done | `)
      conditions.push(`${key} = ${[...f.values].sort((a, b) => Number(!a) - Number(!b)).join(' | ')}`.trim())
    } else {
      if (f.from) conditions.push(`${key} >= ${f.from}`)
      if (f.to) conditions.push(`${key} <= ${f.to}`)
    }
  }
  return conditions.join('; ')
}

/** The properties that get a button without being asked for: those with few different values, and
 *  days. */
function offered(rows: ReportRow[], columns: string[]) {
  return columns.filter((c) => {
    const type = typeOf(rows, c)
    if (type === 'date') return true
    if (isRange(type) || type === 'url' || type === 'file' || type === 'page') return false
    const list = isList(rows, c)
    const values = new Set(rows.flatMap((r) => valuesOf(r, c, list)))
    if (values.size < 2) return false
    return type === 'select' || type === 'multiselect' || type === 'user' || list || (values.size <= Math.min(15, rows.length / 2) && [...values].every((v) => v.length <= 40))
  }).slice(0, 4)
}

/** `value` is the text at first. A long table is slow to draw: a letter is there at once, and the
 *  rows follow when nothing more is typed. */
export function ReportSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [text, setText] = useState(value)
  const type = (next: string) => {
    setText(next)
    startTransition(() => onChange(next))
  }
  return (
    <span className="report-search" ref={keepSelection}>
      <Search size={14} aria-hidden="true" />
      <input className="input" aria-label={tr('Search this report')} placeholder={tr('Search…')} value={text} onChange={(e) => type(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); else if (e.key === 'Escape' && text) { e.stopPropagation(); type('') } }} />
      {text && <button className="icon-btn" title={tr('Clear')} aria-label={tr('Clear')} onClick={(e) => { type(''); e.currentTarget.parentElement?.querySelector('input')?.focus() }}><X size={13} /></button>}
    </span>
  )
}

/** `rows` are all rows of the report, `found` those with the text that is searched for. `known`
 *  are all its properties, `columns` the ones it shows. */
export function ReportFilters({ rows, found, columns, known, filters, onFilters, label, onSave, children }: { rows: ReportRow[]; found: ReportRow[]; columns: string[]; known: string[]; filters: Filters; onFilters: (filters: Filters) => void; label: (property: string, value: string) => React.ReactNode; onSave?: () => void; children?: React.ReactNode }) {
  const [open, setOpen] = useState('')
  const [picking, setPicking] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // to the values of a property that was just opened
  useEffect(() => {
    if (open) box.current?.querySelector<HTMLElement>('.view-menu input')?.focus({ preventScroll: true })
  }, [open])
  // the button that had the focus can be gone
  const settle = () => requestAnimationFrame(() => {
    if (document.activeElement === document.body) box.current?.querySelector('button')?.focus({ preventScroll: true })
  })
  const active = Object.keys(filters)
  const buttons = [...offered(rows, columns), ...active, ...(open ? [open] : [])].filter((c, i, all) => all.findIndex((x) => same(x, c)) === i)
  const others = [...columns, ...known].filter((c, i, all) => all.findIndex((x) => same(x, c)) === i && !buttons.some((b) => same(b, c)))
  return (
    <div className="report-filters" role="group" aria-label={tr('Filters')} ref={keepSelection}>
      <div ref={box}>
        {buttons.map((c) => {
          const key = active.find((a) => same(a, c)) ?? c
          const f = filters[key]
          return (
            <Popover key={c.toLowerCase()} open={open === c} onOpen={(o) => { setOpen(o ? c : ''); if (!o) settle() }} title={tr('Filter by {name}', { name: c })} look={`filter-btn${f ? ' active' : ''}`} start icon={<><span>{c}{f && <>: {summary(f, typeOf(rows, c))}</>}</span><ChevronDown size={13} aria-hidden="true" /></>}>
              <FilterMenu rows={rows} among={filterRows(found, rows, filters, c)} property={c} filter={f ?? {}} label={label} onChange={(next) => onFilters({ ...filters, [key]: next })} />
            </Popover>
          )
        })}
        {others.length > 0 && (
          <Popover open={picking} onOpen={setPicking} title={tr('Filter by another property')} look="filter-add" start icon={<><Plus size={14} aria-hidden="true" /> {tr('Filter')}</>}>
            {others.map((c) => <button key={c} className="menu-item" onClick={() => { setPicking(false); setOpen(c) }}><PropIcon type={typeOf(rows, c) ?? 'text'} /> {c}</button>)}
          </Popover>
        )}
        {active.length > 0 && <button className="filter-add" onClick={() => { onFilters({}); settle() }}>{tr('Clear')}</button>}
        {active.length > 0 && onSave && <button className="filter-add" title={tr('Makes this the filter of the view')} onClick={onSave}>{tr('Save for everyone')}</button>}
      </div>
      {children}
    </div>
  )
}

function summary(f: Filter, type?: string) {
  if (f.values?.length) {
    const [first, second, ...more] = f.values.map((v) => v || tr('No value'))
    return [first, second].filter(Boolean).join(', ') + (more.length ? ` +${more.length}` : '')
  }
  const text = (v: string) => (type === 'date' ? formatDateOnly(v) : Number(v).toLocaleString())
  return f.from && f.to ? `${text(f.from)} – ${text(f.to)}` : f.from ? `≥ ${text(f.from)}` : `≤ ${text(f.to ?? '')}`
}

function FilterMenu({ rows, among, property, filter, label, onChange }: { rows: ReportRow[]; among: ReportRow[]; property: string; filter: Filter; label: (property: string, value: string) => React.ReactNode; onChange: (filter: Filter) => void }) {
  const [search, setSearch] = useState('')
  const type = typeOf(rows, property)
  if (isRange(type)) {
    const set = (end: 'from' | 'to', value: string) => onChange({ ...filter, [end]: value })
    const field = (end: 'from' | 'to', name: string) => (
      <label className="small" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }}>{name}
        {type === 'date'
          ? <input className="input" type="date" value={filter[end] ?? ''} onChange={(e) => set(end, e.target.value)} />
          : <NumberInput label={name} value={filter[end] ? Number(filter[end]) : null} onChange={(v) => set(end, String(v ?? ''))} />}
      </label>
    )
    return <div className="view-menu-body filter-range">{field('from', type === 'date' ? tr('From') : tr('At least'))}{field('to', type === 'date' ? tr('To') : tr('At most'))}</div>
  }
  const list = isList(rows, property)
  const chosen = filter.values ?? []
  const counts = new Map<string, number>()
  const names = new Map<string, string>()
  for (const v of [...rows.flatMap((r) => valuesOf(r, property, list)), ...chosen]) if (!names.has(v.toLowerCase())) names.set(v.toLowerCase(), v)
  for (const r of among) for (const v of new Set(valuesOf(r, property, list).map((v) => v.toLowerCase()))) counts.set(v, (counts.get(v) ?? 0) + 1)
  const values = [...names.values()].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b, undefined, { numeric: true }))
  const shown = values.filter((v) => plain(v || tr('No value')).includes(plain(search.trim())))
  const on = (v: string) => chosen.some((x) => same(x, v))
  return (
    <>
      {values.length > 8 && <div className="view-menu-body"><input className="input" aria-label={tr('Search values')} placeholder={tr('Search values')} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }} /></div>}
      {shown.slice(0, 200).map((v) => (
        <label key={v} className="menu-item filter-value">
          <input type="checkbox" checked={on(v)} onChange={() => onChange({ values: on(v) ? chosen.filter((x) => !same(x, v)) : [...chosen, v] })} />
          <span className="filter-name">{v ? label(property, v) : tr('No value')}</span>
          <span className="filter-count">{counts.get(v.toLowerCase()) ?? 0}</span>
        </label>
      ))}
      {!shown.length && <div className="view-menu-body faint small">{tr('No results')}</div>}
    </>
  )
}
