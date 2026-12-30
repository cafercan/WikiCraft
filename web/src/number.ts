// Numbers as people type them: with a comma or a point, whatever their browser's language is.
// (`<input type="number">` drops a comma in an English browser, and 1,5 becomes 15.)

// (no language: the one that `toLocaleString` shows numbers in, which can be another than
// `navigator.language`)
const separators = (language?: string) => {
  const parts = new Intl.NumberFormat(language, { useGrouping: true }).formatToParts(-1234567.5)
  return { group: parts.find((p) => p.type === 'group')?.value, decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.' }
}

/** 1234567, 1.234.567, 1,234,567, 1 234 567 or, as in India, 12,34,567 */
const WHOLE = /^(\d*|\d{1,3}([., ])(\d{3}\2)*\d{3}|\d{1,2}(,\d{2})*,\d{3})$/

/** The number in a text, or null when it is none. The last of two different separators is the
 *  decimal one. Only a single one before three digits is unclear: `1.200` is what it is in the
 *  language, everything else is the same in all of them. */
export function parseNumber(text: string, language?: string): number | null {
  const [, sign, body, power = ''] = text.trim().replace(/\u2212/g, '-').replace(/[\s'\u2019_]/g, ' ').match(/^([+-]?)([\d., ]*\d[\d., ]*)(e[+-]?\d+)?$/i) ?? []
  if (!body) return null
  let whole = body
  let rest = ''
  const at = Math.max(body.lastIndexOf('.'), body.lastIndexOf(','))
  if (at >= 0) {
    const [before, after] = [body.slice(0, at), body.slice(at + 1)]
    const thousands = before.includes(body[at]) || (/^[1-9]\d{0,2}$/.test(before) && /^\d{3}$/.test(after) && separators(language).group === body[at])
    if (!thousands) [whole, rest] = [before, after]
  }
  if (!WHOLE.test(whole) || !/^\d*$/.test(rest)) return null
  const n = Number(`${sign}${whole.replace(/\D/g, '') || '0'}.${rest || '0'}${power}`)
  return Number.isFinite(n) ? n : null
}

/** A number to edit: with the decimal separator of the language, and nothing between the thousands. */
export const editableNumber = (n: number, language?: string) => String(n).replace('.', separators(language).decimal === ',' ? ',' : '.')
