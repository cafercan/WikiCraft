import { t as tr } from '../i18n'
import { createPortal } from 'react-dom'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { CircleMinus, ExternalLink, MoreVertical, Pencil, Trash2 } from 'lucide-react'
import { api } from '../api'
import { useToast } from '../ui'
import { useFloatingMenu } from './floatingMenu'

interface NamedFile {
  id: string
  filename: string
}

/** Shows a page's files as they are now: in its attachments, its properties and in reports. */
export const refreshFiles = (qc: QueryClient, page: string) => Promise.all([['attachments', page], ['page', page], ['report-props']].map((queryKey) => qc.invalidateQueries({ queryKey })))

/** Where a file is; with its name, as browsers keep an address with the name it had for a while. */
export const fileUrl = (file: NamedFile) => `/api/attachments/${file.id}/content?name=${encodeURIComponent(file.filename)}`

/** Asks for a new name; false: it stays. The ending isn't changed, as it says what the file is. */
export async function renameFile(file: NamedFile) {
  // not the end of `report 12.05`
  const ending = file.filename.match(/[^.](\.(?=\d*[a-z])[a-z0-9]{1,10})$/i)?.[1] ?? ''
  const old = file.filename.slice(0, file.filename.length - ending.length)
  const typed = window.prompt(ending ? tr('New name of the file (it still ends in {ending})', { ending }) : tr('New name of the file'), old)
  let name = typed?.replace(/[/\\]/g, '-').trim() ?? ''
  if (ending && name.toLowerCase().endsWith(ending.toLowerCase())) name = name.slice(0, -ending.length).trim()
  if (!name || name === old) return false
  await api.patch(`/attachments/${file.id}`, { filename: name + ending })
  return true
}

/** The ⋮ beside a file in a property. The menu is outside the table, which would cut it off where
 *  it scrolls. */
export function FileMenu({ file, page, mayRename = true, mayDelete = true, onRemove }: { file: NamedFile; page: string; mayRename?: boolean; mayDelete?: boolean; onRemove: () => Promise<unknown> }) {
  const qc = useQueryClient()
  const toast = useToast()
  const { button, menu, place, setPlace, open, style } = useFloatingMenu(240, 190)
  const run = async (work: () => Promise<unknown>) => {
    setPlace(null)
    button.current?.focus()
    try {
      if ((await work()) !== false) await refreshFiles(qc, page)
    } catch (e) {
      toast(e instanceof Error ? e.message : tr('error'))
    }
  }
  const erase = async () => {
    if (!confirm(tr('Delete {filename}?', { filename: file.filename }))) return false
    await api.del(`/attachments/${file.id}`)
  }
  const name = tr('More for {filename}', { filename: file.filename })
  return (
    <>
      <button ref={button} type="button" className="file-menu-btn" title={name} aria-label={name} aria-expanded={open} onClick={(e) => { e.stopPropagation(); setPlace(open ? null : e.currentTarget.getBoundingClientRect()) }}><MoreVertical size={14} aria-hidden="true" /></button>
      {place && createPortal(
        <div
          ref={menu}
          className="menu file-menu"
          role="group"
          aria-label={name}
          style={style}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="file-menu-name" title={file.filename}>{file.filename}</div>
          <a className="menu-item" href={fileUrl(file)} target="_blank" rel="noopener noreferrer" onClick={() => setPlace(null)}><ExternalLink size={15} aria-hidden="true" /> {tr('Open')}</a>
          {mayRename && <button className="menu-item" onClick={() => void run(() => renameFile(file))}><Pencil size={15} aria-hidden="true" /> {tr('Rename…')}</button>}
          <button className="menu-item" title={tr('It stays attached to the page')} onClick={() => void run(onRemove)}><CircleMinus size={15} aria-hidden="true" /> {tr('Remove from this property')}</button>
          {mayDelete && (
            <>
              <div className="menu-sep" />
              <button className="menu-item" onClick={() => void run(erase)}><Trash2 size={15} aria-hidden="true" /> {tr('Delete the file…')}</button>
            </>
          )}
        </div>,
        document.body,
      )}
    </>
  )
}
