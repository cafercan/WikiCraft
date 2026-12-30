// The rows of a properties report, and what a property of theirs holds.

import type { PageProperty } from '../api'

export interface ReportPage {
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

export interface ReportRow {
  page: ReportPage
  properties: Record<string, string>
  values?: Record<string, PageProperty>
  /** the reader may edit the page */
  canEdit?: boolean
}

/** A property by its name, in any case. */
export const find = <T,>(m: Record<string, T> | undefined, col: string): T | undefined => (m ? m[col] ?? Object.entries(m).find(([k]) => k.toLowerCase() === col.toLowerCase())?.[1] : undefined)

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export const parts = (text: string) => text.split(/,\s+/).map((p) => p.trim()).filter(Boolean)

/** Is it a multi-select, a file property, or one with several persons on a page? */
export const holdsSeveral = (rows: ReportRow[], col: string) => rows.some((r) => ['multiselect', 'file'].includes(find(r.values, col)?.type ?? '') || find(r.values, col)?.people)

/** Does this property hold lists: a multi-select, files, several persons, or text like `Ann, Ben`? */
export function isList(rows: ReportRow[], col: string) {
  if (holdsSeveral(rows, col)) return true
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

/** The values that a page has in a property (one: '', when it has none), and so the columns of a
 *  board that it is in. */
export function valuesOf(r: ReportRow, property: string, list: boolean) {
  const text = find(r.properties, property) ?? ''
  const prop = find(r.values, property)
  // not from the text: a name can have a comma
  if (text && prop?.type === 'file') return prop.files?.map((f) => f.filename) ?? [text]
  if (text && prop?.type === 'user') return prop.people?.filter((name) => name !== null) ?? [text]
  return list && text ? parts(text) : [text]
}

/** What is set for a column, in an object by its name in lower case. (Not what every object has:
 *  a column can be called “Constructor”.) */
export const setFor = <T>(all: Record<string, T>, col: string): T | undefined => (Object.hasOwn(all, col.toLowerCase()) ? all[col.toLowerCase()] : undefined)

/** A name in a parameter that lists names or `name:value, …`: it can have a comma itself. (The server
 *  reads them in `names_in`.) */
export const nameInList = (name: string) => name.replace(/[%,]/g, encodeURIComponent)
export const nameFromList = (name: string) => name.replace(/%2C|%25/gi, decodeURIComponent)
export const namesParam = (names: string[]) => names.map(nameInList).join(', ')

/** The type the pages of a report give a property. */
export const typeOf = (rows: ReportRow[], col: string) => rows.map((r) => find(r.values, col)?.type).find(Boolean)
