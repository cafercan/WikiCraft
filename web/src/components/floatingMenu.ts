import { useEffect, useRef, useState } from 'react'

/** A menu at the end of the document, below its button: a table would cut it off where it
 *  scrolls. `width` and `height` are about those of the menu. In a `form` the arrow keys are those of
 *  its fields. */
export function useFloatingMenu(width: number, height: number, form = false) {
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<DOMRect | null>(null)
  const open = !!place
  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLElement>(form ? 'input' : 'a, button')?.focus({ preventScroll: true })
    const close = () => setPlace(null)
    const move = () => { if (button.current?.isConnected) setPlace(button.current.getBoundingClientRect()) }
    const away = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close() }
    // on the document: before a page preview, which would close as well
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
        button.current?.focus()
        return
      }
      const step = e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey) ? 1 : e.key === 'ArrowUp' || e.key === 'Tab' ? -1 : 0
      if (!step || (form && e.key !== 'Tab')) return
      // round and round: the menu is at the end of the document, not beside its button
      e.preventDefault()
      e.stopPropagation()
      const items = [...menu.current?.querySelectorAll<HTMLElement>('a, :is(button, input, select):not(:disabled)') ?? []]
      const at = items.indexOf(document.activeElement as HTMLElement)
      items.at((Math.max(at, step < 0 ? 0 : -1) + step) % items.length)?.focus()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('scroll', move, true)
    window.addEventListener('resize', move)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', move, true)
      window.removeEventListener('resize', move)
    }
  }, [open])
  const rtl = document.documentElement.dir === 'rtl'
  // above the button only when there is more room, and never higher than that room
  const [above, below] = place ? [place.top - 12, window.innerHeight - place.bottom - 12] : [0, 0]
  const up = below < height && above > below
  const style = place ? {
    left: Math.max(8, Math.min(rtl ? place.right - width : place.left, window.innerWidth - width - 8)),
    ...(Math.max(above, below) < height && { maxHeight: up ? above : below, overflowY: 'auto' as const }),
    ...(up ? { bottom: window.innerHeight - place.top + 4 } : { top: place.bottom + 4 }),
  } : undefined
  return { button, menu, place, setPlace, open, style }
}
