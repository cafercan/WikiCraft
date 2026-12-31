// What can be done with a whole row or column of a table, also without the cursor in it.

import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { Node as PMNode, NodeType } from '@tiptap/pm/model'
import { TableMap, addColumn, columnIsHeader, removeColumn, rowIsHeader } from '@tiptap/pm/tables'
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

const isHeader = ({ axis, map, table, index }: Line) => (axis === 'row' ? rowIsHeader(map, table, index) : columnIsHeader(map, table, index))

/** Headers stay where they are, and merged cells together. */
export function canMove(line: Line, by: 1 | -1): boolean {
  const other = { ...line, index: line.index + by }
  return other.index >= 0 && other.index < line.count && isApart(line) && isApart(other) && isHeader(line) === isHeader(other)
}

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

export function moveLine(tr: Transaction, line: Line, by: 1 | -1) {
  if (!canMove(line, by)) return
  const first = Math.min(line.index, line.index + by)
  if (line.axis === 'row') {
    const [a, b] = [line.table.child(first), line.table.child(first + 1)]
    const at = rowPos(line, first)
    tr.replaceWith(at, at + a.nodeSize + b.nodeSize, [b, a])
  } else {
    const next = new Map([...ownCells(line, first + 1)].map((c) => [c.row, c.cell]))
    for (const { row, at, cell } of ownCells(line, first)) {
      const other = next.get(row)
      if (other) tr.replaceWith(at, at + cell.nodeSize + other.nodeSize, [other, cell])
    }
  }
  select(tr, line, line.index + by)
}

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
