import { t } from '../i18n'
import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Search, Home as HomeIcon, LayoutGrid, Star, Settings, Plus, LogOut, Moon, Shield, Menu, Trash2, UserCog, Newspaper, ListChecks, Download, Info, TriangleAlert, CircleCheck, X, Keyboard, FolderPlus, Users, Link2, ExternalLink, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import ShortcutsDialog from './ShortcutsDialog'
import { api, can, type Page, type Space } from '../api'
import { Avatar, Logo, SpaceIcon, useFeatures, useMe } from '../ui'
import SpaceTree from './SpaceTree'
import { SidebarResizeHandle } from './ResizeHandle'
import SearchPalette, { type PaletteAction } from './SearchPalette'
import CreateSpaceDialog from './CreateSpaceDialog'
import NotificationsMenu from './NotificationsMenu'
import TemplatePicker from './TemplatePicker'
import { applySpaceAccent } from '../look'
import { useCurrentPageId } from '../pagePath'

export function useCurrentSpaceKey(): string | undefined {
  const spaceMatch = useMatch('/spaces/:key/*')
  const treeSpaceKey = useLocation().state?.treeSpaceKey
  const pageId = useCurrentPageId()
  const page = useQuery({ queryKey: ['page', pageId], queryFn: () => api.get<Page>(`/pages/${pageId}`), enabled: !!pageId, retry: false })
  // The tree already knows the target's space while the page request is pending.
  const pendingSpaceKey = pageId && page.isPending && typeof treeSpaceKey === 'string' ? treeSpaceKey : undefined
  return spaceMatch?.params.key ?? page.data?.spaceKey ?? pendingSpaceKey
}

const SIDEBAR_HIDDEN = 'wc-sidebar-hidden'

function sidebarHidden() {
  try {
    return localStorage.getItem(SIDEBAR_HIDDEN) === '1'
  } catch {
    return false
  }
}

export default function Layout() {
  const me = useMe()
  const features = useFeatures()
  const user = me.data?.user
  const nav = useNavigate()
  const qc = useQueryClient()
  const loc = useLocation()
  const [search, setSearch] = useState(false)
  const [createSpace, setCreateSpace] = useState(false)
  const [createPage, setCreatePage] = useState(false)
  const [userMenu, setUserMenu] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  // on wide screens; phones open the sidebar over the page (mobileOpen)
  const [hidden, setHidden] = useState(sidebarHidden)
  const toggleSidebar = () => setHidden((h) => !h)
  useEffect(() => {
    try {
      if (hidden) localStorage.setItem(SIDEBAR_HIDDEN, '1')
      else localStorage.removeItem(SIDEBAR_HIDDEN)
    } catch {
      /* without storage it lasts until the page is reloaded */
    }
  }, [hidden])
  // Keep expanded branches while a page's space is being resolved during navigation.
  const [openTreeNodes, setOpenTreeNodes] = useState<Record<string, boolean>>({})
  const spaceKey = useCurrentSpaceKey()
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: () => api.get<Space[]>('/spaces') })
  const favorites = useQuery({ queryKey: ['favorites'], queryFn: () => api.get<{ id: string; title: string }[]>('/favorites'), enabled: !!user })
  const current = spaces.data?.find((s) => s.key.toLowerCase() === spaceKey?.toLowerCase())
  const canCreateSpace = features.memberSpaceCreation === true
  const personalSpace = user && spaces.data?.find((s) => s.personalOwnerId === user.id)

  // inside a space, its own accent colour (Space settings → Look) replaces the workspace's
  const spaceAccent = current?.look?.accentColor
  useEffect(() => {
    applySpaceAccent(spaceAccent)
    return () => applySpaceAccent(null)
  }, [spaceAccent])

  useEffect(() => setMobileOpen(false), [loc.pathname])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearch(true)
      }
      // (the key with \ is another one on British keyboards, and some keyboards only have it with AltGr)
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault()
        setHidden((h) => !h)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const logout = async () => {
    await api.post('/auth/logout')
    qc.clear()
    location.href = '/login'
  }
  const toggleTheme = () => {
    const isDark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches)
    const next = isDark ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    try {
      localStorage.setItem('wc-theme', next)
    } catch {
      /* ignore */
    }
  }

  // Ctrl+K actions, for where you are and what you may do
  const canCreate = !!user && !!current && current.role !== 'viewer' && current.role !== 'commenter' && can(current, 'page.add')
  const isAdmin = !!user && (user.role === 'owner' || user.role === 'admin')
  const paletteActions: PaletteAction[] = [
    ...(canCreate
      ? [
          { id: 'create-page', label: t('Create page'), hint: t('in {name}', { name: current!.name }), keywords: t('new add template'), icon: <Plus size={14} />, run: () => setCreatePage(true) },
          {
            id: 'create-folder',
            label: t('Create folder'),
            hint: t('in {name}', { name: current!.name }),
            keywords: t('new add'),
            icon: <FolderPlus size={14} />,
            run: async () => {
              const r = await api.post<{ id: string }>('/pages', { spaceKey: current!.key, kind: 'folder', title: t('New folder') })
              qc.invalidateQueries({ queryKey: ['tree', current!.key] })
              nav(`/pages/${r.id}?new=1`)
            },
          },
        ]
      : []),
    ...(canCreateSpace ? [{ id: 'create-space', label: t('Create space'), keywords: t('new add'), icon: <LayoutGrid size={14} />, run: () => setCreateSpace(true) }] : []),
    { id: 'home', label: t('Go to Home'), keywords: t('dashboard recent'), icon: <HomeIcon size={14} />, run: () => nav('/') },
    { id: 'spaces', label: t('Go to Spaces'), keywords: t('directory all'), icon: <LayoutGrid size={14} />, run: () => nav('/spaces') },
    { id: 'people', label: t('Go to People'), keywords: t('directory colleagues team profile'), icon: <Users size={14} />, run: () => nav('/people') },
    ...(user ? [{ id: 'tasks', label: t('Go to My tasks'), keywords: t('todo assigned'), icon: <ListChecks size={14} />, run: () => nav('/tasks') }] : []),
    ...(current
      ? [
          { id: 'space-blog', label: t('Open the blog'), hint: current.name, keywords: t('news posts'), icon: <Newspaper size={14} />, run: () => nav(`/spaces/${current.key}/blog`) },
          ...(current.role === 'admin' || current.role === 'editor'
            ? [{ id: 'space-trash', label: t('Open the trash'), hint: current.name, keywords: t('deleted restore'), icon: <Trash2 size={14} />, run: () => nav(`/spaces/${current.key}/settings?tab=trash`) }]
            : []),
          ...(current.role === 'admin'
            ? [{ id: 'space-settings', label: t('Space settings'), hint: current.name, keywords: t('permissions details'), icon: <Settings size={14} />, run: () => nav(`/spaces/${current.key}/settings`) }]
            : []),
        ]
      : []),
    ...(user ? [{ id: 'profile', label: t('Profile and settings'), keywords: t('account password api token two-factor notifications'), icon: <UserCog size={14} />, run: () => nav('/settings') }] : []),
    ...(isAdmin ? [{ id: 'admin', label: t('Administration'), keywords: t('admin users groups import audit'), icon: <Shield size={14} />, run: () => nav('/admin') }] : []),
    { id: 'theme', label: t('Toggle dark mode'), keywords: t('theme light dark'), icon: <Moon size={14} />, run: toggleTheme },
    { id: 'sidebar', label: hidden ? t('Show the sidebar') : t('Hide the sidebar'), keywords: t('navigation page tree'), icon: hidden ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />, run: toggleSidebar },
    { id: 'shortcuts', label: t('Keyboard shortcuts'), keywords: t('keys help'), icon: <Keyboard size={14} />, run: () => window.dispatchEvent(new Event('wikicraft:shortcuts')) },
  ]

  return (
    <div className={`shell ${mobileOpen ? 'sidebar-open' : ''}${hidden ? ' sidebar-hidden' : ''}`}>
      <header className="topbar">
        <button className="icon-btn mobile-only" onClick={() => setMobileOpen((o) => !o)} aria-label={t('Menu')}>
          <Menu size={18} />
        </button>
        <button
          className="icon-btn desktop-only"
          onClick={toggleSidebar}
          title={hidden ? t('Show the sidebar') : t('Hide the sidebar')}
          aria-label={hidden ? t('Show the sidebar') : t('Hide the sidebar')}
          aria-expanded={!hidden}
          aria-controls="navigation-sidebar"
        >
          {hidden ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>
        <Link to="/" className="logo-link" style={{ textDecoration: 'none' }}>
          <Logo />
        </Link>
        <button className="search-trigger" onClick={() => setSearch(true)}>
          <Search size={15} /> <span className="search-label">{t('Search pages…')}</span> <span className="spacer" /> <span className="kbd">{t('Ctrl K')}</span>
        </button>
        <span className="spacer" />
        {canCreate && (
          <button className="btn btn-primary create-btn" onClick={() => setCreatePage(true)} aria-label={t('Create')}>
            <Plus size={15} /> <span className="create-label">{t('Create')}</span>
          </button>
        )}
        {user && <NotificationsMenu />}
        <button className="icon-btn" onClick={toggleTheme} title={t('Toggle dark mode')}>
          <Moon size={16} />
        </button>
        {user ? (
          <div style={{ position: 'relative' }}>
            <button className="icon-btn" onClick={() => setUserMenu((o) => !o)} style={{ width: 'auto', padding: '0 4px' }}>
              <Avatar name={user.name} id={user.id} />
            </button>
            {userMenu && (
              <div className="dropdown menu" onMouseLeave={() => setUserMenu(false)}>
                <div className="menu-item" style={{ cursor: 'default' }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{user.name}</div>
                    <div className="mi-desc">{user.email}</div>
                  </div>
                </div>
                {user.role !== 'guest' && features.personalSpaces !== false && (personalSpace || canCreateSpace) && (
                  <div
                    className="menu-item"
                    onClick={async () => {
                      setUserMenu(false)
                      const s = personalSpace ?? await api.post<{ key: string }>('/me/space')
                      nav(`/spaces/${encodeURIComponent(s.key)}`)
                    }}
                  >
                    <Star size={15} />{' '}{t('Personal space')}</div>
                )}
                <button type="button" className="menu-item" onClick={() => { setUserMenu(false); nav('/settings') }}>
                  <UserCog size={15} />{' '}{t('Profile, API tokens & AI')}</button>
                {(user.role === 'owner' || user.role === 'admin') && (
                  <button type="button" className="menu-item" onClick={() => { setUserMenu(false); nav('/admin') }}>
                    <Shield size={15} />{' '}{t('Administration')}</button>
                )}
                <button type="button" className="menu-item" onClick={logout}>
                  <LogOut size={15} />{' '}{t('Log out')}</button>
              </div>
            )}
          </div>
        ) : (
          <Link className="btn" to="/login">{t('Log in')}</Link>
        )}
      </header>

      <aside className="sidebar" id="navigation-sidebar">
        <NavLink to="/" end className="nav-item">
          <HomeIcon size={16} />{' '}{t('Home')}</NavLink>
        <NavLink to="/spaces" end className="nav-item">
          <LayoutGrid size={16} />{' '}{t('Spaces')}</NavLink>
        {user && (
          <NavLink to="/tasks" className="nav-item">
            <ListChecks size={16} />{' '}{t('My tasks')}</NavLink>
        )}
        {user && user.role !== 'guest' && (
          <NavLink to="/people" className="nav-item">
            <Users size={16} />{' '}{t('People')}</NavLink>
        )}
        {user && (user.role === 'owner' || user.role === 'admin') && (
          <NavLink to="/admin" className="nav-item">
            <Shield size={16} />{' '}{t('Admin')}</NavLink>
        )}

        {current ? (
          <>
            <div className="sidebar-section" style={{ marginTop: 18 }}>{t('Space')}</div>
            <Link to={`/spaces/${current.key}`} className="space-switch" style={{ color: 'var(--text)', textDecoration: 'none' }}>
              <SpaceIcon space={current} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current.name}</div>
                <div className="faint small">{t('{pageCount} pages', { pageCount: current.pageCount })}</div>
              </div>
            </Link>
            {!current.look?.hideBlog && (
              <NavLink to={`/spaces/${current.key}/blog`} className="nav-item" style={{ marginTop: 4 }}>
                <Newspaper size={15} />{' '}{t('Blog')}</NavLink>
            )}
            {!!current.shortcuts?.length && (
              <nav aria-label={t('Space shortcuts')} className="space-shortcuts">
                {current.shortcuts.map((s, i) =>
                  s.url.startsWith('/') ? (
                    <NavLink key={i} to={s.url} end className="nav-item">
                      <Link2 size={15} /> <span className="ellipsis">{s.title}</span>
                    </NavLink>
                  ) : (
                    <a key={i} href={s.url} target="_blank" rel="noopener noreferrer" className="nav-item" title={s.url}>
                      <ExternalLink size={15} /> <span className="ellipsis">{s.title}</span>
                    </a>
                  ),
                )}
              </nav>
            )}
            <SpaceTree space={current} open={openTreeNodes} setOpen={setOpenTreeNodes} />
            {current.role === 'admin' && (
              <NavLink to={`/spaces/${current.key}/settings`} className={({ isActive }) => `nav-item${isActive && !['trash', 'export'].includes(new URLSearchParams(loc.search).get('tab') ?? '') ? ' active' : ''}`} style={{ marginTop: 8 }}>
                <Settings size={15} />{' '}{t('Space settings')}</NavLink>
            )}
            {(current.role === 'admin' || current.role === 'editor') && (
              <NavLink to={`/spaces/${current.key}/settings?tab=trash`} className={({ isActive }) => `nav-item${isActive && (new URLSearchParams(loc.search).get('tab') ?? '') === 'trash' ? ' active' : ''}`}>
                <Trash2 size={15} />{' '}{t('Trash')}</NavLink>
            )}
            {current.role !== 'admin' && can(current, 'export') && (
              <NavLink to={`/spaces/${current.key}/settings?tab=export`} className={({ isActive }) => `nav-item${isActive && (new URLSearchParams(loc.search).get('tab') ?? '') === 'export' ? ' active' : ''}`}>
                <Download size={15} />{' '}{t('Export')}</NavLink>
            )}
          </>
        ) : (
          <>
            {!!favorites.data?.length && (
              <>
                <div className="sidebar-section">
                  <Star size={12} style={{ marginRight: 4 }} />{' '}{t('Starred')}</div>
                {favorites.data.slice(0, 10).map((f) => (
                  <NavLink key={f.id} to={`/pages/${f.id}`} className="nav-item">
                    <Star size={14} /> {f.title}
                  </NavLink>
                ))}
              </>
            )}
            <div className="sidebar-section">{t('Spaces')}{' '}<span className="spacer" />
              {canCreateSpace && (
                <button className="icon-btn" style={{ width: 22, height: 22 }} title={t('Create space')} onClick={() => setCreateSpace(true)}>
                  <Plus size={14} />
                </button>
              )}
            </div>
            {[...(spaces.data ?? [])]
              .sort((a, b) => Number(!!b.starred) - Number(!!a.starred))
              .map((s) => (
                <NavLink key={s.id} to={`/spaces/${s.key}`} className="nav-item">
                  <SpaceIcon space={s} size={20} /> <span className="nav-item-text">{s.name}</span>
                  {s.starred && <Star size={12} className="nav-star" fill="currentColor" aria-label={t('starred')} />}
                </NavLink>
              ))}
          </>
        )}
      </aside>
      <SidebarResizeHandle />

      <main className="main">
        <AnnouncementBanner />
        <Outlet />
          <ShortcutsDialog />
      </main>
      {search && <SearchPalette onClose={() => setSearch(false)} actions={paletteActions} />}
      {createSpace && canCreateSpace && <CreateSpaceDialog onClose={() => setCreateSpace(false)} />}
      {createPage && current && <TemplatePicker spaceKey={current.key} onClose={() => setCreatePage(false)} />}
    </div>
  )
}

const DISMISSED = 'wikicraft-announcement-dismissed'

/** The workspace announcement (Admin → Overview); dismissed until it changes. */
function AnnouncementBanner() {
  const q = useQuery({
    queryKey: ['announcement'],
    queryFn: () => api.get<{ text: string; level: 'info' | 'warning' | 'success'; id: string } | null>('/announcement'),
    staleTime: 5 * 60_000,
  })
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISSED)
    } catch {
      return null
    }
  })
  const a = q.data
  if (!a || a.id === dismissed) return null
  const Icon = a.level === 'warning' ? TriangleAlert : a.level === 'success' ? CircleCheck : Info
  return (
    <div className={`announcement announcement-${a.level}`} role="status">
      <Icon size={16} className="announcement-icon" />
      <span className="announcement-text">
        {a.text.split(/(https?:\/\/[^\s]+)/).map((part, i) =>
          i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer noopener">{part}</a> : part,
        )}
      </span>
      <button
        className="icon-btn"
        title={t('Dismiss')}
        aria-label={t('Dismiss announcement')}
        onClick={() => {
          try {
            localStorage.setItem(DISMISSED, a.id)
          } catch {
            /* private mode: hide for this visit only */
          }
          setDismissed(a.id)
        }}
      >
        <X size={15} />
      </button>
    </div>
  )
}
