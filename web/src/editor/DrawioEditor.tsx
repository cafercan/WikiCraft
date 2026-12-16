// The draw.io editor (diagrams.net in embed mode, or a self-hosted draw.io), in a full-screen
// frame. It talks to the page only through postMessage (draw.io's JSON embed protocol): the
// diagram is handed over and comes back as XML plus a PNG preview; nothing is uploaded by draw.io.

import { t } from '../i18n'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/** A `data:` URL as a Blob (fetching it would need a looser content security policy). */
function dataUrlToBlob(url: string): Blob {
  const [head, data] = url.split(',', 2)
  const type = /data:([^;]+)/.exec(head)?.[1] ?? 'image/png'
  const bin = atob(data ?? '')
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type })
}

export default function DrawioEditor({
  url,
  initial,
  source,
  title,
  dark,
  onSave,
  onClose,
}: {
  /** the draw.io to use, e.g. https://embed.diagrams.net */
  url: string
  /** the diagram's XML (empty: a new diagram) */
  initial: string | null
  /** or where to read it from (an attachment of an imported diagram) */
  source?: string | null
  title?: string | null
  dark: boolean
  onSave: (xml: string, png: Blob) => Promise<void>
  onClose: () => void
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [slow, setSlow] = useState(false)
  const pending = useRef<{ xml: string; exit: boolean } | null>(null)
  const origin = new URL(url).origin
  // where draw.io actually runs: the configured address may redirect (app.diagrams.net and
  // www.draw.io end up on embed.diagrams.net), so the frame's first message decides
  const peer = useRef<string | null>(null)
  useEffect(() => {
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    const post = (msg: object) => frame.current?.contentWindow?.postMessage(JSON.stringify(msg), peer.current ?? origin)
    const onMessage = async (e: MessageEvent) => {
      // only the draw.io frame we opened
      if (e.source !== frame.current?.contentWindow || typeof e.data !== 'string') return
      if (peer.current ? e.origin !== peer.current : !e.origin.startsWith('https://') && e.origin !== origin) return
      let msg: { event?: string; xml?: string; exit?: boolean; data?: string }
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      if (!peer.current) {
        if (msg.event !== 'init') return
        peer.current = e.origin
      }
      if (msg.event === 'init') {
        let xml = initial ?? ''
        if (!xml && source) {
          try {
            xml = await (await fetch(source)).text()
          } catch {
            xml = ''
          }
        }
        post({ action: 'load', xml, autosave: 0, title: title ?? undefined })
        setLoaded(true)
      } else if (msg.event === 'save' && typeof msg.xml === 'string') {
        pending.current = { xml: msg.xml, exit: !!msg.exit }
        post({ action: 'export', format: 'png', xml: msg.xml, spinKey: 'saving', border: 8 })
      } else if (msg.event === 'export' && typeof msg.data === 'string') {
        const p = pending.current
        pending.current = null
        if (!p) return
        try {
          await onSave(p.xml, dataUrlToBlob(msg.data))
          post({ action: 'status', message: t('Saved'), modified: false })
          if (p.exit) onClose()
        } catch (err) {
          post({ action: 'dialog', title: t('Not saved'), message: err instanceof Error ? err.message : t('The diagram could not be saved.'), button: 'OK' })
        }
      } else if (msg.event === 'exit') {
        onClose()
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [origin, initial, source, title, onSave, onClose])
  // draw.io never answering (blocked by the network or a browser extension, or no draw.io at the
  // configured address) would leave a spinner without a way out
  useEffect(() => {
    if (loaded) return
    const timer = setTimeout(() => setSlow(true), 20_000)
    return () => clearTimeout(timer)
  }, [loaded])
  const params = new URLSearchParams({ embed: '1', proto: 'json', spin: '1', saveAndExit: '1', noExitBtn: '0', libraries: '1', ui: dark ? 'dark' : 'kennedy', lang: (navigator.language || 'en').slice(0, 2) })
  return createPortal(
    <div className="drawing-modal drawio-modal" role="dialog" aria-label={title ? t('Diagram: {title}', { title }) : t('Diagram')}>
      {!loaded && !slow && <div className="drawio-loading"><div className="spinner" />{' '}{t('Loading draw.io…')}</div>}
      {!loaded && slow && (
        <div className="drawio-loading drawio-failed" role="alert">
          <p>{t('draw.io at {address} doesn\'t answer. Your network or a browser extension may be blocking it, or an administrator can check the draw.io address in Admin → Overview.', { address: origin })}</p>
          <button type="button" className="btn" onClick={onClose}>{t('Close')}</button>
        </div>
      )}
      <iframe
        ref={frame}
        title={t('draw.io diagram editor')}
        src={`${url}/?${params}`}
        // diagrams.net (Cloudflare) answers 403 when the referrer is a wiki on a non-standard port (issue #16)
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-forms"
      />
    </div>,
    document.body,
  )
}
