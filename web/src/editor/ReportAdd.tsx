// What makes a properties report longer and wider: a new page as its next row, and a new property as
// its next column.

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { t as tr } from '../i18n'
import { api, type PropertyData, type PropertyType } from '../api'
import { Popover } from '../components/Popover'
import { PROPERTY_TYPES } from '../components/PageProperties'
import { useFloatingMenu } from '../components/floatingMenu'
import { keepSelection } from './ReportPaging'
import { find, isList, type ReportRow, same, typeOf, valuesOf } from './reportRows'

/** Property types whose value is its text, so that a board or a new page can set it. */
export const canHoldLabel = (type?: string) => type === 'select' || type === 'multiselect' || type === 'text'

/** The value that gives a page the text `name` in a property: people and linked pages are stored by
 *  their id, which a page that has them knows. Undefined when it isn't clear which. */
export function valueFor(rows: ReportRow[], property: string, name: string, type = typeOf(rows, property)): PropertyData | undefined {
  if (!name) return null
  if (!type || canHoldLabel(type) ) return name
  if (type === 'url' && /^(https?:\/\/|mailto:)\S+$/i.test(name)) return name
  if (type === 'number' && /^-?\d+(\.\d+)?$/.test(name)) return Number(name)
  if (type === 'date' && /^\d{4}-\d\d-\d\d$/.test(name) && new Date(`${name}T00:00Z`).toJSON()?.startsWith(name)) return name
  if (type === 'file') return undefined
  const list = isList(rows, property)
  const found = new Set(rows.flatMap((r) => {
    const prop = find(r.values, property)
    const value = prop?.value
    if (value === null || value === undefined || !valuesOf(r, property, list).some((v) => same(v, name))) return []
    if (!Array.isArray(value)) return [value]
    return value.filter((_, i) => same(prop?.people?.[i] ?? '', name))
  }))
  return found.size === 1 ? [...found][0] : undefined
}

/** What a page needs for the conditions of a view: of `Status = Open | Waiting` the first value, and
 *  nothing when a page without one is there too (`Status = Open | `). */
export const wanted = (where: string) => conditions(where).flatMap((c) => (c.op === '=' && c.values.every(Boolean) ? [{ key: c.key, value: c.values[0] }] : []))

/** Can a page with this value in a property ('' for none) be in a view with this filter? */
export const mayHave = (where: string, property: string, value: string) => conditions(where).every((c) => {
  if (!same(c.key, property)) return true
  const named = c.values.some((v) => same(v, value))
  return c.op === '=' ? named : c.op === '!=' ? !named : !!value
})

const conditions = (where: string) => where.split(';').flatMap((c) => {
  const [, key, op, value] = c.match(/^\s*(.*?)\s*(!=|<=|>=|=|~|<|>)(.*)$/) ?? []
  return key ? [{ key, op, values: value.trim().replace(/^"(.*)"$/, '$1').split('|').map((v) => v.trim()) }] : []
})

/** The button above a report that adds a page to it, in one of the `groups` if there are some. */
export function AddRow({ groups, onAdd }: { groups?: string[]; onAdd: (title: string, group: string) => void }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const group = picked !== null && groups?.includes(picked) ? picked : groups?.includes('') ? '' : groups?.[0] ?? ''
  const show = (on: boolean) => {
    setOpen(on)
    setTitle('')
  }
  return (
    <span className="report-add" ref={keepSelection}>
      <Popover open={open} onOpen={show} title={tr('Add a page to this report')} look="btn btn-sm" icon={<><Plus size={14} aria-hidden="true" /> {tr('New')}</>}>
        <form
          className="report-form"
          onKeyDown={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault()
            if (!title.trim()) return
            show(false)
            onAdd(title, group)
          }}
        >
          <input className="input" autoFocus aria-label={tr('Title of the new page')} placeholder={tr('Title')} value={title} onChange={(e) => setTitle(e.target.value)} />
          {groups && groups.length > 1 && (
            <label className="small">{tr('Group')}
              <select className="select" value={group} onChange={(e) => setPicked(e.target.value)}>
                {groups.map((g) => <option key={g} value={g}>{g || tr('No value')}</option>)}
              </select>
            </label>
          )}
          <button className="btn btn-primary btn-sm" disabled={!title.trim()}>{tr('Add')}</button>
        </form>
      </Popover>
    </span>
  )
}

/** What a new column needs: the property's space, the columns there are, and those that pages of
 *  the report have already but that aren't shown. */
export interface NewColumn {
  space: string
  taken: string[]
  hidden: { name: string; type?: PropertyType }[]
  onAdd: (name: string, type: PropertyType) => Promise<boolean>
}

/** The name and type of a new column. */
export function ColumnForm({ column, onDone }: { column: NewColumn; onDone: () => void }) {
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<PropertyType | null>(null)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus({ preventScroll: true }), [])
  const uses = useQuery({
    queryKey: ['space-properties', column.space],
    queryFn: () => api.get<{ key: string; type: PropertyType }[]>(`/spaces/${column.space}/properties`),
    staleTime: 30_000,
  })
  // (as the server writes names)
  const key = name.trim().replace(/\s+/g, ' ')
  const known = column.hidden.find((c) => same(c.name, key))
  const use = uses.data?.find((u) => same(u.key, key))
  const type = known ? known.type ?? 'text' : picked ?? use?.type ?? 'text'
  // the type of a property that the space has isn't there yet
  const waiting = uses.isLoading && !known && !picked
  const taken = column.taken.some((c) => same(c, key))
  return (
    <form
      className="report-form"
      onKeyDown={(e) => { if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation() }}
      onSubmit={async (e) => {
        e.preventDefault()
        if (!key || taken || busy || waiting) return
        setBusy(true)
        if (await column.onAdd(known?.name ?? use?.key ?? key, type)) onDone()
        else setBusy(false)
      }}
    >
      <input ref={input} className="input" maxLength={100} list="report-column-names" aria-label={tr('Name of the new column')} placeholder={tr('Property name')} value={name} onChange={(e) => setName(e.target.value)} />
      <datalist id="report-column-names">
        {uses.data?.filter((u) => !column.taken.some((c) => same(c, u.key))).map((u) => <option key={u.key} value={u.key} />)}
      </datalist>
      <select className="select" aria-label={tr('Property type')} value={type} disabled={!!known} onChange={(e) => setPicked(e.target.value as PropertyType)}>
        {PROPERTY_TYPES.map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
      </select>
      {taken && <div className="small form-error">{tr('This table already has a column with that name.')}</div>}
      <button className="btn btn-primary btn-sm" disabled={!key || taken || busy || waiting}>{tr('Add')}</button>
    </form>
  )
}

/** The pages of a report whatever the filter of the view is, for a new name of a column. */
export interface RenamedColumn {
  /** which report it is */
  report: string
  /** is it a property, not only a row of tables in the pages? */
  can: (name: string) => boolean
  /** loads them */
  pages: () => Promise<ReportRow[]>
  taken: string[]
  onRename: (name: string, to: string, pages: string[]) => Promise<boolean>
}

/** Gives the property `name` another name on all pages of a report. */
export function RenameForm({ name, column, onDone }: { name: string; column: RenamedColumn; onDone: (to: string) => void }) {
  const [text, setText] = useState(name)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [])
  const all = useQuery({ queryKey: ['report-props', 'rename', column.report, name], queryFn: column.pages, staleTime: 0, gcTime: 0, retry: false })
  const having = (all.data ?? []).filter((r) => find(r.values, name))
  const mine = having.filter((r) => r.canEdit)
  // from a table in the text of the page
  const inText = (all.data ?? []).filter((r) => !find(r.values, name) && find(r.properties, name) !== undefined).length
  const kept = having.length - mine.length + inText
  const to = text.trim().replace(/\s+/g, ' ')
  const taken = !same(to, name) && (column.taken.some((c) => same(c, to)) || mine.some((r) => find(r.properties, to) !== undefined))
  // a filter could not name it
  const wrong = /[=~<>!;]/.test(to)
  const ready = !!to && to !== name && !taken && !wrong && !busy && mine.length > 0
  return (
    <form
      className="report-form"
      onKeyDown={(e) => { if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation() }}
      onSubmit={async (e) => {
        e.preventDefault()
        if (!ready) return
        setBusy(true)
        if (await column.onRename(name, to, mine.map((r) => r.page.id))) onDone(to)
        else setBusy(false)
      }}
    >
      <input ref={input} className="input" maxLength={100} aria-label={tr('New name of “{name}”', { name })} value={text} onChange={(e) => setText(e.target.value)} />
      {taken && <div className="small form-error">{tr('The pages already have a property with that name.')}</div>}
      {wrong && <div className="small form-error">{tr('The name can’t have one of these: {characters}', { characters: '= ~ < > ! ;' })}</div>}
      {all.error && <div className="small form-error">{all.error.message}</div>}
      {all.data && <div className="small faint">
        {tr('Pages that change: {count}', { count: mine.length })}. {having.length > mine.length && <>{tr('Pages that you can’t edit keep it: {count}', { count: having.length - mine.length })}. </>}{inText > 0 && <>{tr('Pages that have it in a table of their text keep it: {count}', { count: inText })}. </>}{kept > 0 && <>{tr('This column will be empty for the pages that keep the old name, and a filter by it takes them for pages without a value.')} </>}
        {tr('The views of this report follow; other reports that name it aren’t changed.')}
      </div>}
      <button className="btn btn-primary btn-sm" disabled={!ready}>{tr('Rename')}</button>
    </form>
  )
}

/** The end of the heads: a button for one more column. */
export function AddColumn({ column }: { column: NewColumn }) {
  const { button, menu, place, setPlace, open, style } = useFloatingMenu(250, 170, true)
  return (
    <td className="head-add" ref={keepSelection}>
      <button ref={button} title={tr('New column')} aria-label={tr('New column')} aria-expanded={open} onClick={(e) => setPlace(open ? null : e.currentTarget.getBoundingClientRect())}><Plus size={15} aria-hidden="true" /></button>
      {place && createPortal(
        <div ref={menu} className="menu head-menu" role="group" aria-label={tr('New column')} style={{ ...style, width: 250 }} onClick={(e) => e.stopPropagation()}>
          <ColumnForm column={column} onDone={() => { setPlace(null); button.current?.focus({ preventScroll: true }) }} />
        </div>, document.body)}
    </td>
  )
}
