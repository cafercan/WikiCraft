import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import { Fragment, type Attrs, type Node as PMNode, type NodeType, type ResolvedPos } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { Check, Code2, Copy, GripVertical, Heading1, Heading2, Heading3, Link2, List, ListChecks, ListOrdered, Pilcrow, Quote, Trash2 } from 'lucide-react'
import { t } from '../i18n'
import { BLOCK_ID_ATTR, blockPos } from './BlockIds'

type Kind = 'paragraph' | 'h1' | 'h2' | 'h3' | 'bulletList' | 'orderedList' | 'taskList' | 'blockquote' | 'codeBlock'

const KINDS: { kind: Kind; label: string; icon: typeof List }[] = [
  { kind: 'paragraph', label: t('Normal text'), icon: Pilcrow },
  { kind: 'h1', label: t('Heading 1'), icon: Heading1 },
  { kind: 'h2', label: t('Heading 2'), icon: Heading2 },
  { kind: 'h3', label: t('Heading 3'), icon: Heading3 },
  { kind: 'bulletList', label: t('Bullet list'), icon: List },
  { kind: 'orderedList', label: t('Numbered list'), icon: ListOrdered },
  { kind: 'taskList', label: t('Task list'), icon: ListChecks },
  { kind: 'blockquote', label: t('Quote'), icon: Quote },
  { kind: 'codeBlock', label: t('Code block'), icon: Code2 },
]

/** What the block at `pos` is, or null for one that can't become something else (a table, a picture). */
function kindOf(doc: PMNode, pos: number): Kind | null {
  const node = doc.nodeAt(pos)
  switch (node?.type.name) {
    case 'heading':
      return `h${node.attrs.level}` as Kind
    case 'listItem':
    case 'taskItem':
      return doc.resolve(pos).parent.type.name as Kind
    case 'paragraph':
    case 'blockquote':
    case 'codeBlock':
      return node.type.name
    default:
      return null
  }
}

const isItem = (node: PMNode | null | undefined) => node?.type.name === 'listItem' || node?.type.name === 'taskItem'
const within = ($pos: ResolvedPos, name: string) => Array.from({ length: $pos.depth }, (_, d) => $pos.node(d + 1)).some((n) => n.type.name === name)
const childrenOf = (node: PMNode) => Array.from({ length: node.childCount }, (_, i) => node.child(i))

/** The first text of a list item stands for the item. */
function targetPos(doc: PMNode, pos: number) {
  const $pos = doc.resolve(pos)
  return isItem($pos.parent) && $pos.index() === 0 ? $pos.before() : pos
}

/** What an inline node is in code, or null for one that has no text (a picture). */
function leafText({ type, attrs }: PMNode): string | null {
  if (type.name === 'hardBreak') return '\n'
  if (type.name === 'anchor') return ''
  if (type.name === 'mention') return `@${attrs.label ?? attrs.id}`
  const text = attrs.text ?? attrs.latex ?? attrs.date ?? attrs.key ?? attrs.name
  return typeof text === 'string' ? text : null
}

/** Whether nothing gets lost when the block at `pos` becomes code. */
function canBeCode(doc: PMNode, pos: number) {
  let can = true
  const node = doc.nodeAt(targetPos(doc, pos))
  const block = isItem(node) ? node!.firstChild : node
  block?.descendants((n) => { if (n.isInline && n.isLeaf && !n.isText && leafText(n) === null) can = false })
  return can
}

/** A text block as another type. Line breaks in code are characters, elsewhere nodes. */
function retyped(block: PMNode, type: NodeType, attrs: Attrs) {
  const { schema } = type
  let content = block.content
  if (type.spec.code) {
    const text = block.textBetween(0, block.content.size, '\n', (leaf) => leafText(leaf) ?? '')
    content = Fragment.from(text ? schema.text(text) : null)
  } else if (block.type.spec.code) {
    const lines = block.textContent.split('\n')
    content = Fragment.from(lines.flatMap((line, i) => [...(i ? [schema.nodes.hardBreak.create()] : []), ...(line ? [schema.text(line)] : [])]))
  }
  return type.createChecked({ ...block.attrs, ...attrs }, content)
}

/** Makes the block at `pos` another kind of text, in its place: an item leaves its list, which goes
 *  on after it, but not the item or panel that list is in. A quote or item turns with all it has. */
export function turnInto(editor: Editor, at: number, kind: Kind) {
  const { doc, schema, tr } = editor.state
  const pos = targetPos(doc, at)
  const node = doc.nodeAt(pos)
  const $pos = doc.resolve(pos)
  if (!node || kindOf(doc, pos) === kind || (kind === 'blockquote' && within($pos, kind))) return
  const id = { [BLOCK_ID_ATTR]: node.attrs[BLOCK_ID_ATTR] }
  const [own, rest] = isItem(node) ? [[node.firstChild!], childrenOf(node).slice(1)] : [node.isTextblock ? [node] : childrenOf(node), []]
  const heading = kind[0] === 'h'
  const text = heading ? schema.nodes.heading : kind === 'codeBlock' ? schema.nodes.codeBlock : schema.nodes.paragraph
  const turned = own.map((b) => (b.isTextblock ? retyped(b, text, { ...(heading && { level: Number(kind[1]) }), ...(isItem(node) && !kind.endsWith('List') && id) }) : b))
  let result: PMNode[]
  if (kind.endsWith('List')) {
    const item = kind === 'taskList' ? schema.nodes.taskItem : schema.nodes.listItem
    const items: PMNode[][] = []
    // a list or picture in a quote goes with the text above it
    for (const b of turned) {
      if (b.isTextblock) items.push([b])
      else (items.at(-1) ?? items[items.push([schema.nodes.paragraph.create()]) - 1]).push(b)
    }
    result = [schema.nodes[kind].createChecked(null, items.map((c) => item.createChecked(isItem(node) ? id : null, [...c, ...rest])))]
  } else if (kind === 'blockquote') result = [schema.nodes.blockquote.createChecked(null, turned), ...rest]
  else result = [...turned, ...rest]

  let [from, to] = [pos, pos + node.nodeSize]
  let start = pos
  if (isItem(node)) {
    // its list ends before it and goes on after it
    const list = $pos.parent
    const [before, after] = [childrenOf(list).slice(0, $pos.index()), childrenOf(list).slice($pos.index() + 1)]
    ;[from, to] = [$pos.before(), $pos.after()]
    start = from
    if (after.length) result.push(list.type.create({ ...list.attrs, ...(before.length && { [BLOCK_ID_ATTR]: null }), ...(list.type.name === 'orderedList' && { start: (list.attrs.start ?? 1) + before.length + (kind === 'orderedList' ? 1 : 0) }) }, after))
    if (before.length) {
      result.unshift(list.copy(Fragment.from(before)))
      start += result[0].nodeSize
    }
  }
  tr.replaceWith(from, to, result)
  // one list with those of the same kind beside it
  if (kind.endsWith('List')) {
    const list = result[start === from ? 0 : 1]
    const end = start + list.nodeSize
    // the list below keeps its numbers
    const below = tr.doc.resolve(end).nodeAfter
    if (kind === 'orderedList' && below?.type.name === kind && below.attrs.start > 1) tr.setNodeAttribute(start, 'start', Math.max(1, below.attrs.start - list.childCount))
    for (const edge of [end, start]) {
      const $edge = tr.doc.resolve(edge)
      if ($edge.nodeBefore?.type.name === kind && $edge.nodeAfter?.type.name === kind) tr.join(edge)
    }
  }
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(start + 1, tr.doc.content.size))))
  editor.view.dispatch(tr.scrollIntoView())
}

/** A copy of a node: it gets ids of its own, links lead to the first one, and comments stay there. */
export function copyOf(node: PMNode): PMNode {
  type Json = { attrs?: Record<string, unknown>; marks?: { type: string }[]; content?: Json[] }
  const fresh = (n: Json): Json => ({
    ...n,
    ...(n.attrs && { attrs: { ...n.attrs, [BLOCK_ID_ATTR]: null } }),
    ...(n.marks && { marks: n.marks.filter((m) => m.type !== 'comment') }),
    ...(n.content && { content: n.content.map(fresh) }),
  })
  return node.type.schema.nodeFromJSON(fresh(node.toJSON() as Json))
}

/** A copy of the block below it. */
export function duplicateBlock(editor: Editor, at: number) {
  const pos = targetPos(editor.state.doc, at)
  const node = editor.state.doc.nodeAt(pos)
  if (node) editor.view.dispatch(editor.state.tr.insert(pos + node.nodeSize, copyOf(node)))
}

/** Deletes the block. A list or quote goes with the last thing in it; a panel, column or table cell
 *  stays, with an empty line. */
export function deleteBlock(editor: Editor, at: number) {
  const { doc, tr, schema } = editor.state
  let $pos = doc.resolve(targetPos(doc, at))
  if (!$pos.nodeAfter) return
  while ($pos.parent.childCount === 1 && (isItem($pos.parent) || /List$|^blockquote$/.test($pos.parent.type.name))) $pos = doc.resolve($pos.before())
  const [from, to] = [$pos.pos, $pos.pos + $pos.nodeAfter!.nodeSize]
  if ($pos.parent.childCount === 1 && $pos.parent.canReplaceWith(0, 1, schema.nodes.paragraph)) tr.replaceWith(from, to, schema.nodes.paragraph.create())
  else tr.deleteRange(from, to)
  editor.view.dispatch(tr)
}

/** The grip beside a block: dragged it moves the block, a click opens this menu. */
export function BlockMenu({ editor, node, onCopyLink }: { editor: Editor; node: PMNode | null; onCopyLink: (blockId: string) => void }) {
  // by its id: the block can move while the menu is open, when others edit the page
  const [target, setTarget] = useState<string | null>(null)
  const [place, setPlace] = useState<{ up: boolean; maxHeight: number; mark: React.CSSProperties } | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = (node?.attrs[BLOCK_ID_ATTR] as string | null | undefined) ?? null
  const pos = target ? blockPos(editor.state.doc, target) : null
  const kind = pos === null ? null : kindOf(editor.state.doc, pos)
  // the handle follows the mouse, but not while its menu is open
  const open = (next: string | null) => {
    editor.commands.setMeta('lockDragHandle', !!next)
    setTarget(next)
  }
  const close = useRef(() => {})
  close.current = () => open(null)
  useEffect(() => {
    if (!target) return
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) close.current() }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [target])
  useLayoutEffect(() => {
    if (!target) return setPlace(null)
    const put = () => {
      const at = blockPos(editor.state.doc, target)
      if (at === null || at === undefined) return close.current()
      const grip = box.current!.getBoundingClientRect()
      const [above, below] = [grip.top - 8, window.innerHeight - grip.bottom - 8]
      const up = menu.current!.scrollHeight > below && above > below
      // what the menu is for
      const dom = editor.view.nodeDOM(targetPos(editor.state.doc, at))
      const r = dom instanceof HTMLElement ? dom.getBoundingClientRect() : grip
      setPlace({ up, maxHeight: Math.min(460, up ? above : below), mark: { top: r.top - grip.top, left: r.left - grip.left, width: r.width, height: r.height } })
    }
    put()
    menu.current!.querySelector('button')?.focus({ preventScroll: true })
    // others can edit the page meanwhile; the handle moves after the update
    let frame = 0
    const later = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(put) }
    editor.on('update', later)
    return () => { cancelAnimationFrame(frame); editor.off('update', later) }
  }, [target, editor])
  const run = (action: (pos: number) => void) => {
    const at = target && blockPos(editor.state.doc, target)
    open(null)
    if (typeof at === 'number') action(at)
    // the button that had the focus is gone, and the handle would be for the outermost block now
    editor.view.focus()
    editor.commands.setMeta('hideDragHandle', true)
  }
  const onKeyDown = (e: React.KeyboardEvent) => {
    const buttons = [...menu.current!.querySelectorAll('button')]
    const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (e.key === 'Tab') return open(null)
    if (by) buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + by + buttons.length) % buttons.length].focus()
    else if (e.key === 'Escape') {
      open(null)
      editor.commands.focus()
    } else return
    e.preventDefault()
    e.stopPropagation()
  }
  const item = (label: string, Icon: typeof List, action: () => void, on = false) => (
    <button key={label} type="button" role="menuitem" className="menu-item" onClick={action}>
      <Icon size={15} aria-hidden="true" /> <span className="grow">{label}</span>{on && <Check size={14} aria-label={t('Current')} />}
    </button>
  )
  return (
    <div className="block-menu" ref={box}>
      <span
        className="drag-grip"
        {...(id && {
          role: 'button',
          'aria-haspopup': 'menu',
          'aria-expanded': !!target,
          title: t('Drag to move, click for more'),
          'aria-label': t('Block menu'),
          onClick: () => open(target ? null : id),
        })}
      >
        <GripVertical size={15} />
      </span>
      {target && place && <div className="block-menu-mark" style={place.mark} />}
      {target && (
        <div className="menu block-menu-list" role="menu" aria-label={t('Block menu')} data-up={place?.up || undefined} style={{ maxHeight: place?.maxHeight }} ref={menu} draggable={false} onKeyDown={onKeyDown}>
          {item(t('Duplicate'), Copy, () => run((at) => duplicateBlock(editor, at)))}
          {item(t('Copy link to this block'), Link2, () => run(() => onCopyLink(target)))}
          {item(t('Delete'), Trash2, () => run((at) => deleteBlock(editor, at)))}
          {kind && <div className="menu-group">{t('Turn into')}</div>}
          {kind && KINDS.filter((k) => k.kind !== 'codeBlock' || canBeCode(editor.state.doc, pos!)).map((k) => item(k.label, k.icon, () => run((at) => turnInto(editor, at, k.kind)), k.kind === kind))}
        </div>
      )}
    </div>
  )
}
