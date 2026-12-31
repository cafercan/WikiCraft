// What can be done with a whole row or column of a table, also without the cursor in it.

import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { Node as PMNode, NodeType } from '@tiptap/pm/model'
import { TableMap, addColumn, removeColumn, rowIsHeader } from '@tiptap/pm/tables'
import { blockPos } from './BlockIds'
import { copyOf } from './BlockMenu'

export type Axis = 'row' | 'column'

/** A row or column of the table at `pos`. */
export interface Line {
  axis: Axis
  index: number
  /** where the cell it was found by ends: after the line, or later when that cell is merged */
  end: number
  /** how many rows or columns the table has */
  count: number
  table: PMNode
  pos: number
  map: TableMap
}

const isCell = (node: PMNode) => node.type.spec.tableRole === 'cell' || node.type.spec.tableRole === 'header_cell'

/** The row or column of the cell around `pos`: with merged cells the first one. */
export function lineAt(doc: PMNode, pos: number, axis: Axis): Line | null {
  const $pos = doc.resolve(pos)
  for (let d = $pos.depth; d > 1; d--) {
    if (!isCell($pos.node(d))) continue
    const table = $pos.node(d - 2)
    const at = $pos.before(d - 2)
    const map = TableMap.get(table)
    const cell = map.findCell($pos.before(d) - at - 1)
    return { axis, index: axis === 'row' ? cell.top : cell.left, end: axis === 'row' ? cell.bottom : cell.right, count: axis === 'row' ? map.height : map.width, table, pos: at, map }
  }
  return null
}

/** The same by the id of a block in the cell: others can edit the page meanwhile. */
export function lineOf(doc: PMNode, blockId: string, axis: Axis): Line | null {
  const pos = blockPos(doc, blockId)
  return pos === null ? null : lineAt(doc, pos, axis)
}

/** The cells of a line, by their positions in the table, also those that begin before it. */
const cellsOf = ({ axis, index, map }: Line) => {
  const n = axis === 'row' ? map.width : map.height
  return [...new Set(Array.from({ length: n }, (_, i) => map.map[axis === 'row' ? index * map.width + i : i * map.width + index]))]
}

/** No cell of the line is merged with one of the lines beside it. */
export function isApart({ axis, index, count, map }: Line): boolean {
  const [step, by, n] = axis === 'row' ? [1, map.width, map.width] : [map.width, 1, map.height]
  for (let i = 0; i < n; i++) {
    const at = index * by + i * step
    if ((index > 0 && map.map[at] === map.map[at - by]) || (index + 1 < count && map.map[at] === map.map[at + by])) return false
  }
  return true
}

/** (`columnIsHeader` of prosemirror-tables looks for each cell from the start of the table, which is
 *  too slow to do on every key in a long one.) */
export function isHeader({ axis, map, table, index }: Line): boolean {
  if (axis === 'row') return rowIsHeader(map, table, index)
  let start = 0
  for (let row = 0; row < map.height; row++) {
    const at = map.map[row * map.width + index] - start - 1
    // (before the row: merged with the cell above, which has been looked at)
    if (at >= 0 && table.child(row).nodeAt(at)?.type !== table.type.schema.nodes.tableHeader) return false
    start += table.child(row).nodeSize
  }
  return true
}

/** Makes the first row or column a header, or an ordinary one again. The corner stays a header as long
 *  as the other of the two is one. */
export function toggleHeader(tr: Transaction, line: Line) {
  const { axis, table, pos } = line
  if (line.index) return
  const { tableCell, tableHeader } = table.type.schema.nodes
  const own = cellsOf(line)
  let cells = own
  const on = isHeader(line)
  if (on) {
    const other = cellsOf({ ...line, axis: axis === 'row' ? 'column' : 'row' })
    const rest = other.filter((at) => !own.includes(at))
    // (where every cell belongs to both, they still have to change)
    if (rest.length && rest.every((at) => table.nodeAt(at)!.type === tableHeader) && own.some((at) => !other.includes(at))) cells = own.filter((at) => !other.includes(at))
  }
  for (const at of cells) tr.setNodeMarkup(pos + 1 + at, on ? tableCell : tableHeader, table.nodeAt(at)!.attrs)
}

/** The places a line can be moved to, as the number of lines before it (`index` and `index + 1` are
 *  where it is now). Merged cells stay together, and the headers at the start of the table before the
 *  other lines. */
export function places(line: Line): number[] {
  if (!isApart(line)) return []
  const { axis, index, count, map } = line
  const [step, by, n] = axis === 'row' ? [1, map.width, map.width] : [map.width, 1, map.height]
  let heads = 0
  while (heads < count && isHeader({ ...line, index: heads })) heads++
  const all: number[] = []
  for (let to = 0; to <= count; to++) {
    // (a header from further down doesn't become one of those at the start, nor does the next one when
    // the line between them leaves)
    if (index < heads ? to > heads : to < heads || (to === heads && to !== index && isHeader(line)) || (index === heads && to > index + 1 && isHeader({ ...line, index: index + 1 }))) continue
    let free = true
    for (let i = 0; free && to > 0 && to < count && i < n; i++) free = map.map[to * by + i * step] !== map.map[(to - 1) * by + i * step]
    if (free) all.push(to)
  }
  return all
}

const beside = (line: Line, by: 1 | -1) => (by < 0 ? line.index - 1 : line.index + 2)

export const canMove = (line: Line, by: 1 | -1) => places(line).includes(beside(line, by))

const rowPos = ({ table, pos }: Line, row: number) => {
  let at = pos + 1
  for (let i = 0; i < row; i++) at += table.child(i).nodeSize
  return at
}

/** The rows with a cell of their own in this column (elsewhere it is merged with the one above),
 *  from the last on, so that a change leaves the positions of the others. */
function* ownCells({ map, table, pos }: Line, col: number) {
  for (let row = map.height - 1; row >= 0; row--) {
    const at = map.map[row * map.width + col]
    if (!row || map.map[(row - 1) * map.width + col] !== at) yield { row, at: pos + 1 + at, cell: table.nodeAt(at)! }
  }
}

/** The cursor into the line that is at `index` now. */
function select(tr: Transaction, { axis, pos }: Line, index: number) {
  const map = TableMap.get(tr.doc.nodeAt(pos)!)
  const cell = map.map[axis === 'row' ? index * map.width : index]
  return tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1 + cell + 1)))
}

/** Moves the line to one of its `places`. */
export function placeLine(tr: Transaction, line: Line, to: number) {
  const { axis, index, map, table, pos } = line
  if (to === index || to === index + 1 || !places(line).includes(to)) return
  if (axis === 'row') {
    const [from, until] = to < index ? [to, index] : [index, to - 1]
    const rows = Array.from({ length: until - from + 1 }, (_, i) => table.child(from + i))
    if (to < index) rows.unshift(rows.pop()!)
    else rows.push(rows.shift()!)
    tr.replaceWith(rowPos(line, from), rowPos(line, until + 1), rows)
  } else {
    for (const { row, at, cell } of ownCells(line, index)) {
      const goal = pos + 1 + map.positionAt(row, to, table)
      // the cells of this row that it passes
      const passed = tr.doc.slice(Math.min(goal, at + cell.nodeSize), Math.max(goal, at)).content
      if (passed.size) tr.replaceWith(Math.min(goal, at), Math.max(goal, at + cell.nodeSize), goal < at ? passed.addToStart(cell) : passed.addToEnd(cell))
    }
  }
  select(tr, line, to < index ? to : to - 1)
}

export const moveLine = (tr: Transaction, line: Line, by: 1 | -1) => placeLine(tr, line, beside(line, by))

/** Is there a place for a new line: not before the header, nor where all cells are merged with those
 *  of the next line. */
export function canInsert(line: Line, after: boolean): boolean {
  const { axis, index, end, count, map } = line
  const at = after ? end : index
  if (at === 0) return !isHeader(line)
  if (at === count) return true
  const [step, by, n] = axis === 'row' ? [1, map.width, map.width] : [map.width, 1, map.height]
  return Array.from({ length: n }, (_, i) => at * by + i * step).some((i) => map.map[i] !== map.map[i - by])
}

/** An empty row before the row `at`. A cell that is merged across that place grows. (`addRow` of
 *  prosemirror-tables leaves the row out when such a cell is several columns wide.) */
function insertRow(tr: Transaction, line: Line, at: number) {
  const { map, table, pos } = line
  const schema = table.type.schema
  // like the row above it, but not another header
  const like = at === 0 || (rowIsHeader(map, table, at - 1) && at < map.height) ? at : at - 1
  const plain = rowIsHeader(map, table, like)
  const cells: PMNode[] = []
  for (let col = 0; col < map.width; col++) {
    const here = map.map[at * map.width + col]
    if (at > 0 && at < map.height && here === map.map[(at - 1) * map.width + col]) {
      const cell = table.nodeAt(here)!
      tr.setNodeMarkup(pos + 1 + here, null, { ...cell.attrs, rowspan: cell.attrs.rowspan + 1 })
      col += cell.attrs.colspan - 1
    } else {
      const type: NodeType = plain ? schema.nodes.tableCell : table.nodeAt(map.map[like * map.width + col])!.type
      cells.push(type.createAndFill()!)
    }
  }
  tr.insert(rowPos(line, at), schema.nodes.tableRow.create(null, cells))
}

export function insertLine(tr: Transaction, line: Line, after: boolean) {
  if (!canInsert(line, after)) return
  const { map, table } = line
  const at = after ? line.end : line.index
  if (line.axis === 'row') insertRow(tr, line, at)
  else addColumn(tr, { map, table, tableStart: line.pos + 1, left: 0, top: 0, right: map.width, bottom: map.height }, at)
  select(tr, line, at)
}

/** A copy after the line. That of a header is an ordinary row or column, as the one after it. */
export function duplicateLine(tr: Transaction, line: Line) {
  if (!isApart(line)) return
  const { axis, index, map, table } = line
  const next = isHeader(line) && index + 1 < line.count
  const typeAt = (row: number, col: number) => table.nodeAt(map.map[row * map.width + col])!.type
  if (axis === 'row') {
    const row = copyOf(table.child(index))
    const cells: PMNode[] = []
    let col = 0
    row.forEach((cell) => {
      cells.push(next ? typeAt(index + 1, col).create(cell.attrs, cell.content) : cell)
      col += cell.attrs.colspan
    })
    tr.insert(rowPos(line, index + 1), row.type.create(row.attrs, cells))
  } else {
    for (const { row, at, cell } of ownCells(line, index)) {
      const type = next ? typeAt(row, index + 1) : cell.type
      // (its width is what the other columns leave, as for a new column)
      tr.insert(at + cell.nodeSize, type.create({ ...cell.attrs, colwidth: null }, copyOf(cell).content))
    }
  }
  select(tr, line, index + 1)
}

export function clearLine(tr: Transaction, line: Line) {
  if (!isApart(line)) return
  for (const pos of cellsOf(line).sort((a, b) => b - a)) {
    const cell = line.table.nodeAt(pos)!
    const at = line.pos + 1 + pos
    tr.replaceWith(at + 1, at + cell.nodeSize - 1, cell.type.createAndFill()!.content)
  }
  select(tr, line, line.index)
}

/** Takes the row out. A cell that is merged across it shrinks, and goes on in the next row when it
 *  began here. (`removeRow` of prosemirror-tables can lose such a cell beside one that is several
 *  columns wide.) */
function takeRow(tr: Transaction, line: Line) {
  const { map, table, pos, index } = line
  const cells = cellsOf(line).map((at) => ({ at, cell: table.nodeAt(at)!, rect: map.findCell(at) }))
  const shorter = (cell: PMNode) => ({ ...cell.attrs, rowspan: cell.attrs.rowspan - 1 })
  // from the end on, so that the positions before stay
  for (const { cell, rect } of cells.toReversed()) {
    if (rect.top === index && rect.bottom > index + 1) tr.insert(pos + 1 + map.positionAt(index + 1, rect.left, table), cell.type.create(shorter(cell), cell.content))
  }
  const from = rowPos(line, index)
  tr.delete(from, from + table.child(index).nodeSize)
  for (const { at, cell, rect } of cells) if (rect.top < index) tr.setNodeMarkup(pos + 1 + at, null, shorter(cell))
}

export function deleteLine(tr: Transaction, line: Line) {
  if (line.count < 2) return
  const { map, table } = line
  if (line.axis === 'row') takeRow(tr, line)
  else removeColumn(tr, { map, table, tableStart: line.pos + 1, left: 0, top: 0, right: map.width, bottom: map.height }, line.index)
  select(tr, line, Math.min(line.index, line.count - 2))
}
