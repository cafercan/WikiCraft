// What is worked out below a column of a properties report, and the table as a CSV file.

import { locale, t as tr } from '../i18n'
import { formatDateOnly, type PropertyType } from '../api'
import { find, nameFromList, nameInList, same, typeOf, valuesOf, type ReportRow } from './reportRows'

/** What can be below a column. */
export type Total = 'filled' | 'empty' | 'different' | 'sum' | 'average' | 'min' | 'max'

/** By the column's name in lower case. */
export type Totals = Record<string, Total>

const ALL: Total[] = ['filled', 'empty', 'different', 'sum', 'average', 'min', 'max']

/** The parameter `totals`: `Budget:sum, Status:filled`. */
export const parseTotals = (s: string | undefined): Totals => Object.fromEntries((s ?? '').split(',').flatMap((t) => {
  const [, name, total] = t.match(/^\s*(.+):(\w+)\s*$/) ?? []
  return name && ALL.includes(total as Total) ? [[nameFromList(name).toLowerCase(), total as Total]] : []
}))
export const totalsParam = (totals: Totals) => Object.entries(totals).map(([name, total]) => `${nameInList(name)}:${total}`).join(', ')

/** The totals that make sense for a type. */
export const totalsFor = (type?: PropertyType): Total[] => (type === 'number' ? ['sum', 'average', 'min', 'max', 'filled', 'empty'] : type === 'date' ? ['min', 'max', 'filled', 'empty', 'different'] : ['filled', 'empty', 'different'])

export const totalName = (total: Total, type?: PropertyType) => ({
  filled: tr('Filled in'),
  empty: tr('Empty'),
  different: tr('Different values'),
  sum: tr('Sum'),
  average: tr('Average'),
  min: type === 'date' ? tr('Earliest') : tr('Smallest'),
  max: type === 'date' ? tr('Latest') : tr('Largest'),
})[total]

const DAY = /^\d{4}-\d{2}-\d{2}$/
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i
/** `1.200` in a table is one thousand two hundred in some countries: not to be guessed. */
const UNCLEAR = /^-?[1-9]\d{0,2}(\.\d{3})+$/
const valueOf = (r: ReportRow, col: string) => String(find(r.values, col)?.value ?? find(r.properties, col) ?? '').trim()
const decimals = (n: string) => {
  const [digits, power] = n.toLowerCase().split('e')
  return Math.max(0, (digits.split('.')[1]?.length ?? 0) - Number(power ?? 0))
}

/** The type that a column is worked out as. Values from tables in the pages have none: they are
 *  numbers or days when all of them can be read as such. */
export function totalType(rows: ReportRow[], col: string): PropertyType | undefined {
  const type = typeOf(rows, col)
  if (type) return type
  const values = rows.map((r) => valueOf(r, col)).filter(Boolean)
  return !values.length ? undefined : values.every((v) => NUMBER.test(v) && !UNCLEAR.test(v)) ? 'number' : values.every((v) => DAY.test(v)) ? 'date' : undefined
}

/** The text below a column for these rows; '' when there is nothing to work out, or when a value
 *  can't be read: a sum without it would be wrong. */
export function totalOf(rows: ReportRow[], col: string, total: Total, type: PropertyType | undefined, list: boolean): string {
  const texts = rows.map((r) => (find(r.properties, col) ?? '').trim())
  if (total === 'filled') return texts.filter(Boolean).length.toLocaleString()
  if (total === 'empty') return texts.filter((t) => !t).length.toLocaleString()
  if (total === 'different') return new Set(rows.flatMap((r) => valuesOf(r, col, list)).filter(Boolean).map((v) => v.toLowerCase())).size.toLocaleString()
  const values = rows.map((r) => valueOf(r, col)).filter(Boolean)
  if (type === 'date') {
    const days = values.every((v) => DAY.test(v)) ? values.sort() : []
    return days.length && (total === 'min' || total === 'max') ? formatDateOnly(total === 'min' ? days[0] : days[days.length - 1]) : ''
  }
  if (!values.length || !values.every((v) => NUMBER.test(v)) || rows.some((r) => !find(r.values, col) && UNCLEAR.test(valueOf(r, col)))) return ''
  const numbers = values.map(Number)
  if (total === 'min' || total === 'max') return numbers.reduce((a, b) => (total === 'min' ? Math.min(a, b) : Math.max(a, b))).toLocaleString(undefined, { maximumFractionDigits: 20 })
  // (0.1 + 0.2 is 0.3 here)
  const digits = Math.min(19, values.reduce((n, v) => Math.max(n, decimals(v)), 0))
  const sum = numbers.reduce((a, b) => a + b, 0)
  return total === 'sum' ? sum.toLocaleString(undefined, { maximumFractionDigits: digits }) : (sum / numbers.length).toLocaleString(undefined, { maximumFractionDigits: Math.max(2, digits + 1) })
}

/** How spreadsheets of the reader's country read a CSV file: where numbers have a comma, and in
 *  Switzerland, a semicolon is between the cells. */
export function csvStyle(language: string) {
  const decimal = new Intl.NumberFormat(language).formatToParts(1.5).find((p) => p.type === 'decimal')?.value === ',' ? ',' : '.'
  return { decimal, separator: decimal === ',' || /-(CH|LI)\b/i.test(language) ? ';' : ',' }
}

/** The language for a CSV file: the browser's, or that of the wiki when the browser is in English and
 *  only the wiki's has a comma in numbers (an English browser on a German computer). Other languages
 *  are taken as they are: Swiss German has a point, though German has a comma. */
const csvLanguage = () => {
  const wiki = locale().split('-')[0]
  return /^en\b(?!-(CH|LI)\b)/i.test(navigator.language) && csvStyle(wiki).decimal === ',' ? wiki : navigator.language
}

/** The rows as a CSV file, with the titles first. */
export function csvOf(rows: ReportRow[], title: string, columns: string[], language = csvLanguage()) {
  const { decimal, separator } = csvStyle(language)
  const cell = (text: string) => {
    // a spreadsheet would run a text that starts like a formula
    const safe = /^[=+\-@\t\r]/.test(text) && !NUMBER.test(text) ? `'${text}` : text
    return /["\r\n;,]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }
  const value = (r: ReportRow, c: string) => {
    const typed = find(r.values, c)
    return typed?.type === 'number' && typed.value !== null ? cellNumber(String(typed.value)) : cell(find(r.properties, c) ?? '')
  }
  const cellNumber = (n: string) => n.replace('.', decimal)
  const lines = [[title, ...columns].map(cell), ...rows.map((r) => [cell(r.page.title), ...columns.map((c) => value(r, c))])]
  // (the mark at the start tells spreadsheets that it is UTF-8)
  return '\ufeff' + lines.map((l) => l.join(separator)).join('\r\n') + '\r\n'
}

/** The rows of a grouped table in the order of its groups, each once. */
export const rowsOnce = (groups: { rows: ReportRow[] }[]) => [...new Set(groups.flatMap((g) => g.rows))]

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'report'}.csv`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** The totals with one changed; `undefined`: none. */
export function withTotal(totals: Totals, col: string, total: Total | undefined): Totals {
  const { [Object.keys(totals).find((k) => same(k, col)) ?? '']: _, ...others } = totals
  return total ? { ...others, [col.toLowerCase()]: total } : others
}
