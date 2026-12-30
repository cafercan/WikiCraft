import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/core'

const GAP = 8

/** The toolbar over the top of an image. It is at the end of the document, as a table would cut it
 *  off, and stays inside the page's area when the image is small or at its edge. */
export function FloatingToolbar({ editor, anchor, children }: { editor: Editor; anchor: RefObject<HTMLElement | null>; children: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const place = () => {
      const el = bar.current
      const target = anchor.current
      if (!el || !target) return
      const at = target.getBoundingClientRect()
      const area = (target.closest('.main, .page-preview') ?? document.documentElement).getBoundingClientRect()
      const left = Math.max(area.left, 0) + GAP
      const right = Math.min(area.right, document.documentElement.clientWidth) - GAP
      el.style.maxWidth = `${right - left}px`
      const width = el.offsetWidth
      el.style.left = `${Math.max(left, Math.min(at.left + (at.width - width) / 2, right - width))}px`
      el.style.top = `${at.top + GAP}px`
      // scrolled out of view
      el.style.visibility = at.bottom < area.top || at.top + GAP > Math.min(area.bottom, window.innerHeight) ? 'hidden' : ''
    }
    place()
    const sizes = new ResizeObserver(place)
    if (anchor.current) sizes.observe(anchor.current)
    if (bar.current) sizes.observe(bar.current)
    sizes.observe(editor.view.dom)
    editor.on('transaction', place)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      sizes.disconnect()
      editor.off('transaction', place)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [editor, anchor])
  return createPortal(<div ref={bar} className="image-toolbar" onClick={(e) => e.stopPropagation()}>{children}</div>, document.body)
}
