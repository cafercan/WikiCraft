import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/react'
import type { Transaction } from '@tiptap/pm/state'
import { ArrowDown, ArrowDownToLine, ArrowLeft, ArrowLeftToLine, ArrowRight, ArrowRightToLine, ArrowUp, ArrowUpToLine, Check, Copy, Eraser, MoreHorizontal, MoreVertical, PanelLeft, PanelRight, PanelTop, Trash2, type LucideIcon } from 'lucide-react'
import { t } from '../i18n'
import { useFloatingMenu } from '../components/floatingMenu'
import { BLOCK_ID_ATTR } from './BlockIds'
import { canInsert, canMove, clearLine, deleteLine, duplicateLine, insertLine, isApart, isHeader, lineAt, lineOf, moveLine, placeLine, places, toggleHeader, type Axis, type Line } from './tableLines'

/** The id of the first block in the table cell at `el`, or null outside the tables of this editor. */
function cellBlock(editor: Editor, el: Element | null): string | null {
  const td = el?.closest('td, th')
  if (!td || td.closest('.ProseMirror') !== editor.view.dom) return null
  // (tables of a report or macro aren't text of this page)
  const pos = editor.view.posAtDOM(td, 0, 1)
  if (pos < 0 || pos > editor.state.doc.content.size || !lineAt(editor.state.doc, pos, 'row')) return null
  const $pos = editor.state.doc.resolve(pos)
  for (let d = $pos.depth; d > 0; d--) {
    if (/^table(Cell|Header)$/.test($pos.node(d).type.name)) return editor.view.nodeDOM($pos.before(d)) === td ? ($pos.node(d).firstChild?.attrs[BLOCK_ID_ATTR] ?? null) : null
  }
  return null
}

/** The blocks by which the row and the column at a place in the cell `el` are known. Of a merged cell
 *  that is the one of its rows and columns at that place, by a cell that begins there. */
function linesAt(editor: Editor, el: Element | null, x: number, y: number): Record<Axis, string> | null {
  const id = cellBlock(editor, el)
  const td = el?.closest<HTMLTableCellElement>('td, th')
  const table = td?.closest('table')
  if (!id || !td || !table) return null
  const lines = { row: id, column: id }
  const own = td.closest('tr')
  // (a row in which only merged cells begin can be too low to point at)
  if (td.rowSpan > 1 && own && own.getBoundingClientRect().height > 8) {
    const tr = [...table.rows].slice(own.rowIndex).find((tr) => y < tr.getBoundingClientRect().bottom)
    if (tr && tr !== own) lines.row = cellBlock(editor, tr.cells[0] ?? null) ?? id
  }
  if (td.colSpan > 1) {
    let best = td
    for (const tr of table.rows) {
      for (const cell of tr.cells) {
        if (cell.colSpan >= best.colSpan) continue
        const at = cell.getBoundingClientRect()
        if (x >= at.left && x < at.right) best = cell
      }
      if (best.colSpan === 1) break
    }
    lines.column = cellBlock(editor, best) ?? id
  }
  return lines
}

/** Where a row or column is in the window: its part of the table that can be seen. */
function rectOf(editor: Editor, { axis, index, map, table, pos }: Line) {
  const dom = (at: number) => {
    const el = editor.view.nodeDOM(at)
    return el instanceof HTMLElement ? el : null
  }
  const cells = Array.from({ length: map.height }, (_, row) => map.map[row * map.width + index])
  let line: HTMLElement | null
  if (axis === 'row') {
    let at = pos + 1
    for (let i = 0; i < index; i++) at += table.child(i).nodeSize
    line = dom(at)
  } else {
    // a cell that isn't merged with the next column has its width
    const single = cells.find((c) => map.findCell(c).right - map.findCell(c).left === 1) ?? cells[0]
    line = dom(pos + 1 + single)
  }
  const whole = line?.closest('table')
  const view = line?.closest('.tableWrapper')
  if (!line || !whole || !view) return null
  const [l, w, v] = [line.getBoundingClientRect(), whole.getBoundingClientRect(), view.getBoundingClientRect()]
  const left = Math.max(axis === 'row' ? w.left : l.left, v.left)
  const right = Math.min(axis === 'row' ? w.right : l.right, v.right)
  // the head of a long table stays in view above its other rows
  const head = whole.querySelector('th, td')!.getBoundingClientRect().top
  const top = axis === 'row' ? l.top : Math.max(w.top, head)
  const bottom = axis === 'row' ? l.bottom : w.bottom
  return right - left > 12 ? { left, right, top, bottom, rtl: getComputedStyle(whole).direction === 'rtl' } : null
}

/** Where the lines of a table begin and end, by the number of lines before: on the page from the top
 *  for rows, from the left for columns. Only for `places`, where no cell is merged across. */
function edgesOf(editor: Editor, { axis, pos, map }: Line, at: number[]) {
  const box = (p: number) => {
    const el = editor.view.nodeDOM(p)
    return el instanceof HTMLElement ? el.getBoundingClientRect() : null
  }
  const edges: { to: number; at: number }[] = []
  if (axis === 'row') {
    const rows = editor.view.nodeDOM(pos + 1)?.parentElement?.children
    for (const to of at) {
      const rect = rows?.[Math.min(to, map.height - 1)]?.getBoundingClientRect()
      if (rect) edges.push({ to, at: to < map.height ? rect.top : rect.bottom })
    }
  } else {
    const first = box(pos + 1 + map.map[0])
    const rtl = !!first && getComputedStyle(editor.view.nodeDOM(pos + 1 + map.map[0]) as HTMLElement).direction === 'rtl'
    for (const to of at) {
      const rect = box(pos + 1 + map.map[Math.min(to, map.width - 1)])
      if (rect) edges.push({ to, at: (to < map.width) === rtl ? rect.right : rect.left })
    }
  }
  return edges
}

/** On a narrow page blocks have no grips, and there is no room for a handle before the table. */
const hasGrips = (root: Element | null | undefined) => {
  const grip = root?.querySelector('.drag-handle')
  return !!grip && getComputedStyle(grip).display !== 'none'
}

/** How far before the table the handle of a row is: beside the grip of a cell's text or of the table,
 *  which is right before them. */
const BEFORE = 28

/** How far the mouse goes before a click becomes dragging. */
const SLACK = 5

/** The handle of a row (at the start of it) or a column (at its top): a click opens its menu, and
 *  dragging moves the row or column. */
function Handle({ editor, axis, blockId, onOpen }: { editor: Editor; axis: Axis; blockId: string; onOpen: (open: boolean) => void }) {
  const line = lineOf(editor.state.doc, blockId, axis)
  const { button, menu, place, setPlace, open, style } = useFloatingMenu(240, line?.index === 0 ? 312 : 270)
  const [rect, setRect] = useState<{ left: number; top: number; width: number; height: number; before: number; under: boolean; away?: boolean; rtl: boolean } | null>(null)
  const layer = useRef<HTMLSpanElement>(null)
  // while dragging: where the line would go, if that is somewhere else
  const [drag, setDrag] = useState<{ to: number | null; at: number } | null>(null)
  const dragging = useRef(false)
  const start = useRef<{ x: number; y: number; stop?: () => void; dragged?: boolean } | null>(null)
  useEffect(() => () => start.current?.stop?.(), [])
  useLayoutEffect(() => {
    let frame = 0
    const put = () => {
      const now = lineOf(editor.state.doc, blockId, axis)
      const at = now && rectOf(editor, now)
      const area = layer.current?.parentElement
      const root = area?.getBoundingClientRect()
      // scrolled under what stays at the top of the page
      const under = !!at && !!area && (at.top + at.bottom) / 2 < (area.closest('.main')?.getBoundingClientRect().top ?? 0) + parseFloat(getComputedStyle(area).getPropertyValue('--sticky-top') || '0')
      // (the column that is dragged can be scrolled out of a wide table, and its handle has to stay)
      setRect((before) => at && root ? { left: at.left - root.left, top: at.top - root.top, width: at.right - at.left, height: at.bottom - at.top, before: hasGrips(area) ? BEFORE : -5, under, rtl: at.rtl } : dragging.current && before ? { ...before, under: true, away: true } : null)
    }
    // (the page is laid out after the update)
    const later = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(put) }
    put()
    editor.on('transaction', later)
    window.addEventListener('scroll', later, true)
    window.addEventListener('resize', later)
    // (pictures that load above the table move it as well)
    const sizes = new ResizeObserver(later)
    sizes.observe(editor.view.dom)
    return () => {
      cancelAnimationFrame(frame)
      sizes.disconnect()
      editor.off('transaction', later)
      window.removeEventListener('scroll', later, true)
      window.removeEventListener('resize', later)
    }
  }, [editor, axis, blockId])
  // the menu goes with its handle when the page changes
  useLayoutEffect(() => { if (open && rect && button.current) setPlace(button.current.getBoundingClientRect()) }, [rect]) // eslint-disable-line react-hooks/exhaustive-deps
  // the handle follows the mouse, but not while its menu is open
  useEffect(() => { onOpen(open || !!drag) }, [open, !!drag]) // eslint-disable-line react-hooks/exhaustive-deps
  // the row or column can be gone, when others edit the page
  const gone = !line
  useEffect(() => { if (gone) setPlace(null) }, [gone, setPlace])

  const run = (change: (tr: Transaction, line: Line) => void) => () => {
    setPlace(null)
    const now = lineOf(editor.state.doc, blockId, axis)
    if (now) {
      const { tr } = editor.state
      change(tr, now)
      // (the cursor can be far away when it isn't put into the line)
      if (tr.docChanged) editor.view.dispatch(tr.selectionSet ? tr.scrollIntoView() : tr)
    }
    editor.view.focus()
  }

  /** Follows the pointer until the button is up. */
  const press = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button || !e.isPrimary) return
    const handle = e.currentTarget
    const point = { x: e.clientX, y: e.clientY }
    const from = { x: e.clientX, y: e.clientY, dragged: false, stop: () => {} }
    start.current?.stop?.()
    start.current = from
    handle.setPointerCapture(e.pointerId)
    let frame = 0
    let known: { doc: unknown; at: number[] } | null = null
    // the place nearest to the pointer, in the table as it is now
    const nearest = () => {
      const now = lineOf(editor.state.doc, blockId, axis)
      if (!now) return null
      if (known?.doc !== now.table) known = { doc: now.table, at: places(now) }
      const p = axis === 'row' ? point.y : point.x
      let best: { to: number; at: number } | null = null
      for (const edge of edgesOf(editor, now, known.at)) if (!best || Math.abs(edge.at - p) < Math.abs(best.at - p)) best = edge
      // (a row that is merged with others has no place at all)
      return best ? { now, ...best, stays: best.to === now.index || best.to === now.index + 1 } : { now, to: now.index, at: 0, stays: true }
    }
    const follow = () => {
      // near the edge of what can be seen, the page or the wide table scrolls along
      const table = layer.current?.parentElement
      const now = lineOf(editor.state.doc, blockId, axis)
      const dom = now && editor.view.nodeDOM(now.pos)
      const area = axis === 'row' ? table?.closest('.main') : dom instanceof HTMLElement ? (dom.closest('.tableWrapper') ?? dom.querySelector('.tableWrapper')) : null
      if (area) {
        const r = area.getBoundingClientRect()
        const covered = axis === 'row' && table ? parseFloat(getComputedStyle(table).getPropertyValue('--sticky-top') || '0') : 0
        const [p, low, high] = axis === 'row' ? [point.y, Math.max(r.top, 0) + covered + 30, Math.min(r.bottom, window.innerHeight) - 40] : [point.x, r.left + 30, r.right - 30]
        const by = p < low ? Math.max(-16, (p - low) / 4) : p > high ? Math.min(16, (p - high) / 4) : 0
        if (by) area.scrollBy(axis === 'row' ? { top: by } : { left: by })
      }
      const goal = nearest()
      const root = table?.getBoundingClientRect()
      if (!goal || !root) return end()
      const seen = axis === 'column' && area?.getBoundingClientRect()
      const at = (seen ? Math.max(seen.left + 2, Math.min(goal.at, seen.right - 2)) : goal.at) - (axis === 'row' ? root.top : root.left)
      const to = goal.stays ? null : goal.to
      setDrag((d) => (d && d.to === to && Math.abs(d.at - at) < 0.5 ? d : { to, at }))
      frame = requestAnimationFrame(follow)
    }
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return
      point.x = ev.clientX
      point.y = ev.clientY
      if (from.dragged || Math.hypot(point.x - from.x, point.y - from.y) < SLACK) return
      from.dragged = dragging.current = true
      setPlace(null)
      follow()
    }
    const end = () => {
      dragging.current = false
      cancelAnimationFrame(frame)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', drop)
      handle.removeEventListener('pointercancel', end)
      handle.removeEventListener('lostpointercapture', end)
      document.removeEventListener('keydown', key, true)
      setDrag(null)
    }
    const drop = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return
      point.x = ev.clientX
      point.y = ev.clientY
      const goal = from.dragged ? nearest() : null
      end()
      if (!goal || goal.stays) return
      const { tr } = editor.state
      placeLine(tr, goal.now, goal.to)
      if (tr.docChanged) editor.view.dispatch(tr)
      editor.view.focus()
    }
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !from.dragged) return
      ev.preventDefault()
      ev.stopPropagation()
      end()
    }
    from.stop = end
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', drop)
    handle.addEventListener('pointercancel', end)
    handle.addEventListener('lostpointercapture', end)
    document.addEventListener('keydown', key, true)
  }
  const item = (label: string, Icon: LucideIcon, change: (tr: Transaction, line: Line) => void, can = true) => (
    <button type="button" className="menu-item" disabled={!can} onClick={run(change)}><Icon size={15} aria-hidden="true" /> {label}</button>
  )
  const row = axis === 'row'
  const name = row ? t('Row menu') : t('Column menu')
  const Dots = row ? MoreVertical : MoreHorizontal
  const apart = !!line && isApart(line)
  const header = !!line && line.index === 0 && isHeader(line)
  // in a table that is read from right to left, the first column is on the right
  const rtl = !!rect?.rtl
  const Header = row ? PanelTop : rtl ? PanelRight : PanelLeft
  const [left, right] = rtl ? [1, -1] as const : [-1, 1] as const
  return (
    <>
      <span ref={layer} hidden />
      {drag && drag.to !== null && rect && (
        <div className="table-line-drop" data-axis={axis} style={row ? { left: rect.left, width: rect.width, top: drag.at } : { top: rect.top, height: rect.height, left: drag.at }} />
      )}
      {(open || drag) && rect && !rect.away && <div className="table-line-mark" style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }} />}
      {line && rect && (
        <button
          ref={button}
          type="button"
          className="table-handle"
          data-axis={axis}
          title={t('Drag to move, click for more')}
          data-dragging={drag ? (places(line).some((to) => to !== line.index && to !== line.index + 1) ? 'on' : 'not') : undefined}
          aria-label={name}
          aria-expanded={open}
          style={row ? { left: rect.rtl ? rect.left + rect.width + rect.before : rect.left - rect.before, top: rect.top + rect.height / 2, visibility: rect.under ? 'hidden' : undefined } : { left: rect.left + rect.width / 2, top: rect.top, visibility: rect.away ? 'hidden' : undefined }}
          // the cursor stays where it is
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={press}
          onClick={(e) => { if (!start.current?.dragged || !e.detail) setPlace(open ? null : e.currentTarget.getBoundingClientRect()) }}
        >
          <Dots size={12} aria-hidden="true" />
        </button>
      )}
      {place && line && createPortal(
        <div ref={menu} className="menu file-menu" role="group" aria-label={name} style={style} onClick={(e) => e.stopPropagation()}>
          {line.index === 0 && (
            <>
              <button type="button" className="menu-item" aria-pressed={header} onClick={run(toggleHeader)}>
                <Header size={15} aria-hidden="true" /> <span className="spacer">{row ? t('Header row') : t('Header column')}</span>
                {header && <Check size={15} aria-hidden="true" />}
              </button>
              <div className="menu-sep" />
            </>
          )}
          {row ? (
            <>
              {item(t('Insert row above'), ArrowUpToLine, (tr, l) => insertLine(tr, l, false), canInsert(line, false))}
              {item(t('Insert row below'), ArrowDownToLine, (tr, l) => insertLine(tr, l, true), canInsert(line, true))}
              <div className="menu-sep" />
              {item(t('Move up'), ArrowUp, (tr, l) => moveLine(tr, l, -1), canMove(line, -1))}
              {item(t('Move down'), ArrowDown, (tr, l) => moveLine(tr, l, 1), canMove(line, 1))}
            </>
          ) : (
            <>
              {item(t('Insert column left'), ArrowLeftToLine, (tr, l) => insertLine(tr, l, rtl), canInsert(line, rtl))}
              {item(t('Insert column right'), ArrowRightToLine, (tr, l) => insertLine(tr, l, !rtl), canInsert(line, !rtl))}
              <div className="menu-sep" />
              {item(t('Move to the left'), ArrowLeft, (tr, l) => moveLine(tr, l, left), canMove(line, left))}
              {item(t('Move to the right'), ArrowRight, (tr, l) => moveLine(tr, l, right), canMove(line, right))}
            </>
          )}
          {item(row ? t('Duplicate row') : t('Duplicate column'), Copy, duplicateLine, apart)}
          <div className="menu-sep" />
          {item(t('Clear contents'), Eraser, clearLine, apart)}
          {item(row ? t('Delete row') : t('Delete column'), Trash2, deleteLine, line.count > 1)}
        </div>, document.body)}
    </>
  )
}

/** Handles on the edges of a table for the row and the column under the mouse, or of the cell that was tapped. */
export function TableHandles({ editor }: { editor: Editor }) {
  const [lines, setLines] = useState<Record<Axis, string> | null>(null)
  const open = useRef<Axis | null>(null)
  const shownFor = useRef(lines)
  shownFor.current = lines
  useEffect(() => {
    const root = editor.view.dom.closest<HTMLElement>('.editor-root')
    if (!root) return
    // in the margin, where the handles of the rows are: the cell that is at that height
    const besideTable = (e: MouseEvent) => {
      const at = root.querySelector('.table-handle[data-axis="row"]')?.getBoundingClientRect()
      const line = shownFor.current && lineOf(editor.state.doc, shownFor.current.row, 'row')
      const row = line && rectOf(editor, line)
      if (!at || !row) return null
      const margin = row.rtl ? e.clientX >= row.right && e.clientX <= at.right + 6 : e.clientX <= row.left && e.clientX >= at.left - 6
      if (!margin) return null
      const x = Math.min(Math.max(e.clientX, row.left + 4), row.right - 4)
      return linesAt(editor, document.elementsFromPoint(x, e.clientY).find((el) => el.matches('td, th')) ?? null, x, e.clientY)
    }
    const show = (e: MouseEvent, selecting: boolean) => {
      const el = e.target instanceof Element ? e.target : null
      if (open.current || el?.closest('.table-handle') || (!shownFor.current && !(el && root.contains(el)))) return
      // the grip of a text lies over the cell before
      if (!selecting && shownFor.current && el?.closest('.drag-handle')) return
      // not in the way while text or cells are selected
      setLines(selecting ? null : (linesAt(editor, el, e.clientX, e.clientY) ?? besideTable(e)))
    }
    // a finger has no place between two taps: the handles stay with the cell that was tapped
    const move = (e: PointerEvent) => { if (e.pointerType !== 'touch') show(e, e.buttons > 0) }
    const leave = (e: PointerEvent) => { if (e.pointerType !== 'touch' && !open.current) setLines(null) }
    const click = (e: MouseEvent) => show(e, false)
    // (the margin beside the table isn't part of the editor)
    document.addEventListener('pointermove', move)
    document.documentElement.addEventListener('pointerleave', leave)
    document.addEventListener('click', click)
    return () => {
      document.removeEventListener('pointermove', move)
      document.documentElement.removeEventListener('pointerleave', leave)
      document.removeEventListener('click', click)
    }
  }, [editor])
  if (!lines) return null
  const onOpen = (axis: Axis) => (on: boolean) => {
    if (on) open.current = axis
    else if (open.current === axis) open.current = null
  }
  return (
    <>
      <Handle editor={editor} axis="row" blockId={lines.row} onOpen={onOpen('row')} />
      <Handle editor={editor} axis="column" blockId={lines.column} onOpen={onOpen('column')} />
    </>
  )
}
