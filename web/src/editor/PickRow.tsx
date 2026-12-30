// Lists whose items are dragged to another place, and shown or hidden.

import { useState } from 'react'
import { Eye, EyeOff, GripVertical } from 'lucide-react'
import { t as tr } from '../i18n'

export function placed<T>(list: T[], from: number, to: number) {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

/** Drag the items of a list to another place. Returns the properties for the item at `i`. */
export function useReorder<T>(list: T[], onChange: (next: T[], to: number) => void) {
  const [from, setFrom] = useState<number | null>(null)
  const [to, setTo] = useState<number | null>(null)
  const end = () => { setFrom(null); setTo(null) }
  return (i: number) => ({
    draggable: true,
    'data-drop': from !== null && from !== i && to === i ? (i < from ? 'before' : 'after') : undefined,
    onDragStart: (e: React.DragEvent) => { e.stopPropagation(); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); setFrom(i) },
    onDragOver: (e: React.DragEvent) => { if (from !== null) { e.preventDefault(); e.stopPropagation(); setTo(i) } },
    onDrop: (e: React.DragEvent) => { if (from !== null) { e.preventDefault(); e.stopPropagation(); if (from !== i) onChange(placed(list, from, i), i) } end() },
    onDragEnd: end,
  })
}

/** A line of such a list: show or hide it, drag it (or use the arrow keys) to move it. */
export function PickRow({ name, on, onToggle, onMove, drag, children }: { name: string; on: boolean; onToggle: () => void; onMove: (by: number) => void; drag: object; children: React.ReactNode }) {
  return (
    <div className="pick-row" data-off={!on || undefined} {...drag}>
      <span className="pick-grip" role="button" tabIndex={0} aria-label={tr('Move “{name}”: arrow up or down', { name })} onKeyDown={(e) => { const by = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0; if (by) { e.preventDefault(); onMove(by) } }}><GripVertical size={14} /></span>
      <span className="pick-name">{children}</span>
      <button className="icon-btn" aria-pressed={on} aria-label={tr('Show “{name}”', { name })} onClick={onToggle}>{on ? <Eye size={15} /> : <EyeOff size={15} />}</button>
    </div>
  )
}
