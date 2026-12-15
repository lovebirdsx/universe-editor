import { describe, expect, it } from 'vitest'
import {
  baseName,
  maskUrlCredentials,
  shortenMiddle,
  webLinkDetails,
} from '../linkDetailsFormat.js'

describe('linkDetailsFormat', () => {
  it('keeps both ends of an overlong address', () => {
    const value = `https://example.com/${'a'.repeat(200)}/guide.md`
    const shortened = shortenMiddle(value, 40)
    expect(shortened).toContain('https://example.com/')
    expect(shortened).toContain('/guide.md')
    expect(shortened).toContain('…')
    expect(shortened.length).toBeLessThanOrEqual(40)
  })

  it('masks credentials embedded in a URL', () => {
    const url = maskUrlCredentials('https://user:secret@example.com/docs')
    expect(url).not.toContain('user')
    expect(url).not.toContain('secret')
    expect(url).toContain('example.com')
  })

  it('describes a web link by host and full masked address', () => {
    const details = webLinkDetails('https://user:secret@example.com/docs?q=1')
    expect(details.title).toBe('example.com')
    expect(details.location).toContain('/docs?q=1')
    expect(details.location).not.toContain('secret')
  })

  it('handles malformed and credential-free URLs without changing them', () => {
    expect(maskUrlCredentials('not a url')).toBe('not a url')
    expect(maskUrlCredentials('https://example.com/a')).toBe('https://example.com/a')
  })

  it('masks credentials even when the URL cannot be parsed', () => {
    const malformed = 'https://user:secret@bad host/path'
    const masked = maskUrlCredentials(malformed)
    expect(masked).not.toContain('user')
    expect(masked).not.toContain('secret')
    expect(masked).toContain('***@bad host/path')
    const details = webLinkDetails(malformed)
    expect(details.title).not.toContain('secret')
    expect(details.location).not.toContain('secret')
  })

  it('reads the final path segment on either separator', () => {
    expect(baseName('docs\\guide.md')).toBe('guide.md')
    expect(baseName('docs/guide.md')).toBe('guide.md')
  })
})
