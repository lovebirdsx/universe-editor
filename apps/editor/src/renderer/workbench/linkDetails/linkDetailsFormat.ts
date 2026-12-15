const DEFAULT_MAX_LENGTH = 140

/** Keep both ends (scheme/root and filename/tail) when an address must be clipped. */
export function shortenMiddle(value: string, maxLength = DEFAULT_MAX_LENGTH): string {
  if (value.length <= maxLength) return value
  if (maxLength <= 1) return '…'
  const head = Math.ceil((maxLength - 1) * 0.55)
  const tail = maxLength - 1 - head
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`
}

/** Never expose credentials embedded in a URL on a hover card. */
export function maskUrlCredentials(href: string): string {
  try {
    const url = new URL(href)
    if (url.username === '' && url.password === '') return href
    url.username = '***'
    url.password = ''
    return url.toString()
  } catch {
    return maskRawUrlCredentials(href)
  }
}

/** Even malformed URLs must not echo an authority that carries `user:pass@`. */
function maskRawUrlCredentials(href: string): string {
  const schemeEnd = href.indexOf('://')
  if (schemeEnd < 0) return href
  const authorityStart = schemeEnd + 3
  let authorityEnd = href.length
  for (const delimiter of ['/', '?', '#']) {
    const index = href.indexOf(delimiter, authorityStart)
    if (index >= 0 && index < authorityEnd) authorityEnd = index
  }
  const at = href.lastIndexOf('@', authorityEnd - 1)
  if (at < authorityStart || at >= authorityEnd) return href
  return `${href.slice(0, authorityStart)}***${href.slice(at)}`
}

export function webLinkDetails(href: string): {
  readonly title: string
  readonly location: string
} {
  const masked = maskUrlCredentials(href)
  try {
    const url = new URL(masked)
    const host = url.host || url.protocol.replace(/:$/, '')
    return { title: host, location: shortenMiddle(masked) }
  } catch {
    return { title: shortenMiddle(masked), location: masked }
  }
}

export function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}
