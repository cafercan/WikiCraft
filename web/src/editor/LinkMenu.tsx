// While editing, a click on a link puts the cursor into it (Ctrl/Cmd+click follows it). This menu
// then shows the link's address with buttons to open, change or remove it, so links can be
// followed without knowing the shortcut.

import { t as tr } from '../i18n'
import { BubbleMenu } from '@tiptap/react/menus'
import { useEditorState, type Editor } from '@tiptap/react'
import { ExternalLink, Pencil, Unlink } from 'lucide-react'

/** The link element at the cursor. */
function linkElement(editor: Editor): HTMLAnchorElement | null {
  const { node } = editor.view.domAtPos(editor.state.selection.from)
  const el = node instanceof HTMLElement ? node : node.parentElement
  return el?.closest('a') ?? null
}

export function LinkMenu({ editor, onOpen, onEdit }: { editor: Editor; onOpen: (href: string) => void; onEdit: () => void }) {
  const href = useEditorState({ editor, selector: (ctx) => (ctx.editor.isActive('link') ? ((ctx.editor.getAttributes('link').href as string | undefined) ?? '') : '') })
  const keep = (e: React.MouseEvent) => e.preventDefault()
  const b = (title: string, onClick: () => void, icon: React.ReactNode) => (
    <button type="button" className="icon-btn" title={title} aria-label={title} onMouseDown={keep} onClick={onClick}>
      {icon}
    </button>
  )
  return (
    <BubbleMenu
      className="floating-menu"
      editor={editor}
      pluginKey="linkMenu"
      shouldShow={({ editor, state }) => editor.isEditable && state.selection.empty && editor.isActive('link') && !!editor.getAttributes('link').href}
      getReferencedVirtualElement={() => {
        const a = linkElement(editor)
        return a ? { getBoundingClientRect: () => a.getBoundingClientRect(), getClientRects: () => a.getClientRects() } : null
      }}
      options={{ placement: 'bottom-start', offset: 6 }}
    >
      <div className="bubble link-menu">
        <a
          className="link-menu-url"
          href={href}
          title={href}
          onMouseDown={keep}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onOpen(href)
          }}
        >
          {href}
        </a>
        <span className="sep" />
        {b(tr('Open link'), () => onOpen(href), <ExternalLink size={15} />)}
        {b(tr('Edit link'), onEdit, <Pencil size={15} />)}
        {b(tr('Remove link'), () => editor.chain().focus().extendMarkRange('link').unsetLink().run(), <Unlink size={15} />)}
      </div>
    </BubbleMenu>
  )
}
