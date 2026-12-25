// A sideways scrollbar for tables and boards that are wider than the page. The browser's own is at the end
// of the table, often far below the window, and many systems hide it until it's used. This one
// is at the bottom of the window while the table goes on below it, else right below the table.
//
// It lives outside the editor's DOM and is for the mouse only: touch screens swipe the table.

const HEIGHT = 12
const MIN_THUMB = 32

export class TableScrollbar {
  private bar = document.createElement('div')
  private thumb = document.createElement('div')
  private frame = 0
  private drag: { x: number; left: number } | null = null
  private active = false
  private layout: ResizeObserver | null = null

  constructor(private wrapper: HTMLElement) {
    this.bar.className = 'table-scrollbar'
    this.bar.setAttribute('aria-hidden', 'true')
    this.bar.hidden = true
    this.thumb.className = 'table-scrollbar-thumb'
    this.bar.appendChild(this.thumb)
    this.bar.addEventListener('pointerdown', this.onDown)
    this.bar.addEventListener('pointermove', this.onMove)
    this.bar.addEventListener('pointerup', this.onUp)
    this.bar.addEventListener('pointercancel', this.onUp)
  }

  /** Whether the table is wider than its wrapper (else there's nothing to scroll). */
  setActive(active: boolean) {
    if (active !== this.active) {
      this.active = active
      if (active) {
        document.body.appendChild(this.bar)
        // capture: the page scrolls in an element of its own, and the table in its wrapper
        window.addEventListener('scroll', this.schedule, { capture: true, passive: true })
        window.addEventListener('resize', this.schedule)
        // the table moves when text above it changes (the page, and one this page is included in,
        // gets taller) or something appears above the page, like the toolbar
        this.layout = new ResizeObserver(this.schedule)
        for (let el = this.wrapper.parentElement; el && !el.matches('.main'); el = el.parentElement) this.layout.observe(el)
      } else this.detach()
    }
    if (active) this.schedule()
  }

  destroy() {
    this.active = false
    this.detach()
  }

  private detach() {
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.drag = null
    window.removeEventListener('scroll', this.schedule, { capture: true })
    window.removeEventListener('resize', this.schedule)
    this.layout?.disconnect()
    this.layout = null
    this.bar.remove()
  }

  private schedule = () => {
    if (!this.frame) this.frame = requestAnimationFrame(this.place)
  }

  private place = () => {
    this.frame = 0
    const { wrapper, bar, thumb } = this
    const r = wrapper.getBoundingClientRect()
    const pane = wrapper.closest('.main')?.getBoundingClientRect()
    const top = Math.max(0, pane?.top ?? 0)
    const bottom = Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight)
    // (not for a table of which only the first line or nothing is in view)
    bar.hidden = r.width === 0 || r.top > bottom - 4 * HEIGHT || r.bottom < top
    if (bar.hidden) return
    bar.style.left = `${r.left}px`
    bar.style.width = `${r.width}px`
    bar.style.top = `${Math.min(r.bottom, bottom - HEIGHT)}px`
    const { size, travel, max } = this.metrics()
    // scrollLeft is negative in right-to-left text
    const done = max > 0 ? Math.abs(wrapper.scrollLeft) / max : 0
    thumb.style.width = `${size}px`
    thumb.style.left = `${travel * (this.rtl() ? 1 - done : done)}px`
  }

  private rtl() {
    return getComputedStyle(this.wrapper).direction === 'rtl'
  }

  private metrics() {
    const { clientWidth, scrollWidth } = this.wrapper
    const size = Math.max(MIN_THUMB, (clientWidth * clientWidth) / Math.max(1, scrollWidth))
    return { size, travel: Math.max(1, clientWidth - size), max: scrollWidth - clientWidth }
  }

  private onDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault() // keeps the cursor and the selection in the editor
    const { size, travel, max } = this.metrics()
    if (e.target !== this.thumb) {
      // next to the thumb: go there
      const at = (e.clientX - this.bar.getBoundingClientRect().left - size / 2) / travel
      const done = Math.min(1, Math.max(0, at))
      this.wrapper.scrollLeft = max * (this.rtl() ? done - 1 : done)
    }
    this.drag = { x: e.clientX, left: this.wrapper.scrollLeft }
    this.bar.setPointerCapture(e.pointerId)
    this.bar.dataset.dragging = 'true'
  }

  private onMove = (e: PointerEvent) => {
    if (!this.drag) return
    const { travel, max } = this.metrics()
    this.wrapper.scrollLeft = this.drag.left + ((e.clientX - this.drag.x) / travel) * max
  }

  private onUp = () => {
    this.drag = null
    delete this.bar.dataset.dragging
  }
}
