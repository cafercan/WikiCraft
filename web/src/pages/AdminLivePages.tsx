// Admin → Live editing: the pages open in the live editor on this server and who is on them (issue #35).
import { t as tr } from '../i18n'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { Avatar, Spinner } from '../ui'

interface LivePage {
  id: string
  title: string
  kind: string
  spaceKey: string
  spaceName: string
  people: { id: string; name: string }[]
  /** connections without sign-in (public links) */
  anonymous: number
}

export default function AdminLivePages() {
  const pages = useQuery({ queryKey: ['admin-live-pages'], queryFn: () => api.get<LivePage[]>('/admin/live-pages'), refetchInterval: 10_000 })
  return (
    <div>
      <h3 style={{ marginTop: 0 }}>{tr('Pages open for editing')}</h3>
      <p className="muted small" style={{ marginTop: 0 }}>
        {tr('Pages open in the live editor on this server, and who has them open. A page stays here for a moment after the last person leaves, until its changes are saved.')}
      </p>
      {pages.isLoading && <Spinner />}
      {pages.data?.length === 0 && <p className="muted">{tr('No page is open right now.')}</p>}
      {!!pages.data?.length && (
        <table className="list">
          <thead>
            <tr><th>{tr('Page')}</th><th>{tr('Space')}</th><th>{tr('Open by')}</th></tr>
          </thead>
          <tbody>
            {pages.data.map((p) => (
              <tr key={p.id}>
                <td><Link to={`/pages/${p.id}`}>{p.title || tr('Untitled')}</Link></td>
                <td><Link to={`/spaces/${p.spaceKey}`}>{p.spaceName}</Link></td>
                <td>
                  <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    {p.people.map((u) => <span key={u.id} className="row"><Avatar name={u.name} id={u.id} size={22} /> {u.name}</span>)}
                    {p.anonymous > 0 && <span className="muted">{tr('{count} without sign-in', { count: p.anonymous })}</span>}
                    {!p.people.length && !p.anonymous && <span className="muted">{tr('nobody (saving)')}</span>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
