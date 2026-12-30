// The end of a properties report: how many pages it has, and the pages of a long table.

import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { t as tr } from '../i18n'

/** How many rows a reader can have on a page of a table. */
export const pagerSizes = [25, 50, 100, 500]

/** The numbers to show: the first, the last and those around the current one (null: a gap). */
export function pageNumbers(page: number, pages: number) {
  const near = [...Array(pages).keys()].filter((n) => n === 0 || n === pages - 1 || Math.abs(n - page) <= 1)
  return near.flatMap((n, i) => {
    const before = near[i - 1] ?? n - 1
    // a gap of one page is that page
    return n - before === 1 ? [n] : n - before === 2 ? [n - 1, n] : [null, n]
  })
}

/** Paper has no buttons: a printed table has all its rows. */
export function usePrinting() {
  const [printing, setPrinting] = useState(false)
  useEffect(() => {
    // at once: the browser prints right after the event
    const start = () => flushSync(() => setPrinting(true))
    const end = () => setPrinting(false)
    window.addEventListener('beforeprint', start)
    window.addEventListener('afterprint', end)
    return () => {
      window.removeEventListener('beforeprint', start)
      window.removeEventListener('afterprint', end)
    }
  }, [])
  return printing
}

/** The cards that a column of a board and the rows that a group of a table show at first. */
export const AT_FIRST = 50

/** What a group shows: its first `most`, and the pages that the reader has just put there (`kept`). */
export const shownOf = <T extends { page: { id: string } }>(rows: T[], most: number, kept: string[]) => rows.filter((r, i) => i < most || kept.includes(r.page.id))

/** A click here is not for the editor around the report, which would select the report. (It
 *  listens to the page itself, so React's own events come too late.) */
export function keepSelection(el: HTMLElement | null) {
  if (el) el.onmousedown = (e) => e.stopPropagation()
}

export function ShowMore({ shown, of, onMore }: { shown: number; of: number; onMore: (shown: number) => void }) {
  if (of <= shown) return null
  return <button className="board-add" ref={keepSelection} onClick={() => onMore(shown + AT_FIRST)}><ChevronDown size={14} aria-hidden="true" /> {tr('Show {count} more', { count: Math.min(AT_FIRST, of - shown) })}</button>
}

/** `count` rows, filtered from `of`, and `more` beyond the report's limit; not `complete`: there are more pages than
 *  the server looks at. */
export function ReportFooter({ count, of, more, complete, paged, size, page, onPage, onSize }: { count: number; of?: number; more: number; complete: boolean; paged: boolean; size: number; page: number; onPage: (page: number) => void; onSize: (size: number) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const printing = usePrinting()
  const pages = Math.ceil(count / size)
  const go = (n: number) => {
    onPage(n)
    // the next page is read from its start
    const table = box.current?.parentElement?.querySelector('.macro-table-wrap')
    table?.scrollTo({ top: 0 })
    if (table && table.getBoundingClientRect().top < 130) table.scrollIntoView({ block: 'start' })
  }
  return (
    <div className="report-footer" ref={box}>
      <span>
        {paged && pages > 1 && !printing
          ? tr('{from}–{to} of {count} pages', { from: page * size + 1, to: Math.min(count, (page + 1) * size), count })
          : tr('{count} pages', { count })}
        {of !== undefined && <> · {tr('filtered from {count}', { count: of })}</>}
        {more > 0 && <> · {tr('{count} more match, beyond the limit of this report', { count: more })}</>}
        {!complete && <> · {tr('only the first {max} pages were looked at', { max: 2000 })}</>}
      </span>
      {paged && (
        <span className="report-pager" ref={keepSelection}>
          <label>{tr('Rows per page')}{' '}
            <select className="select" value={size} onChange={(e) => onSize(Number(e.target.value))}>
              {[...new Set([...pagerSizes, size])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          {pages > 1 && (
            <nav aria-label={tr('Pages of the table')}>
              <button aria-label={tr('Previous page')} disabled={page === 0} onClick={() => go(page - 1)}><ChevronLeft size={15} /></button>
              {pageNumbers(page, pages).map((n, i) => n === null
                ? <span key={`gap ${i}`} aria-hidden="true">…</span>
                : <button key={n} aria-current={n === page ? 'page' : undefined} onClick={() => go(n)}>{n + 1}</button>)}
              <button aria-label={tr('Next page')} disabled={page === pages - 1} onClick={() => go(page + 1)}><ChevronRight size={15} /></button>
            </nav>
          )}
        </span>
      )}
    </div>
  )
}
