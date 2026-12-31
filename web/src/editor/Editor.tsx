import { t as tr } from '../i18n'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEditor, EditorContent, type Editor as TEditor } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import TextStyleMenu from './TextStyleMenu'
import EditorToolbar, { setToolbarHidden, toolbarHidden } from './EditorToolbar'
import DragHandle from '@tiptap/extension-drag-handle-react'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { CellSelection } from '@tiptap/pm/tables'
import { NodeSelection } from '@tiptap/pm/state'
import { Placeholder, CharacterCount } from '@tiptap/extensions'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import 'katex/dist/katex.min.css'
import { Bold, Italic, Underline, Strikethrough, Code, Link as LinkIcon, Link2, Highlighter, MessageSquarePlus, Heading2, List, PanelTopOpen } from 'lucide-react'
import type { Node as PMNode } from '@tiptap/pm/model'
import { api, initials, userColor, type Attachment, type Comment, type InlineComment, type Page, type PmNode, type User } from '../api'
import { contentExtensions } from './extensions'
import { issueRef } from './nodes'
import { EmoticonSuggest, PageLinkSuggest, SlashCommand, mentionSuggestion, slashItems } from './suggest'
import { TableMenu } from './TableMenu'
import { TableHandles } from './TableHandles'
import { lineAt } from './tableLines'
import { LinkMenu } from './LinkMenu'
import { BlockMenu } from './BlockMenu'
import LinkDialog, { canLink } from './LinkDialog'
import { FindBar, FindReplace, findKey } from './FindReplace'
import { HeadingIds } from './HeadingIds'
import { BLOCK_ID_ATTR, BlockIds, blockAt, blockHash, revealAnchor } from './BlockIds'
import { ChangeHighlights, setChangeHighlights } from './ChangeHighlights'
import { anchorSelection, InlineComments, inlineCommentsKey } from './InlineComments'
import { useToast } from '../ui'

/** The handle is for the innermost block under the mouse, also near its left edge, which the mouse
 *  crosses on its way to the handle. At its top edge it is for what the block is in: a panel, a quote. */
const NESTED = { edgeDetection: { edges: ['top' as const], threshold: 8, strength: 100 } }

/** Plain text that is probably Markdown: block syntax on some line, or inline emphasis/links. */
export function looksLikeMarkdown(text: string): boolean {
  if (!text.trim() || text.length > 1_000_000) return false
  const blocks = /^(#{1,6} \S|[-*+] \S|\d+[.)] \S|> \S|```|\|.+\|\s*$|- \[[ xX]\] )/m.test(text)
  const inline = /\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`/.test(text)
  return text.includes('\n') ? blocks || inline : inline
}

/** Tab-separated rows (cells copied from a spreadsheet or a terminal) → the rows' cells, or null. */
export function tsvRows(text: string): string[][] | null {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  if (lines.length < 2 || lines.length > 500) return null
  const rows = lines.map((l) => l.split('\t'))
  const cols = rows[0].length
  if (cols < 2 || cols > 40 || rows.some((r) => r.length !== cols)) return null
  return rows
}

function tsvTable(rows: string[][]) {
  const cell = (type: string, text: string) => ({
    type,
    content: [{ type: 'paragraph', content: text.trim() ? [{ type: 'text', text: text.trim() }] : [] }],
  })
  return {
    type: 'table',
    content: rows.map((r, i) => ({ type: 'tableRow', content: r.map((c) => cell(i === 0 ? 'tableHeader' : 'tableCell', c)) })),
  }
}

/** HTML with real structure (Word, Google Docs, web pages); editors like VS Code only send styled divs. */
function hasRichHtml(html: string): boolean {
  return /<(h[1-6]|ul|ol|li|table|p|strong|b|em|i|a|pre|blockquote|img)\b/i.test(html)
}

export interface Presence {
  clientId: number
  name: string
  color: string
}

interface Props {
  pageId: string
  /** the page's content as the server last sent it: shown read-only until the live document is there */
  content: PmNode
  user: User | null
  editable: boolean
  onPresence?: (users: Presence[]) => void
  onSynced?: (editor: TEditor) => void
  onCommentClick?: (commentId: string) => void
  onRequestComment?: (inline: InlineComment) => void
  onStats?: (words: number) => void
  /** block ids to tint as changed since the reader's last visit */
  highlightBlocks?: string[]
}

async function uploadFiles(pageId: string, files: File[]): Promise<Attachment[]> {
  const form = new FormData()
  files.forEach((f) => form.append('file', f, f.name))
  return api.upload<Attachment[]>(`/pages/${pageId}/attachments`, form)
}

function pickFiles(accept: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = true
    input.onchange = () => resolve(Array.from(input.files ?? []))
    input.click()
  })
}

/** The live document of a page and its connection. */
interface Live {
  ydoc: Y.Doc
  provider: WebsocketProvider
}

/** Opens the connection in an effect, not while rendering: React may throw a render away before it
 *  is on the page (Firefox does so on every page), and nobody would close that one's connection.
 *  The connection can take long to open; until the first sync the page's stored content is there to
 *  read. It must never get into the live document: Yjs would add it to the server's copy. */
export default function Editor(props: Props) {
  const { pageId } = props
  const [live, setLive] = useState<Live | null>(null)
  const [synced, setSynced] = useState(false)
  const onFirstSync = useCallback(() => setSynced(true), [])
  const previewRevealed = useRef(0)
  useEffect(() => {
    const ydoc = new Y.Doc()
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const provider = new WebsocketProvider(`${proto}://${location.host}/api/pages/${pageId}`, 'collab', ydoc, { disableBc: true, maxBackoffTime: 5000 })
    setLive({ ydoc, provider })
    return () => {
      setLive(null)
      setSynced(false)
      provider.destroy()
      ydoc.destroy()
    }
  }, [pageId])
  return (
    <>
      {!synced && <Preview {...props} provider={live?.provider} revealed={previewRevealed} />}
      {live && <LiveEditor {...props} {...live} synced={synced} onFirstSync={onFirstSync} previewRevealed={previewRevealed} />}
    </>
  )
}

/** Following links and mentions in page content. */
function useContentLinks(editor: TEditor | null) {
  const navigate = useNavigate()
  const openHref = (href: string) => {
    if (href.startsWith('/') && !href.startsWith('/api/')) navigate(href)
    else if (href.startsWith('#')) {
      if (editor && revealAnchor(editor.view, href)) history.replaceState(history.state, '', href)
    }
    else window.open(href, '_blank', 'noopener,noreferrer')
  }
  const onLinkClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement
    // @mentions open the person's profile (while editing: Ctrl/Cmd+click, like links)
    const mention = target.closest('[data-type="mention"]') as HTMLElement | null
    if (mention?.dataset.id && (!editor?.isEditable || e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      navigate(`/people/${mention.dataset.id}`)
      return
    }
    const a = target.closest('a') as HTMLAnchorElement | null
    if (!a || !a.getAttribute('href')) return
    const href = a.getAttribute('href')!
    if (editor?.isEditable && !(e.metaKey || e.ctrlKey)) return // editing: Ctrl/Cmd+click follows links (or the link menu)
    e.preventDefault()
    openHref(href)
  }
  return { openHref, onLinkClick }
}

/** The stored content, read-only, while the live document isn't there yet. */
function Preview({ pageId, content, editable, highlightBlocks, provider, revealed }: Props & { provider?: WebsocketProvider; revealed: React.RefObject<number> }) {
  const json = JSON.stringify(content)
  const editor = useEditor(
    {
      editable: false,
      extensions: [...contentExtensions(pageId, { readOnly: true }), HeadingIds, ChangeHighlights],
      content: JSON.parse(json),
      enableContentCheck: true,
      onContentError: () => {},
      editorProps: { attributes: { 'aria-label': tr('Page content') } },
    },
    [pageId],
  )
  // a page that was open before shows its cached content first, then the server's answer
  const shown = useRef(json)
  useEffect(() => {
    if (!editor || editor.isDestroyed || shown.current === json) return
    shown.current = json
    editor.commands.setContent(JSON.parse(json), { emitUpdate: false })
  }, [editor, json])
  const highlightKey = (highlightBlocks ?? []).join(',')
  useEffect(() => {
    if (editor && highlightKey) setChangeHighlights(editor, highlightKey.split(','))
  }, [editor, highlightKey])
  const { hash } = useLocation()
  useEffect(() => {
    if (!hash || !editor) return
    const t = setTimeout(() => {
      if (revealAnchor(editor.view, hash)) revealed.current = Date.now()
    }, 60)
    return () => clearTimeout(t)
  }, [hash, editor, revealed])
  const { onLinkClick } = useContentLinks(editor)
  return (
    <div onClick={onLinkClick} className="editor-root">
      {editable && <WaitingToolbar provider={provider} />}
      <EditorContent editor={editor} />
    </div>
  )
}

/** Keeps the toolbar's place, so the text doesn't move when it appears, and says after a moment
 *  why the page can't be edited yet. */
function WaitingToolbar({ provider }: { provider?: WebsocketProvider }) {
  const [slow, setSlow] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 1000)
    return () => clearTimeout(t)
  }, [])
  useEffect(() => {
    if (!provider) return
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'disconnected') setFailed(true)
    }
    provider.on('status', onStatus)
    return () => provider.off('status', onStatus)
  }, [provider])
  if (!slow && toolbarHidden()) return null
  return (
    <div className={`editor-toolbar editor-toolbar-waiting${slow ? ' slow' : ''}`} role="status">
      {slow && <><div className="spinner" /> {failed ? tr('Reconnecting…') : tr('Connecting…')}</>}
    </div>
  )
}

interface LiveProps extends Props, Live {
  /** the document has the server's state */
  synced: boolean
  onFirstSync: () => void
  /** when the preview scrolled to the address's anchor (0: it didn't) */
  previewRevealed: React.RefObject<number>
}

function LiveEditor({ pageId, user, editable, onPresence, onSynced, onCommentClick, onRequestComment, onStats, highlightBlocks, ydoc, provider, synced, onFirstSync, previewRevealed }: LiveProps) {
  const comments = useQuery({
    queryKey: ['comments', pageId],
    queryFn: () => api.get<Comment[]>(`/pages/${pageId}/comments`),
    enabled: !!onCommentClick,
  })
  const me = useMemo(() => ({ name: user?.name ?? tr('Guest'), color: userColor(user?.id ?? 'guest') }), [user])

  const upload = async (editor: TEditor, files: File[], asImage: boolean) => {
    if (!editor.isEditable || !files.length) return
    const rows = await uploadFiles(pageId, files)
    const nodes = rows.map((a) =>
      asImage && a.mediaType.startsWith('image/')
        ? { type: 'image', attrs: { src: `/api/attachments/${a.id}/content`, alt: a.filename } }
        : { type: 'attachment', attrs: { href: `/api/attachments/${a.id}/content`, name: a.filename } },
    )
    if (!editor.isDestroyed && editor.isEditable) editor.chain().focus().insertContent(nodes).run()
  }

  const editorRef = useRef<TEditor | null>(null)
  const editor = useEditor(
    {
      editable: false,
      extensions: [
        ...contentExtensions(pageId, { mention: { suggestion: mentionSuggestion as never } }),
        Collaboration.configure({ document: ydoc, field: 'default' }),
        CollaborationCaret.configure({ provider, user: me }),
        Placeholder.configure({ placeholder: ({ node }) => (node.type.name === 'heading' ? tr('Heading') : tr('Type \'/\' for commands, \'@\' to mention someone')) }),
        CharacterCount,
        PageLinkSuggest.configure({ pageId }),
        EmoticonSuggest,
        FindReplace,
        HeadingIds,
        BlockIds,
        ChangeHighlights,
        InlineComments,
        SlashCommand.configure({ items: slashItems((e) => pickFiles('image/*').then((f) => upload(e, f, true)), (e) => pickFiles('*/*').then((f) => upload(e, f, false))) }),
      ],
      editorProps: {
        // the editable area is a role=textbox: give it a name for screen readers
        attributes: { 'aria-label': tr('Page content') },
        handlePaste: (_view, event) => {
          const ed = editorRef.current
          if (!ed?.isEditable) return false
          const files = Array.from(event.clipboardData?.files ?? [])
          if (files.length) {
            upload(ed, files, true)
            return true
          }
          // Markdown text (from a .md file, a chat, a terminal) becomes formatted content
          const text = event.clipboardData?.getData('text/plain') ?? ''
          const html = event.clipboardData?.getData('text/html') ?? ''
          // a single issue address: an issue chip with its title and status
          const issue = !ed.isActive('codeBlock') && !/\s/.test(text.trim()) ? issueRef(text, true) : null
          if (issue) {
            event.preventDefault()
            ed.chain().focus().insertContent([{ type: 'issue', attrs: issue }, { type: 'text', text: ' ' }]).run()
            return true
          }
          // cells from a spreadsheet without HTML on the clipboard: a table (first row as header)
          const rows = !hasRichHtml(html) && !ed.isActive('codeBlock') && !ed.isActive('table') ? tsvRows(text) : null
          if (rows) {
            event.preventDefault()
            ed.chain().focus().insertContent(tsvTable(rows) as never).run()
            return true
          }
          if (looksLikeMarkdown(text) && !hasRichHtml(html) && !ed.isActive('codeBlock')) {
            event.preventDefault()
            api
              .post<{ content: { content?: unknown[] } }>('/markdown', { markdown: text })
              .then((r) => {
                if (!ed.isDestroyed && ed.isEditable) ed.chain().focus().insertContent((r.content.content ?? []) as never).run()
              })
              .catch(() => {
                if (!ed.isDestroyed && ed.isEditable) ed.chain().focus().insertContent(text).run()
              })
            return true
          }
          return false
        },
        handleDrop: (view, event) => {
          // an image of this page that is moved: some browsers also offer it as a file
          if (view.dragging) return false
          const files = Array.from((event as DragEvent).dataTransfer?.files ?? [])
          if (files.length && editorRef.current) {
            event.preventDefault()
            upload(editorRef.current, files, true)
            return true
          }
          return false
        },
      },
      onUpdate: ({ editor }) => onStats?.(editor.storage.characterCount.words()),
    },
    [pageId, provider],
  )
  editorRef.current = editor

  // coming back to this page soon shows the cached answer first: it should have the latest text
  const qc = useQueryClient()
  useEffect(() => {
    if (!editor || !synced) return
    return () => {
      const key = ['page', pageId]
      const content = editor.getJSON() as PmNode
      qc.setQueryData<Page>(key, (page) => page && { ...page, content }, { updatedAt: qc.getQueryState(key)?.dataUpdatedAt })
    }
  }, [editor, synced, pageId, qc])

  useEffect(() => {
    if (editor && synced && comments.data) {
      editor.view.dispatch(editor.state.tr.setMeta(inlineCommentsKey, comments.data))
    }
  }, [editor, synced, comments.data])

  // read-only until the initial sync: typing into the empty pre-sync doc would interleave with the server state.
  // `isEditable` mirrors it for rendering (setEditable alone doesn't re-render this component, so the
  // drag handle and table menu would only appear after some unrelated re-render)
  const [isEditable, setIsEditable] = useState(false)
  useEffect(() => {
    editor?.setEditable(editable && synced)
    setIsEditable(!!editor && editable && synced)
  }, [editor, editable, synced])

  useEffect(() => {
    const onSync = (isSynced: boolean) => {
      if (isSynced) {
        onFirstSync()
        if (editor) {
          onSynced?.(editor)
          onStats?.(editor.storage.characterCount.words())
        }
      }
    }
    provider.on('sync', onSync)
    const aw = provider.awareness
    const onAw = () => {
      const list: Presence[] = []
      aw.getStates().forEach((s, id) => {
        if (id !== aw.clientID && s.user) list.push({ clientId: id, name: s.user.name, color: s.user.color })
      })
      onPresence?.(list)
    }
    aw.on('change', onAw)
    // the connection was opened before this component: catch up with what it already told
    onSync(provider.synced)
    onAw()
    return () => {
      provider.off('sync', onSync)
      aw.off('change', onAw)
    }
  }, [provider, editor, onFirstSync, onPresence, onSynced, onStats])

  // find (Ctrl+F) and replace (Ctrl+H) while the page or its editor has focus
  const [find, setFind] = useState<{ replace: boolean; initial: string } | null>(null)
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || !editor || !synced) return
      const key = e.key.toLowerCase()
      if (key !== 'f' && key !== 'h') return
      const active = document.activeElement
      const inPage = !active || active === document.body || !!container.current?.contains(active)
      if (!inPage || (key === 'h' && !editor.isEditable)) return
      e.preventDefault()
      const { from, to } = editor.state.selection
      const selected = from !== to ? editor.state.doc.textBetween(from, to, ' ').slice(0, 200) : ''
      setFind((f) => ({ replace: key === 'h' || !!f?.replace, initial: selected || '' }))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editor, synced])

  // blocks changed since the last visit, once the document is there
  const highlightKey = (highlightBlocks ?? []).join(',')
  useEffect(() => {
    if (!synced || !editor) return
    setChangeHighlights(editor, highlightKey ? highlightKey.split(',') : [])
  }, [synced, editor, highlightKey])

  // `#block-<id>` / `#heading` in the URL: scroll to it once the document is there
  const { hash } = useLocation()
  useEffect(() => {
    if (!synced || !hash || !editor) return
    // the preview did so a while ago: the reader may have scrolled on since
    const before = previewRevealed.current
    previewRevealed.current = 0
    if (before && Date.now() - before > 2000) return
    const t = setTimeout(() => revealAnchor(editor.view, hash), 60)
    return () => clearTimeout(t)
  }, [synced, hash, editor, previewRevealed])

  // copy a link to a block: the drag handle (editing) or a hover button (reading)
  const toast = useToast()
  const copyBlockLink = (blockId: string) => {
    const url = `${location.origin}/pages/${pageId}${blockHash(blockId)}`
    navigator.clipboard.writeText(url).then(
      () => toast(tr('Link to this block copied')),
      () => window.prompt(tr('Link to this block'), url),
    )
  }
  const [handleNode, setHandleNode] = useState<PMNode | null>(null)
  const [handleInTable, setHandleInTable] = useState(false)
  const handleBlockId = (handleNode?.attrs[BLOCK_ID_ATTR] as string | null | undefined) ?? null
  const [hoverBlock, setHoverBlock] = useState<{ id: string; top: number; left: number } | null>(null)
  const onMouseMove = (e: React.MouseEvent) => {
    const root = container.current
    if (!root || !editor || editor.isEditable || !synced) return
    if ((e.target as HTMLElement).closest('.block-link-float')) return
    const view = editor.view
    const hit = view.dom.contains(e.target as Node) ? blockAt(view, e.clientX, e.clientY) : null
    const dom = hit ? view.nodeDOM(hit.pos) : null
    if (!hit || !(dom instanceof HTMLElement)) return setHoverBlock(null)
    const r = root.getBoundingClientRect()
    const top = dom.getBoundingClientRect().top - r.top
    const left = view.dom.getBoundingClientRect().left - r.left - 30
    setHoverBlock((b) => (b && b.id === hit.id && b.top === top && b.left === left ? b : { id: hit.id, top, left }))
  }

  // in-app navigation for internal links; inline comment clicks
  const { openHref, onLinkClick } = useContentLinks(editor)
  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement
    const commentEl = target.closest<HTMLElement>('[data-inline-comment]')
    if (commentEl?.dataset.inlineComment && onCommentClick && !(e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      onCommentClick(commentEl.dataset.inlineComment)
      return
    }
    onLinkClick(e)
  }

  const [linkDialog, setLinkDialog] = useState(false)
  const setLink = () => {
    if (editor && canLink(editor)) setLinkDialog(true)
  }
  const closeLinkDialog = useCallback(() => {
    setLinkDialog(false)
    editor?.commands.focus()
  }, [editor])

  const addComment = () => {
    if (!editor || !synced || !onRequestComment) return
    const inline = anchorSelection(editor.state)
    if (inline) onRequestComment(inline)
  }

  const [showToolbar, setShowToolbar] = useState(() => !toolbarHidden())
  const toggleToolbar = (show: boolean) => {
    setToolbarHidden(!show)
    setShowToolbar(show)
  }
  const onToolbarImage = () => {
    if (editor) pickFiles('image/*').then((f) => upload(editor, f, true))
  }

  return (
    <div onClick={onClick} ref={container} onMouseMove={onMouseMove} onMouseLeave={() => setHoverBlock(null)} className="editor-root">
      {editor && isEditable && (showToolbar ? (
        <EditorToolbar editor={editor} onImage={onToolbarImage} onLink={setLink} onHide={() => toggleToolbar(false)} />
      ) : (
        <div className="editor-toolbar-show">
          <button type="button" className="icon-btn" title={tr('Show the formatting toolbar')} aria-label={tr('Show the formatting toolbar')} onClick={() => toggleToolbar(true)}><PanelTopOpen size={15} /></button>
        </div>
      ))}
      {find && editor && <FindBar key={`${isEditable && find.replace}-${find.initial}`} editor={editor} withReplace={isEditable && find.replace} initial={find.initial} onClose={() => setFind(null)} />}
      {editor && synced && (
        <BubbleMenu editor={editor} className="floating-menu" shouldShow={({ editor, state }) => !state.selection.empty && !findKey.getState(state)?.query && (editor.isEditable || !!onRequestComment) && !editor.isActive('image') && !(state.selection instanceof CellSelection) && !(state.selection instanceof NodeSelection && state.selection.node.isBlock && state.selection.node.isAtom)}>
          <div className="bubble">
            {isEditable && (
              <>
                <button className={`icon-btn ${editor.isActive('bold') ? 'active' : ''}`} title={tr('Bold (Ctrl+B)')} onClick={() => editor.chain().focus().toggleBold().run()}><Bold size={15} /></button>
                <button className={`icon-btn ${editor.isActive('italic') ? 'active' : ''}`} title={tr('Italic (Ctrl+I)')} onClick={() => editor.chain().focus().toggleItalic().run()}><Italic size={15} /></button>
                <button className={`icon-btn ${editor.isActive('underline') ? 'active' : ''}`} title={tr('Underline (Ctrl+U)')} onClick={() => editor.chain().focus().toggleUnderline().run()}><Underline size={15} /></button>
                <button className={`icon-btn ${editor.isActive('strike') ? 'active' : ''}`} title={tr('Strikethrough')} onClick={() => editor.chain().focus().toggleStrike().run()}><Strikethrough size={15} /></button>
                <button className={`icon-btn ${editor.isActive('code') ? 'active' : ''}`} title={tr('Inline code')} onClick={() => editor.chain().focus().toggleCode().run()}><Code size={15} /></button>
                <button className={`icon-btn ${editor.isActive('highlight') ? 'active' : ''}`} title={tr('Highlight')} onClick={() => editor.chain().focus().toggleHighlight().run()}><Highlighter size={15} /></button>
                <TextStyleMenu editor={editor} />
                <span className="sep" />
                <button className={`icon-btn ${editor.isActive('heading', { level: 2 }) ? 'active' : ''}`} title={tr('Heading')} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}><Heading2 size={15} /></button>
                <button className={`icon-btn ${editor.isActive('bulletList') ? 'active' : ''}`} title={tr('Bullet list')} onClick={() => editor.chain().focus().toggleCellLists('bulletList').run() || editor.chain().focus().toggleBulletList().run()}><List size={15} /></button>
                <button className={`icon-btn ${editor.isActive('link') ? 'active' : ''}`} title={tr('Link')} onClick={setLink}><LinkIcon size={15} /></button>
                <span className="sep" />
              </>
            )}
            {onRequestComment && synced && (
              <button type="button" className="icon-btn" title={tr('Comment')} onMouseDown={(e) => e.preventDefault()} onClick={addComment}><MessageSquarePlus size={15} /></button>
            )}
          </div>
        </BubbleMenu>
      )}
      {editor && isEditable && <TableMenu editor={editor} />}
      {editor && isEditable && <TableHandles editor={editor} />}
      {editor && isEditable && <LinkMenu editor={editor} onOpen={openHref} onEdit={setLink} />}
      {editor && isEditable && linkDialog && <LinkDialog editor={editor} pageId={pageId} onUpload={async () => uploadFiles(pageId, (await pickFiles('')).slice(0, 1))} onClose={closeLinkDialog} />}
      {/* drag blocks (and list items) to move them; a click opens the block's menu */}
      {editor && isEditable && (
        <DragHandle editor={editor} className="drag-handle" nested={NESTED} onNodeChange={({ node, pos, editor }) => { setHandleNode(node); setHandleInTable(!!node && (node.type.name === 'table' || !!lineAt(editor.state.doc, pos, 'row'))) }}>
          {/* always there: the handle is placed by its width, and would cover the text if it grew. In a
              table its place is for the handle of the row, and the link is in the menu */}
          <button
            type="button"
            className="block-link"
            style={{ visibility: handleBlockId && !handleInTable ? undefined : 'hidden' }}
            title={tr('Copy link to this block')}
            aria-label={tr('Copy link to this block')}
            draggable={false}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              if (handleBlockId) copyBlockLink(handleBlockId)
            }}
          >
            <Link2 size={13} />
          </button>
          <BlockMenu editor={editor} node={handleNode} onCopyLink={copyBlockLink} />
        </DragHandle>
      )}
      {editor && !isEditable && hoverBlock && (
        <button
          type="button"
          className="block-link block-link-float"
          style={{ top: hoverBlock.top, left: hoverBlock.left }}
          title={tr('Copy link to this block')}
          aria-label={tr('Copy link to this block')}
          onClick={(e) => {
            e.stopPropagation()
            copyBlockLink(hoverBlock.id)
          }}
        >
          <Link2 size={13} />
        </button>
      )}
      {/* until then the preview is in its place */}
      {synced && <EditorContent editor={editor} />}
      {/* clicking the empty space below the document puts the cursor at the end */}
      <div
        style={{ minHeight: 120, cursor: isEditable ? 'text' : 'default' }}
        onMouseDown={(e) => {
          if (!editor?.isEditable) return
          e.preventDefault()
          const last = editor.state.doc.lastChild
          if (last && (last.type.name !== 'paragraph' || last.content.size > 0)) {
            editor.chain().focus('end').insertContentAt(editor.state.doc.content.size, { type: 'paragraph' }).focus('end').run()
          } else {
            editor.commands.focus('end')
          }
        }}
      />
    </div>
  )
}

/** Who else is here; click someone to jump to their cursor. */
export function PresenceAvatars({ users }: { users: Presence[] }) {
  const [missing, setMissing] = useState<string | null>(null)
  if (!users.length) return null
  const jump = (u: Presence) => {
    const labels = [...document.querySelectorAll<HTMLElement>('.ProseMirror .collaboration-carets__label, .ProseMirror .collaboration-cursor__label')]
    const caret = labels.find((l) => l.textContent === u.name)
    if (caret) {
      caret.scrollIntoView({ behavior: 'smooth', block: 'center' })
      const host = caret.parentElement
      host?.classList.add('caret-flash')
      setTimeout(() => host?.classList.remove('caret-flash'), 1600)
      setMissing(null)
    } else {
      setMissing(u.name)
      setTimeout(() => setMissing(null), 2500)
    }
  }
  return (
    <div className="presence" title={users.map((u) => u.name).join(', ')}>
      {users.slice(0, 5).map((u) => (
        <button key={u.clientId} type="button" className="avatar presence-avatar" style={{ backgroundColor: `color-mix(in srgb, ${u.color} var(--presence-colour-weight, 100%), black)` }} title={tr('{name}: jump to their cursor', { name: u.name })} onClick={() => jump(u)}>
          {initials(u.name)}
        </button>
      ))}
      {missing && <span className="presence-hint faint small">{tr('{missing} isn\'t editing right now', { missing })}</span>}
    </div>
  )
}
