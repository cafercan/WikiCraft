/** A typed address without a scheme ("www.example.com") would be a path on this wiki: add https://, mailto: or tel:. */
export function withScheme(url: string): string {
  const u = url.trim()
  // "example.com:8080" is a host with a port, not a scheme
  if (/^[^\s/:]+\.[^\s/:]+:\d{1,5}([/?#]|$)/.test(u)) return `https://${u}`
  if (!u || /^[a-z][a-z\d+.-]*:/i.test(u) || /^[/#?.]/.test(u)) return u
  if (/^[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(u)) return `mailto:${u}`
  if (/^\+\d[\d\s()./-]{4,}$/.test(u)) return `tel:${u.replace(/[^\d+]/g, '')}`
  return `https://${u}`
}

/** Whether the server keeps a link to this address (`safe_url` in crates/doc-model/src/html.rs). */
export function isLinkable(url: string): boolean {
  return /^(https?:\/\/|mailto:|tel:|[/#]|\.\.?\/)/i.test(url) || !url.includes(':')
}
