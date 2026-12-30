import { createContext } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { api, can, type Backlink, type Page } from '../api'
import { t as tr } from '../i18n'

/** The page that is open. What it includes can be of another page. */
export const OpenPage = createContext<Page | null>(null)

/** "Delete own" also needs every page below to be yours (the server checks those). */
export const mayTrash = (p: Page) => p.access.admin && (can(p.access, p.kind === 'blog' ? 'blog.delete' : 'page.delete') || (!!p.access.own && can(p.access, 'delete.own')))

/** Asks before a page goes to the trash, and says so when other pages link to it: their links would break. */
export async function askTrash(qc: QueryClient, p: Pick<Page, 'id' | 'title'>) {
  const linked = await qc
    .fetchQuery({ queryKey: ['backlinks', p.id], queryFn: () => api.get<{ pages: Backlink[] }>(`/pages/${p.id}/backlinks`), staleTime: 30_000 })
    .then((r) => r.pages.length)
    .catch(() => 0)
  return confirm(linked
    ? tr('Move “{title}” and its child pages to the trash? {count} pages link to it, and their links will stop working.', { title: p.title, count: linked })
    : tr('Move “{title}” and its child pages to the trash?', { title: p.title }))
}
