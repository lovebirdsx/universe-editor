import { describe, expect, it } from 'vitest'
import { URI, type IFileService, type IUriIdentityService } from '@universe-editor/platform'
import {
  describeMarkdownLink,
  resolveMarkdownLink,
  type MarkdownLinkDetailsContext,
} from '../markdownLinkDetails.js'

function fakeFileService(files: ReadonlyMap<string, string>): IFileService {
  return {
    exists: async (uri: URI) => files.has(uri.toString()),
    readFileText: async (uri: URI) => {
      const text = files.get(uri.toString())
      if (text === undefined) throw new Error('missing')
      return text
    },
  } as unknown as IFileService
}

function fakeIdentity(): IUriIdentityService {
  return {
    relativePath: (from: URI, to: URI) => {
      const prefix = `${from.path.replace(/\/$/, '')}/`
      return to.path.startsWith(prefix) ? to.path.slice(prefix.length) : null
    },
    isCaseSensitive: () => true,
  } as unknown as IUriIdentityService
}

function context(
  root: HTMLElement,
  files: ReadonlyMap<string, string> = new Map(),
  overrides: Partial<MarkdownLinkDetailsContext> = {},
): MarkdownLinkDetailsContext {
  return {
    root,
    baseUri: URI.file('X:/workspace/docs'),
    workspaceRoot: URI.file('X:/workspace'),
    fileService: fakeFileService(files),
    uriIdentity: fakeIdentity(),
    home: undefined,
    resolveHome: async () => undefined,
    hasLinkHandler: false,
    docLinks: false,
    streaming: false,
    describeLink: undefined,
    ...overrides,
  }
}

function anchor(html: string): { root: HTMLElement; link: HTMLAnchorElement } {
  document.body.innerHTML = `<div id="reader">${html}</div>`
  return {
    root: document.getElementById('reader')!,
    link: document.querySelector('a') as HTMLAnchorElement,
  }
}

describe('describeMarkdownLink', () => {
  it('describes a web target by host and masks embedded credentials', () => {
    const { root, link } = anchor('<a href="https://user:secret@example.com/docs?q=1">docs</a>')
    const details = describeMarkdownLink(link, context(root))
    expect(details?.kind).toBe('web')
    expect(details?.title).toBe('example.com')
    expect(details?.location).toContain('/docs?q=1')
    expect(details?.location).not.toContain('secret')
  })

  it('resolves an in-document heading and its source line', () => {
    const { root, link } = anchor(
      '<a href="#install">here</a><h2 data-anchor="install" data-line="4">Install</h2>',
    )
    const details = describeMarkdownLink(link, context(root))
    expect(details?.kind).toBe('heading')
    expect(details?.title).toBe('Install')
    expect(details?.location).toContain('5')
    expect(details?.status).toBeUndefined()
  })

  it('warns only when the current document has no such anchor', () => {
    const { root, link } = anchor('<a href="#missing">here</a>')
    const details = describeMarkdownLink(link, context(root))
    expect(details?.status?.severity).toBe('warning')
  })

  it('does not warn about a missing anchor while the document is streaming', () => {
    const { root, link } = anchor('<a href="#later">later</a>')
    const details = describeMarkdownLink(link, context(root, new Map(), { streaming: true }))
    expect(details?.status).toBeUndefined()
  })

  it('shows a file base target with its line before resolution', () => {
    const { root, link } = anchor('<a href="guide.md#L12">guide</a>')
    const details = describeMarkdownLink(link, context(root))
    expect(details?.kind).toBe('file')
    expect(details?.title).toBe('guide.md')
    expect(details?.location).toContain('12')
  })

  it('marks custom-handler doc links as documents instead of files', () => {
    const { root, link } = anchor('<a href="doc:guide">guide</a>')
    const details = describeMarkdownLink(link, context(root, new Map(), { hasLinkHandler: true }))
    expect(details?.kind).toBe('doc')
  })

  it('lets a reading surface describe its own link scheme', () => {
    const { root, link } = anchor('<a href="doc:guide">guide</a>')
    const details = describeMarkdownLink(
      link,
      context(root, new Map(), {
        describeLink: () => ({ kind: 'doc', title: '用户指南', location: '文档中心' }),
      }),
    )
    expect(details?.title).toBe('用户指南')
  })

  it('describes relative doc links without treating them as files', () => {
    const { root, link } = anchor('<a href="./other.md#install">install</a>')
    const details = describeMarkdownLink(link, context(root, new Map(), { docLinks: true }))
    expect(details?.kind).toBe('doc')
    expect(details?.title).toBe('install')
  })

  it('describes a Mermaid symbol anchor from its data attributes', () => {
    const { root, link } = anchor(
      '<a href="#" data-mermaid-link="symbol" data-symbol="EditorService">EditorService</a>',
    )
    const details = describeMarkdownLink(link, context(root))
    expect(details?.kind).toBe('symbol')
    expect(details?.location).toBe('Workspace symbol')
  })

  it('adds an authored link title as description unless it repeats the label', () => {
    const { root, link } = anchor(
      '<a href="https://example.com" data-link-description="Release notes">notes</a>',
    )
    expect(describeMarkdownLink(link, context(root))?.description).toBe('Release notes')

    const repeated = anchor('<a href="https://example.com" data-link-description="notes">notes</a>')
    expect(describeMarkdownLink(repeated.link, context(repeated.root))?.description).toBeUndefined()
  })

  it('describes a commit hash link', () => {
    const { root, link } = anchor('<a data-testid="md-commit" href="f66a21592">f66a21592</a>')
    const details = describeMarkdownLink(link, context(root))
    expect(details).toMatchObject({ kind: 'commit', title: 'f66a21592' })
    expect(details?.location).toBe('Git commit')
  })
})

describe('resolveMarkdownLink', () => {
  it('resolves a workspace-relative file and its heading', async () => {
    const fileUri = URI.joinPath(URI.file('X:/workspace/docs'), 'guide.md')
    const files = new Map([[fileUri.toString(), '# Guide\n\n## Install\n\nInstall it.\n']])
    const { root, link } = anchor('<a href="./guide.md#install">install</a>')
    const details = await resolveMarkdownLink(
      link,
      context(root, files),
      new AbortController().signal,
    )
    expect(details?.title).toBe('Install')
    expect(details?.location).toContain('docs/guide.md')
    expect(details?.location).toContain('3')
  })

  it('returns undefined when no concrete candidate exists', async () => {
    const { root, link } = anchor('<a href="./missing.md">missing</a>')
    const details = await resolveMarkdownLink(link, context(root), new AbortController().signal)
    expect(details).toBeUndefined()
  })

  it('warns when a resolved markdown file definitely lacks the heading', async () => {
    const fileUri = URI.joinPath(URI.file('X:/workspace/docs'), 'guide.md')
    const files = new Map([[fileUri.toString(), '# Guide\n']])
    const { root, link } = anchor('<a href="./guide.md#missing">missing</a>')
    const details = await resolveMarkdownLink(
      link,
      context(root, files),
      new AbortController().signal,
    )
    expect(details?.status?.severity).toBe('warning')
  })

  it('finds an explicit HTML anchor target in a markdown file', async () => {
    const fileUri = URI.joinPath(URI.file('X:/workspace/docs'), 'guide.md')
    const files = new Map([[fileUri.toString(), '# Guide\n\n<a id="custom"></a>\n']])
    const { root, link } = anchor('<a href="./guide.md#custom">custom</a>')
    const details = await resolveMarkdownLink(
      link,
      context(root, files),
      new AbortController().signal,
    )
    expect(details?.title).toBe('custom')
    expect(details?.status).toBeUndefined()
  })

  it('synthesizes a line from a fragment or the link label', async () => {
    const sourceUri = URI.joinPath(URI.file('X:/workspace/docs'), 'a.ts')
    const files = new Map([[sourceUri.toString(), 'const x = 1\n']])
    const fragment = anchor('<a href="./a.ts#L12">a.ts</a>')
    const withFragment = await resolveMarkdownLink(
      fragment.link,
      context(fragment.root, files),
      new AbortController().signal,
    )
    expect(withFragment?.location).toContain('12')

    const labeled = anchor('<a href="./a.ts">a.ts:7</a>')
    const withLabel = await resolveMarkdownLink(
      labeled.link,
      context(labeled.root, files),
      new AbortController().signal,
    )
    expect(withLabel?.location).toContain('7')
  })

  it('does not resolve relative doc links through the filesystem', async () => {
    const { root, link } = anchor('<a href="./other.md">other</a>')
    const details = await resolveMarkdownLink(
      link,
      context(root, new Map(), { docLinks: true }),
      new AbortController().signal,
    )
    expect(details).toBeUndefined()
  })

  it('stops when the card closed before the lookup finished', async () => {
    const fileUri = URI.joinPath(URI.file('X:/workspace/docs'), 'guide.md')
    const files = new Map([[fileUri.toString(), '# Guide\n']])
    const controller = new AbortController()
    controller.abort()
    const { root, link } = anchor('<a href="./guide.md">guide</a>')
    const details = await resolveMarkdownLink(link, context(root, files), controller.signal)
    expect(details).toBeUndefined()
  })

  it('resolves a commit hash into subject, short hash and author', async () => {
    const hash = 'f66a215921234567890abcdef1234567890abcde'
    const { root, link } = anchor('<a data-testid="md-commit" href="f66a21592">f66a21592</a>')
    const details = await resolveMarkdownLink(
      link,
      context(root, new Map(), {
        resolveCommit: async () => ({
          status: 'ok',
          repoRoot: '/repo',
          hash,
          message: 'Fix login',
          author: 'Alice',
          date: 1700000000,
        }),
      }),
      new AbortController().signal,
    )
    expect(details?.kind).toBe('commit')
    expect(details?.title).toBe('Fix login')
    expect(details?.location).toContain('f66a215')
    expect(details?.location).toContain('Alice')
    expect(details?.status).toBeUndefined()
  })

  it('warns for missing, ambiguous and no-repo commit resolutions', async () => {
    for (const status of ['missing', 'ambiguous', 'noRepo'] as const) {
      const { root, link } = anchor('<a data-testid="md-commit" href="f66a21592">f66a21592</a>')
      const details = await resolveMarkdownLink(
        link,
        context(root, new Map(), {
          resolveCommit: async () =>
            status === 'noRepo'
              ? { status: 'noRepo' }
              : status === 'ambiguous'
                ? { status: 'ambiguous' }
                : { status: 'missing' },
        }),
        new AbortController().signal,
      )
      expect(details?.kind).toBe('commit')
      expect(details?.status?.severity).toBe('warning')
    }
  })

  it('skips commit resolution when no resolver is provided or the card closed', async () => {
    const { root, link } = anchor('<a data-testid="md-commit" href="f66a21592">f66a21592</a>')
    expect(
      await resolveMarkdownLink(link, context(root), new AbortController().signal),
    ).toBeUndefined()

    const controller = new AbortController()
    controller.abort()
    const resolveCommit = async () =>
      ({
        status: 'ok',
        repoRoot: '/repo',
        hash: 'a'.repeat(40),
        message: '',
        author: '',
        date: 0,
      }) as const
    expect(
      await resolveMarkdownLink(
        link,
        context(root, new Map(), { resolveCommit }),
        controller.signal,
      ),
    ).toBeUndefined()
  })
})
