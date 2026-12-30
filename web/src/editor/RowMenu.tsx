import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, MoreHorizontal, Trash2 } from 'lucide-react'
import { t as tr } from '../i18n'
import { api, can, type Page } from '../api'
import { useFloatingMenu } from '../components/floatingMenu'
import { askTrash, mayTrash } from '../components/trash'
import { useToast } from '../ui'
import type { ReportPage } from './reportRows'

/** What can be done with the page of a row in a report. `onCopied` gets the id of the copy,
 *  `onTrashed` that of the page. */
export function RowMenu({ page, onCopied, onTrashed }: { page: ReportPage; onCopied: (id: string) => Promise<void>; onTrashed: (id: string) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { button, menu, place, setPlace, open, style } = useFloatingMenu(220, 130)
  // (a disabled button would lose the focus)
  const [busy, setBusy] = useState(false)
  const full = useQuery({ queryKey: ['page', page.id], queryFn: () => api.get<Page>(`/pages/${page.id}`), enabled: open })
  const run = async (work: () => Promise<void>) => {
    const table = button.current?.closest('table')
    setPlace(null)
    button.current?.focus({ preventScroll: true })
    setBusy(true)
    try {
      await work()
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    } finally {
      setBusy(false)
      // a row that is gone takes the focus with it
      requestAnimationFrame(() => { if (document.activeElement === document.body) table?.querySelector('button')?.focus({ preventScroll: true }) })
    }
  }
  const copy = async () => {
    const title = tr('Copy of {title}', { title: page.title })
    const { id } = await api.post<{ id: string }>(`/pages/${page.id}/copy`, { title, includeChildren: false })
    qc.invalidateQueries({ queryKey: ['tree'] })
    await onCopied(id)
    toast(tr('“{title}” was added.', { title }))
  }
  const trash = async () => {
    if (!(await askTrash(qc, page))) return
    await api.del(`/pages/${page.id}`)
    qc.invalidateQueries({ queryKey: ['tree'] })
    toast(tr('Moved to trash'))
    onTrashed(page.id)
    await qc.invalidateQueries({ queryKey: ['report-props'] })
  }
  const name = tr('More for “{title}”', { title: page.title })
  const p = full.data
  return (
    <>
      <button ref={button} className="row-menu-btn" title={name} aria-label={name} aria-expanded={open} aria-disabled={busy} onClick={(e) => { if (!busy) setPlace(open ? null : e.currentTarget.getBoundingClientRect()) }}><MoreHorizontal size={15} aria-hidden="true" /></button>
      {place && createPortal(
        <div ref={menu} className="menu file-menu" role="group" aria-label={name} style={style} onClick={(e) => e.stopPropagation()}>
          <div className="file-menu-name" title={page.title}>{page.title}</div>
          {/* (the server decides about pages below that the reader can't delete) */}
          <button className="menu-item" title={tr('Without the pages below it')} disabled={!p || !can(p.access, p.kind === 'blog' ? 'blog.add' : 'page.add')} onClick={() => void run(copy)}><Copy size={15} aria-hidden="true" /> {tr('Duplicate')}</button>
          <div className="menu-sep" />
          <button className="menu-item" disabled={!p || !mayTrash(p)} onClick={() => void run(trash)}><Trash2 size={15} aria-hidden="true" /> {tr('Move to trash')}…</button>
        </div>, document.body)}
    </>
  )
}
