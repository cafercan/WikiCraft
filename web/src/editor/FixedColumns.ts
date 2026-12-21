// Fixed column widths (a table's `fixedColumns` option, issue #21): every column keeps the width
// it has, so dragging a border changes that one column and the table grows or shrinks with it
// (wider than the page, it scrolls). Without the option, columns without a width share what is
// left of the page, so narrowing one widens the others.
//
// prosemirror-tables already lays a table out like that once every column has a `colwidth`: the
// option gives all of them one, measured as they are shown, when it is turned on and whenever a
// column without one appears (a new or pasted column).

import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { Node as PMNode } from '@tiptap/pm/model'
import { TableMap } from '@tiptap/pm/tables'

/** a column measured narrower than this (hidden, not laid out yet) isn't taken */
const MIN_WIDTH = 25

/** Has every cell of the table a width for each column it spans? */
function complete(table: PMNode): boolean {
  let ok = true
  table.descendants((cell) => {
    if (!ok) return false
    if (cell.type.spec.tableRole === 'cell' || cell.type.spec.tableRole === 'header_cell') {
      const w = cell.attrs.colwidth as number[] | null
      ok = !!w && w.length === cell.attrs.colspan && w.every((x) => x > 0)
      return false
    }
    return true
  })
  return ok
}

/**
 * Gives every column of the table at `pos` a width in `tr`: the one it has, else the width it is
 * shown with. False (and `tr` unchanged) when the table isn't laid out, e.g. in a closed section.
 */
export function freezeColumns(view: EditorView, tr: Transaction, pos: number): boolean {
  const table = tr.doc.nodeAt(pos)
  if (!table || table.type.name !== 'table') return false
  const map = TableMap.get(table)
  const widths: number[] = []
  for (let col = 0; col < map.width; col++) {
    let width = 0
    for (let row = 0; row < map.height && !width; row++) {
      const offset = map.map[row * map.width + col]
      const cell = table.nodeAt(offset)
      if (!cell) continue
      const index = col - map.colCount(offset)
      const known = (cell.attrs.colwidth as number[] | null)?.[index]
      if (known) width = known
      else if (cell.attrs.colspan === 1) {
        const dom = view.nodeDOM(pos + 1 + offset) as HTMLElement | null
        width = Math.round(dom?.getBoundingClientRect?.().width ?? 0)
      }
    }
    // only merged cells in this column: its share of one of them
    for (let row = 0; row < map.height && !width; row++) {
      const offset = map.map[row * map.width + col]
      const cell = table.nodeAt(offset)
      const dom = view.nodeDOM(pos + 1 + offset) as HTMLElement | null
      if (cell && dom?.getBoundingClientRect) width = Math.round(dom.getBoundingClientRect().width / cell.attrs.colspan)
    }
    if (width < MIN_WIDTH) return false
    widths.push(width)
  }
  const seen = new Set<number>()
  for (const offset of map.map) {
    if (seen.has(offset)) continue
    seen.add(offset)
    const cell = table.nodeAt(offset)!
    const col = map.colCount(offset)
    const colwidth = widths.slice(col, col + cell.attrs.colspan)
    const now = cell.attrs.colwidth as number[] | null
    if (now && now.length === colwidth.length && now.every((w, i) => w === colwidth[i])) continue
    tr.setNodeMarkup(pos + 1 + offset, undefined, { ...cell.attrs, colwidth })
  }
  return true
}

/** Turns the option on (with the widths the columns have now) or off (columns share the page again). */
export function setFixedColumns(view: EditorView, pos: number, on: boolean): boolean {
  const table = view.state.doc.nodeAt(pos)
  if (!table || table.type.name !== 'table') return false
  const tr = view.state.tr.setNodeMarkup(pos, undefined, { ...table.attrs, fixedColumns: on ? true : null })
  if (on) freezeColumns(view, tr, pos)
  else
    table.descendants((cell, offset) => {
      if (cell.attrs.colwidth) tr.setNodeMarkup(pos + 1 + offset, undefined, { ...cell.attrs, colwidth: null })
      return cell.type.spec.tableRole === 'row'
    })
  view.dispatch(tr)
  return true
}

/** Tables with the option and a column without a width (a column was added or pasted). */
function unfrozen(state: EditorState): number[] {
  const found: number[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'table') {
      if (node.attrs.fixedColumns && !complete(node)) found.push(pos)
      return false
    }
    return !node.isTextblock
  })
  return found
}

export const fixedColumnsKey = new PluginKey('fixedColumns')

/** Gives new columns of tables with the option their width, after the change that made them. */
export function fixedColumnsPlugin(): Plugin {
  return new Plugin({
    key: fixedColumnsKey,
    view(view) {
      let timer: ReturnType<typeof setTimeout> | null = null
      const check = () => {
        if (timer || !view.editable) return
        // not inside the update: a change made while a collaborator's edit is applied wouldn't be shared
        timer = setTimeout(() => {
          timer = null
          if (view.isDestroyed || !view.editable) return
          const tr = view.state.tr
          for (const pos of unfrozen(view.state)) freezeColumns(view, tr, pos)
          if (tr.docChanged) view.dispatch(tr.setMeta('addToHistory', false))
        }, 0)
      }
      check()
      return {
        update(view, prev) {
          if (view.state.doc !== prev.doc) check()
        },
        destroy() {
          if (timer) clearTimeout(timer)
        },
      }
    },
  })
}
