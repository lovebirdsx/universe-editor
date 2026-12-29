/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for MarkdownView — the shared markdown → React renderer used by both
 *  the ACP chat and the markdown preview editor.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import {
  ColorScheme,
  Emitter,
  IConfigurationService,
  IEditorGroupsService,
  IEditorService,
  IEditorResolverService,
  IFileService,
  IThemeService,
  IWindowsService,
  InstantiationService,
  ServiceCollection,
  URI,
  type EditorInput,
} from '@universe-editor/platform'
import type {
  IConfigurationService as IConfigurationServiceType,
  IEditorGroup,
  IEditorGroupsService as IEditorGroupsServiceType,
  IEditorService as IEditorServiceType,
  IEditorResolverService as IEditorResolverServiceType,
  IFileService as IFileServiceType,
  IThemeService as IThemeServiceType,
  IWindowsService as IWindowsServiceType,
} from '@universe-editor/platform'
import { MarkdownView, DocLinkContext } from '../MarkdownView.js'
import type { OpenTarget } from '../../../services/editor/openTarget.js'
import { ServicesContext } from '../../useService.js'
import { MarkdownPreviewInput } from '../../../services/editor/MarkdownPreviewInput.js'
import { MermaidRenderCache } from '../mermaidRenderCache.js'
import {
  MarkdownPreviewRegistry,
  type IMarkdownPreviewController,
} from '../../../services/editor/MarkdownPreviewRegistry.js'
import { MarkdownPreviewViewStateCache } from '../../../services/editor/MarkdownPreviewViewStateCache.js'
import { FileEditorRegistry } from '../../../services/editor/FileEditorRegistry.js'

// Monaco won't load under happy-dom; stub so CodeBlock falls back to plain text.
vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    ensureInitialized: () => new Promise(() => {}),
  },
}))

// mermaid can't render real SVG under happy-dom; drive the two branches via a mock.
const { renderMock } = vi.hoisted(() => ({ renderMock: vi.fn() }))
vi.mock('@universe-editor/mermaid-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@universe-editor/mermaid-runtime')>()
  return {
    ...actual,
    MermaidLoader: {
      ensureInitialized: () => Promise.resolve({}),
      render: renderMock,
    },
  }
})

afterEach(() => {
  cleanup()
  MarkdownPreviewRegistry._resetForTests()
  MarkdownPreviewViewStateCache._resetForTests()
  FileEditorRegistry._resetForTests()
  MermaidRenderCache.clear()
  vi.restoreAllMocks()
  renderMock.mockReset()
  delete (window as { ipc?: unknown }).ipc
})

function makeResolver(
  openEditor: (uri: URI, options?: unknown) => Promise<void> = vi.fn().mockResolvedValue(undefined),
): IEditorResolverServiceType {
  return {
    _serviceBrand: undefined,
    registerEditor: () => ({ dispose: () => {} }),
    resolveEditors: () => [],
    openEditor,
  } as unknown as IEditorResolverServiceType
}

function makeConfig(): IConfigurationServiceType {
  return {
    _serviceBrand: undefined,
    get: () => 'dark',
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  } as unknown as IConfigurationServiceType
}

function makeThemeService(): IThemeServiceType {
  return {
    _serviceBrand: undefined,
    getColorTheme: () => ({ type: ColorScheme.DARK }),
    onDidColorThemeChange: () => ({ dispose: () => {} }),
  } as unknown as IThemeServiceType
}

function makeFileService(
  exists: (resource: URI) => boolean | Promise<boolean>,
  statIsDirectory = false,
): IFileServiceType {
  return {
    _serviceBrand: undefined,
    async readFile() {
      return new Uint8Array()
    },
    async readFileHead() {
      return new Uint8Array()
    },
    async readFileText() {
      return ''
    },
    async writeFile() {},
    async exists(resource: URI) {
      return exists(resource)
    },
    async stat(resource: URI) {
      return { resource, isFile: !statIsDirectory, isDirectory: statIsDirectory, size: 0, mtime: 0 }
    },
    async list() {
      return []
    },
    async createDirectory() {},
    async delete() {},
    async rename() {},
    async copy() {},
    async listRecursive() {
      return []
    },
  }
}

function makeWindowsService(openWindow = vi.fn().mockResolvedValue(undefined)) {
  return {
    _serviceBrand: undefined,
    openWindow,
  } as unknown as IWindowsServiceType
}

function makeEditorService(openEditor = vi.fn()): IEditorServiceType {
  return {
    _serviceBrand: undefined,
    openEditor,
  } as unknown as IEditorServiceType
}

function makeGroupsService(opened: { editor: EditorInput; options: unknown }[]) {
  let activeEditor: EditorInput | undefined
  const group = {
    get activeEditor() {
      return activeEditor
    },
    get editors() {
      return activeEditor ? [activeEditor] : []
    },
    openEditor(editor: EditorInput, options?: unknown) {
      opened.push({ editor, options })
      activeEditor = editor
    },
    closeEditor: () => true,
    indexOf: () => -1,
    findEditor: (editor: EditorInput) =>
      activeEditor?.matches(editor) === true ? activeEditor : undefined,
    setActive: (editor: EditorInput) => {
      activeEditor = editor
    },
  } as unknown as IEditorGroup
  return {
    _serviceBrand: undefined,
    get activeGroup() {
      return group
    },
    get openTargetGroup() {
      return group
    },
    get groups() {
      return [group]
    },
    getGroups: () => [group],
    activateGroup: (g: unknown) => g,
  } as unknown as IEditorGroupsServiceType
}

function makePreviewController(
  overrides: Partial<IMarkdownPreviewController> = {},
): IMarkdownPreviewController {
  const onDidScroll = new Emitter<void>()
  return {
    scrollToLine: () => {},
    scrollToAnchor: () => {},
    getTopVisibleLine: () => 1,
    isScrolledToBottom: () => false,
    focus: () => {},
    onDidScroll: onDidScroll.event,
    openFind: () => {},
    closeFind: () => {},
    findNext: () => {},
    findPrev: () => {},
    showLinkHints: () => {},
    hideLinkHints: () => {},
    toggleHelp: () => {},
    ...overrides,
  }
}

function renderMarkdown(text: string, testId?: string) {
  const services = new ServiceCollection()
  services.set(IEditorResolverService, makeResolver())
  services.set(IConfigurationService, makeConfig())
  services.set(IThemeService, makeThemeService())
  const inst = new InstantiationService(services)
  return render(
    <ServicesContext.Provider value={inst}>
      <MarkdownView text={text} {...(testId !== undefined ? { testId } : {})} />
    </ServicesContext.Provider>,
  )
}

function renderFileLink(text: string, files: readonly string[], previewLinks = false) {
  const setSelection = vi.fn()
  const revealRange = vi.fn()
  const focus = vi.fn()
  const openFile = vi.fn((input: EditorInput) => {
    FileEditorRegistry.register(input, {
      setSelection,
      revealRangeInCenterIfOutsideViewport: revealRange,
      focus,
    } as never)
    return input
  })
  const resolverOpen = vi.fn().mockResolvedValue(undefined)
  const services = new ServiceCollection()
  services.set(IEditorResolverService, makeResolver(resolverOpen))
  services.set(IConfigurationService, makeConfig())
  services.set(IThemeService, makeThemeService())
  services.set(
    IFileService,
    makeFileService((resource) => files.includes(resource.path)),
  )
  services.set(IEditorService, makeEditorService(openFile))
  services.set(IEditorGroupsService, makeGroupsService([]))
  const inst = new InstantiationService(services)
  render(
    <ServicesContext.Provider value={inst}>
      <MarkdownView
        text={text}
        baseUri={URI.file('/repo/docs')}
        {...(previewLinks ? { previewLinks: true } : {})}
      />
    </ServicesContext.Provider>,
  )
  return { setSelection, resolverOpen, openFile }
}

describe('MarkdownView', () => {
  it('renders headings, bold, and italic', () => {
    renderMarkdown('# Title\n\nsome **bold** and *em*')
    expect(screen.getByText('Title').tagName).toBe('H1')
    expect(screen.getByText('bold').tagName).toBe('STRONG')
    expect(screen.getByText('em').tagName).toBe('EM')
  })

  it('renders a bare file path with a line range as one link', () => {
    renderMarkdown('apps/editor/e2e/playwright.config.ts:9-17')
    const link = screen.getByTestId('md-filepath')
    expect(link.textContent).toBe('apps/editor/e2e/playwright.config.ts:9-17')
    expect(link.getAttribute('href')).toBe('apps/editor/e2e/playwright.config.ts:9-17')
  })

  it('renders ordered and unordered lists', () => {
    const { container } = renderMarkdown('1. a\n\n2. b\n\n3. c\n\n- x\n- y')
    expect(container.querySelector('ol')).toBeTruthy()
    expect(container.querySelector('ul')).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
  })

  it('renders ordered list continuation lines inside one list', () => {
    const { container } = renderMarkdown('1. 子项1\n啊哈哈\n\n2. 子项2\n啊哈哈')
    expect(container.querySelectorAll('ol')).toHaveLength(1)
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText(/子项2/).closest('ol')).toBe(container.querySelector('ol'))
  })

  it('preserves the start number of a list separated by paragraphs', () => {
    const { container } = renderMarkdown('1. title1\n\nContent1\n\n2. title2\n\nContent2')
    const ols = container.querySelectorAll('ol')
    expect(ols).toHaveLength(2)
    expect(ols[0]!.hasAttribute('start')).toBe(false)
    expect(ols[1]!.getAttribute('start')).toBe('2')
  })

  it('renders an indented sublist nested inside its parent list item', () => {
    const { container } = renderMarkdown('1. 子项1\n   - a\n   - b\n\n2. 子项2')
    // Exactly one top-level ordered list with two items; no stray sibling lists.
    expect(container.querySelectorAll('ol')).toHaveLength(1)
    const topItems = container.querySelectorAll('ol > li')
    expect(topItems).toHaveLength(2)
    // The sublist lives inside the first <li>, not as a sibling of the <ol>.
    const sublist = topItems[0]!.querySelector('ul')
    expect(sublist).toBeTruthy()
    expect(sublist!.querySelectorAll('li')).toHaveLength(2)
  })

  it('renders a code fence with a language attribute', () => {
    const { container } = renderMarkdown('```ts\nconst x = 1\n```')
    const pre = container.querySelector('pre[data-lang="ts"]')
    expect(pre?.textContent).toContain('const x = 1')
  })

  it('linkifies a bare file path inside a fenced code block and opens it on click', async () => {
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.path === '/repo/Content/Config/whiteList.txt')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text={'```\nContent/Config/whiteList.txt\n```'} baseUri={URI.file('/repo')} />
      </ServicesContext.Provider>,
    )

    const link = screen.getByTestId('md-codeblock-filepath')
    expect(link.textContent).toBe('Content/Config/whiteList.txt')
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/Content/Config/whiteList.txt')
  })

  it('demotes a file-path label inside a link to plain text (no nested <a>)', () => {
    const { container } = renderMarkdown(
      '[packages/workbench-ui/package.json:18](D:/workspace/repo/packages/workbench-ui/package.json:18)',
    )
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.querySelector('a')).toBeNull()
    expect(links[0]?.textContent).toBe('packages/workbench-ui/package.json:18')
  })

  it('keeps inline-code file paths as plain code inside a link', () => {
    const { container } = renderMarkdown(
      '[`packages/workbench-ui/package.json`](https://example.com)',
    )
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.querySelector('code')?.textContent).toBe('packages/workbench-ui/package.json')
  })

  it('renders GFM tables', () => {
    const { container } = renderMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |')
    expect(container.querySelector('table')).toBeTruthy()
    expect(container.querySelectorAll('th')).toHaveLength(2)
  })

  it('applies the optional testId to the root', () => {
    renderMarkdown('hello', 'preview-md')
    expect(screen.getByTestId('preview-md')).toBeTruthy()
  })

  it('drops links with unsafe schemes', () => {
    renderMarkdown('[evil](javascript:alert(1))')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('keeps inline-code markdown links as code outside preview mode', () => {
    const { container } = renderMarkdown('`[春晓](./test2.md#春晓)`')
    expect(screen.queryByRole('link')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe('[春晓](./test2.md#春晓)')
  })

  it('renders double-backtick code spans containing single backticks as one code element', () => {
    const { container } = renderMarkdown('`` `true` ``')
    const codes = container.querySelectorAll('code')
    expect(codes).toHaveLength(1)
    expect(codes[0]?.textContent).toBe('`true`')
  })

  it('renders an angle-bracketed Windows file path with spaces as one full-path link', () => {
    const winPath = String.raw`C:\Users\testuser\AppData\Local\Programs\Universe Editor\resources\docs\user\zh-CN\reference\keyboard-shortcuts.md`
    renderMarkdown(`see <${winPath}>`)

    const link = screen.getByRole('link', { name: winPath })
    expect(link.getAttribute('href')).toBe(winPath)
  })

  it('renders a backticked path with spaces as one clickable file link', async () => {
    const { resolverOpen } = renderFileLink('运行 `./my file.md`', ['/repo/docs/my file.md'])

    const link = screen.getByTestId('md-filepath')
    expect(link.textContent).toBe('./my file.md')
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/docs/my file.md')
  })

  it('renders a whole-span bare filename in backticks as a clickable file link', async () => {
    const { resolverOpen } = renderFileLink('打开 `package.json`', ['/repo/docs/package.json'])

    const link = screen.getByTestId('md-filepath')
    expect(link.textContent).toBe('package.json')
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/docs/package.json')
  })

  it('opens the inner path of an angle-wrapped backticked Windows path', async () => {
    const winPath = String.raw`C:\Program Files\a.md`
    const { resolverOpen } = renderFileLink(`\`<${winPath}>\``, ['/C:/Program Files/a.md'])

    const link = screen.getByTestId('md-filepath')
    expect(link.textContent).toBe(`<${winPath}>`)
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe('C:/Program Files/a.md')
  })

  it('renders an angle-destination markdown link and opens the spaced path', async () => {
    const { resolverOpen } = renderFileLink('[文档](<./my file.md>)', ['/repo/docs/my file.md'])

    const link = screen.getByRole('link', { name: '文档' })
    expect(link.getAttribute('href')).toBe('./my file.md')
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/docs/my file.md')
  })

  it('strips angle brackets from an image destination before rendering', () => {
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="![a](<assets/my pic.png>)"
          baseUri={URI.file('/repo/docs')}
          renderImage={(src, alt) => (
            <span data-testid="custom-img" data-src={src} data-alt={alt} />
          )}
        />
      </ServicesContext.Provider>,
    )
    const el = screen.getByTestId('custom-img')
    expect(el.getAttribute('data-src')).toBe(
      'universe-app://root/_resource_/repo/docs/assets/my%20pic.png',
    )
    expect(el.getAttribute('data-alt')).toBe('a')
  })

  it('linkifies a spaced Windows path inside a fenced code block', async () => {
    const winPath = String.raw`C:\Program Files\a.md`
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.fsPath === 'C:/Program Files/a.md')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text={`\`\`\`\n${winPath}\n\`\`\``} />
      </ServicesContext.Provider>,
    )

    const link = screen.getByTestId('md-codeblock-filepath')
    expect(link.textContent).toBe(winPath)
    link.click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe('C:/Program Files/a.md')
  })

  it('renders a data:image embed as a plain <img> by default', () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    const { container } = renderMarkdown(`![shot](${dataUrl})`)
    const img = container.querySelector('img')
    expect(img?.getAttribute('src')).toBe(dataUrl)
    expect(img?.getAttribute('alt')).toBe('shot')
  })

  it('delegates image rendering to the renderImage prop when provided', () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text={`[@image](${dataUrl})`}
          renderImage={(src, alt) => (
            <span data-testid="custom-img" data-src={src} data-alt={alt} />
          )}
        />
      </ServicesContext.Provider>,
    )
    const el = screen.getByTestId('custom-img')
    expect(el.getAttribute('data-src')).toBe(dataUrl)
    expect(el.getAttribute('data-alt')).toBe('@image')
  })

  it('gives headings a slug anchor id (CJK kept)', () => {
    const { container } = renderMarkdown('## 子结构：ITalkItem\n\nbody')
    expect(container.querySelector('[data-anchor="子结构italkitem"]')?.tagName).toBe('H2')
  })

  it('renders a same-document #anchor link and scrolls to its heading on click', () => {
    const scrollSpy = vi.fn()
    // happy-dom doesn't implement scrollIntoView — stub it on the prototype.
    const proto = globalThis.HTMLElement.prototype as { scrollIntoView?: unknown }
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy
    try {
      renderMarkdown('## 子结构：ITalkItem\n\n见下方[子结构](#子结构italkitem)。')
      const link = screen.getByRole('link', { name: '子结构' })
      expect(link.getAttribute('href')).toBe('#子结构italkitem')
      link.click()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (original === undefined) delete proto.scrollIntoView
      else proto.scrollIntoView = original
    }
  })

  it('opens cross-file markdown fragment links as previews and queues anchor reveal', async () => {
    const opened: { editor: EditorInput; options: unknown }[] = []
    const openExternal = vi.spyOn(window, 'open').mockImplementation(() => null)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    services.set(
      IFileService,
      makeFileService((resource) => resource.path === '/repo/docs/foo.md'),
    )
    services.set(IEditorService, makeEditorService())
    services.set(IEditorGroupsService, makeGroupsService(opened))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="* [foo](./foo.md#hello)"
          baseUri={URI.file('/repo/docs')}
          previewLinks
        />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'foo' }).click()
    await waitFor(() => expect(opened).toHaveLength(1))
    expect(openExternal).not.toHaveBeenCalled()
    const preview = opened[0]!.editor
    expect(preview).toBeInstanceOf(MarkdownPreviewInput)
    expect((preview as MarkdownPreviewInput).sourceUri.path).toBe('/repo/docs/foo.md')

    // The preview isn't mounted yet, so the fragment is stashed as a one-shot
    // for its mount-time scroll restore (which applies it over any saved scroll).
    const sourceUri = (preview as MarkdownPreviewInput).sourceUri
    expect(MarkdownPreviewViewStateCache.peekRevealAnchor(sourceUri.toString())).toBe('hello')

    // A live (already mounted) preview scrolls synchronously instead.
    const scrollToAnchor = vi.fn()
    MarkdownPreviewRegistry.register(sourceUri, makePreviewController({ scrollToAnchor }))
    screen.getByRole('link', { name: 'foo' }).click()
    await waitFor(() => expect(scrollToAnchor).toHaveBeenCalledWith('hello'))
  })

  it('renders inline-code markdown links as clickable preview links in preview mode', async () => {
    const opened: { editor: EditorInput; options: unknown }[] = []
    const openExternal = vi.spyOn(window, 'open').mockImplementation(() => null)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    services.set(
      IFileService,
      makeFileService((resource) => resource.path === '/repo/docs/test2.md'),
    )
    services.set(IEditorService, makeEditorService())
    services.set(IEditorGroupsService, makeGroupsService(opened))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="* `[春晓](./test2.md#春晓)`"
          baseUri={URI.file('/repo/docs')}
          previewLinks
        />
      </ServicesContext.Provider>,
    )

    const link = screen.getByRole('link', { name: '春晓' })
    expect(link.getAttribute('href')).toBe('./test2.md#春晓')
    expect(link.closest('code')).toBeNull()
    link.click()

    await waitFor(() => expect(opened).toHaveLength(1))
    expect(openExternal).not.toHaveBeenCalled()
    const preview = opened[0]!.editor
    expect(preview).toBeInstanceOf(MarkdownPreviewInput)
    expect((preview as MarkdownPreviewInput).sourceUri.path).toBe('/repo/docs/test2.md')

    const key = (preview as MarkdownPreviewInput).sourceUri.toString()
    expect(MarkdownPreviewViewStateCache.peekRevealAnchor(key)).toBe('春晓')
  })

  it('renders an empty <a id> as a zero-footprint anchor span without disturbing the layout', () => {
    const { container } = renderMarkdown(
      '**CookSystem** fields <a id="tbl-cook"></a>\n\n| a | b |\n| --- | --- |\n| 1 | 2 |',
    )
    const anchor = container.querySelector('[data-anchor="tbl-cook"]')
    expect(anchor?.tagName).toBe('SPAN')
    expect(anchor?.textContent).toBe('')
    // The paragraph's visible text is unchanged and the table renders normally.
    expect(anchor?.closest('p')?.textContent).toBe('CookSystem fields ')
    expect(container.querySelector('table')).not.toBeNull()
  })

  it('clicking #xxx scrolls to the html anchor', () => {
    const scrollSpy = vi.fn()
    const proto = globalThis.HTMLElement.prototype as { scrollIntoView?: unknown }
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy
    try {
      renderMarkdown('target <a id="tbl-cook"></a>\n\n见[CookSystem表](#tbl-cook)。')
      screen.getByRole('link', { name: 'CookSystem表' }).click()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (original === undefined) delete proto.scrollIntoView
      else proto.scrollIntoView = original
    }
  })

  it('prefers an exact id match over slug normalization', () => {
    const scrollSpy = vi.fn()
    const proto = globalThis.HTMLElement.prototype as { scrollIntoView?: unknown }
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy
    try {
      // `tbl-Foo_Bar` would be destroyed by slugifyHeading (→ `tbl-foobar`);
      // the exact id must still resolve.
      renderMarkdown('target <a id="tbl-Foo_Bar"></a>\n\n[go](#tbl-Foo_Bar)')
      screen.getByRole('link', { name: 'go' }).click()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (original === undefined) delete proto.scrollIntoView
      else proto.scrollIntoView = original
    }
  })

  it('resolves <a name> anchors too', () => {
    const scrollSpy = vi.fn()
    const proto = globalThis.HTMLElement.prototype as { scrollIntoView?: unknown }
    const original = proto.scrollIntoView
    proto.scrollIntoView = scrollSpy
    try {
      renderMarkdown('target <a name="legacy-x"></a>\n\n[go](#legacy-x)')
      screen.getByRole('link', { name: 'go' }).click()
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (original === undefined) delete proto.scrollIntoView
      else proto.scrollIntoView = original
    }
  })

  it('passes cross-file fragments through verbatim (no slugify)', async () => {
    const opened: { editor: EditorInput; options: unknown }[] = []
    vi.spyOn(window, 'open').mockImplementation(() => null)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    services.set(
      IFileService,
      makeFileService((resource) => resource.path === '/repo/docs/foo.md'),
    )
    services.set(IEditorService, makeEditorService())
    services.set(IEditorGroupsService, makeGroupsService(opened))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="* [foo](./foo.md#tbl-Abc_1)"
          baseUri={URI.file('/repo/docs')}
          previewLinks
        />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'foo' }).click()
    await waitFor(() => expect(opened).toHaveLength(1))
    const preview = opened[0]!.editor as MarkdownPreviewInput

    expect(MarkdownPreviewViewStateCache.peekRevealAnchor(preview.sourceUri.toString())).toBe(
      'tbl-Abc_1',
    )
  })

  it('strips @ from explicit file links before resolving them', async () => {
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.path === '/repo/docs/path/to/file')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text="[file](@path/to/file)" baseUri={URI.file('/repo/docs')} />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'file' }).click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(exists).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/repo/docs/path/to/file' }),
    )
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/docs/path/to/file')
  })

  it('opens a clicked image link through the editor resolver (image preview, not garbled text)', async () => {
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const openEditor = vi.fn()
    const exists = vi.fn((resource: URI) => resource.path === '/repo/docs/pic.png')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService(openEditor))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text="[shot](/repo/docs/pic.png)" baseUri={URI.file('/repo/docs')} />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'shot' }).click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    // Routed via the resolver so image extensions map to the image preview.
    expect(resolverOpen.mock.calls[0]?.[0]?.path).toBe('/repo/docs/pic.png')
    // Must NOT bypass the resolver by opening a bare FileEditorInput directly.
    expect(openEditor).not.toHaveBeenCalled()
  })

  it('decodes percent-encoded Windows absolute file links before opening', async () => {
    const encoded =
      'C:/Users/testuser/AppData/Local/Programs/Universe%20Editor/resources/docs/user/zh-CN/customization/ai-providers.md'
    const decoded =
      'C:/Users/testuser/AppData/Local/Programs/Universe Editor/resources/docs/user/zh-CN/customization/ai-providers.md'
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.fsPath === decoded)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text={`- [AI 供应商配置](${encoded})`} />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'AI 供应商配置' }).click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(exists.mock.calls.some(([resource]) => resource.fsPath === decoded)).toBe(true)
    expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe(decoded)
  })

  it('expands a leading ~ in a file link to the home directory', async () => {
    ;(window as { ipc?: unknown }).ipc = { home: 'C:/Users/test', platform: 'win32' }
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.fsPath === 'C:/Users/test/.claude/plans/x.md')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text="[plan](~/.claude/plans/x.md)" />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'plan' }).click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe('C:/Users/test/.claude/plans/x.md')
  })

  it('opens a file:// directory link as a folder in a new window', async () => {
    const openWindow = vi.fn().mockResolvedValue(undefined)
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.fsPath === 'D:/workspace/vscode')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists, true))
    services.set(IEditorService, makeEditorService())
    services.set(IWindowsService, makeWindowsService(openWindow))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="[@vscode](file:///D:/workspace/vscode)"
          baseUri={URI.file('/repo/docs')}
        />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: '@vscode' }).click()
    await waitFor(() => expect(openWindow).toHaveBeenCalledTimes(1))
    expect(openWindow.mock.calls[0]?.[0]?.fsPath).toBe('D:/workspace/vscode')
    // A directory target never reaches the editor resolver.
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('routes a file:// file link through the editor resolver', async () => {
    const openWindow = vi.fn().mockResolvedValue(undefined)
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const exists = vi.fn((resource: URI) => resource.fsPath === 'D:/workspace/repo/docs/a.md')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    services.set(IWindowsService, makeWindowsService(openWindow))
    const inst = new InstantiationService(services)

    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView
          text="[doc](file:///D:/workspace/repo/docs/a.md)"
          baseUri={URI.file('/repo/docs')}
        />
      </ServicesContext.Provider>,
    )

    screen.getByRole('link', { name: 'doc' }).click()
    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe('D:/workspace/repo/docs/a.md')
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('routes a bare file:// URI through the editor resolver, not window.open', async () => {
    const openWindow = vi.fn().mockResolvedValue(undefined)
    const resolverOpen = vi.fn().mockResolvedValue(undefined)
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const exists = vi.fn((resource: URI) => resource.fsPath === 'D:/workspace/repo/docs/a.md')
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver(resolverOpen))
    services.set(IConfigurationService, makeConfig())
    services.set(IFileService, makeFileService(exists))
    services.set(IEditorService, makeEditorService())
    services.set(IWindowsService, makeWindowsService(openWindow))
    const inst = new InstantiationService(services)

    try {
      render(
        <ServicesContext.Provider value={inst}>
          <MarkdownView
            text="见 file:///D:/workspace/repo/docs/a.md 结束"
            baseUri={URI.file('/repo/docs')}
          />
        </ServicesContext.Provider>,
      )

      screen.getByRole('link', { name: 'file:///D:/workspace/repo/docs/a.md' }).click()
      await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
      expect(resolverOpen.mock.calls[0]?.[0]?.fsPath).toBe('D:/workspace/repo/docs/a.md')
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  it('routes a mermaid fence to MermaidBlock and injects the rendered svg', async () => {
    renderMock.mockResolvedValue('<svg id="rendered"><g /></svg>')
    renderMarkdown('```mermaid\ngraph TD; A-->B\n```')
    const diagram = await screen.findByTestId('mermaid-diagram')
    expect(diagram.querySelector('svg')).toBeTruthy()
    expect(renderMock).toHaveBeenCalledWith('graph TD; A-->B', 'dark')
  })

  it('falls back to a code block when mermaid rendering fails', async () => {
    renderMock.mockRejectedValue(new Error('syntax error'))
    const { container } = renderMarkdown('```mermaid\nnot a diagram\n```')
    await waitFor(() => expect(renderMock).toHaveBeenCalled())
    expect(screen.queryByTestId('mermaid-diagram')).toBeNull()
    const pre = container.querySelector('pre[data-lang="mermaid"]')
    expect(pre?.textContent).toContain('not a diagram')
  })

  it('streaming mode produces the same DOM as a one-shot render', () => {
    const full = '# Title\n\nfirst **para**\n\n- a\n- b\n\n```ts\nconst x = 1\n```\n\ntail text'
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    const { rerender } = render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text={full.slice(0, 1)} streaming testId="stream-md" />
      </ServicesContext.Provider>,
    )
    // Grow the text chunk by chunk through the incremental path.
    for (let i = 2; i <= full.length; i++) {
      rerender(
        <ServicesContext.Provider value={inst}>
          <MarkdownView text={full.slice(0, i)} streaming testId="stream-md" />
        </ServicesContext.Provider>,
      )
    }
    const streamedHtml = screen.getByTestId('stream-md').innerHTML
    cleanup()
    renderMarkdown(full, 'stream-md')
    expect(streamedHtml).toBe(screen.getByTestId('stream-md').innerHTML)
  })
})

describe('DocLinkContext', () => {
  it('routes a relative .md link to the doc-link handler instead of window.open', () => {
    const openDocLink = vi.fn()
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    render(
      <ServicesContext.Provider value={inst}>
        <DocLinkContext.Provider value={openDocLink}>
          <MarkdownView text="[提交改动](../git/commit.md)" />
        </DocLinkContext.Provider>
      </ServicesContext.Provider>,
    )
    const link = screen.getByRole('link', { name: '提交改动' })
    expect(link.getAttribute('target')).toBeNull()
    link.click()
    expect(openDocLink).toHaveBeenCalledWith('../git/commit.md', { target: 'default' })
    expect(windowOpen).not.toHaveBeenCalled()
    windowOpen.mockRestore()
  })

  it('routes a relative .md#anchor link to the doc-link handler', () => {
    const openDocLink = vi.fn()
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    render(
      <ServicesContext.Provider value={inst}>
        <DocLinkContext.Provider value={openDocLink}>
          <MarkdownView text="[查看 amend](../git/commit.md#amend-section)" />
        </DocLinkContext.Provider>
      </ServicesContext.Provider>,
    )
    screen.getByRole('link', { name: '查看 amend' }).click()
    expect(openDocLink).toHaveBeenCalledWith('../git/commit.md#amend-section', {
      target: 'default',
    })
  })

  it('falls through to window.open when DocLinkContext is absent', () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text="[外部链接](https://example.com)" />
      </ServicesContext.Provider>,
    )
    screen.getByRole('link', { name: '外部链接' }).click()
    expect(windowOpen).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    windowOpen.mockRestore()
  })
})

describe('linkHandler + extraHrefSchemes', () => {
  const SCHEMES = ['doc', 'command']

  function renderWithHandler(
    text: string,
    linkHandler: (href: string, opts: { target: OpenTarget }) => boolean,
  ) {
    const services = new ServiceCollection()
    services.set(IEditorResolverService, makeResolver())
    services.set(IConfigurationService, makeConfig())
    const inst = new InstantiationService(services)
    return render(
      <ServicesContext.Provider value={inst}>
        <MarkdownView text={text} extraHrefSchemes={SCHEMES} linkHandler={linkHandler} />
      </ServicesContext.Provider>,
    )
  }

  it('keeps a controlled scheme as literal text without a handler', () => {
    renderMarkdown('[设置](command:workbench.action.openSettings)')
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('[设置](command:workbench.action.openSettings)')).toBeTruthy()
  })

  it('links an opted-in scheme and hands the click to the handler', () => {
    const handler = vi.fn(() => true)
    renderWithHandler('[设置](command:workbench.action.openSettings)', handler)
    const link = screen.getByRole('link', { name: '设置' })
    expect(link.getAttribute('target')).toBeNull()
    link.click()
    expect(handler).toHaveBeenCalledWith('command:workbench.action.openSettings', {
      target: 'default',
    })
  })

  it('passes the side target for ctrl/cmd clicks', () => {
    const handler = vi.fn(() => true)
    renderWithHandler('[文档](doc:getting-started/x)', handler)
    screen
      .getByRole('link', { name: '文档' })
      .dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
    expect(handler).toHaveBeenCalledWith('doc:getting-started/x', { target: 'side' })
  })

  it('passes the new-window target for alt clicks, even with ctrl held', () => {
    const handler = vi.fn(() => true)
    renderWithHandler('[文档](doc:getting-started/x)', handler)
    screen
      .getByRole('link', { name: '文档' })
      .dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }))
    expect(handler).toHaveBeenLastCalledWith('doc:getting-started/x', { target: 'newWindow' })

    screen
      .getByRole('link', { name: '文档' })
      .dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, altKey: true }))
    expect(handler).toHaveBeenLastCalledWith('doc:getting-started/x', { target: 'newWindow' })
  })

  it('never falls back to window.open when the handler declines', () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const handler = vi.fn(() => false)
    renderWithHandler('[设置](command:workbench.action.openSettings)', handler)
    screen.getByRole('link', { name: '设置' }).click()
    expect(handler).toHaveBeenCalled()
    expect(windowOpen).not.toHaveBeenCalled()
    windowOpen.mockRestore()
  })

  it('still lets http(s) use the default handling when the handler declines', () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const handler = vi.fn(() => false)
    renderWithHandler('[外部](https://example.com)', handler)
    const link = screen.getByRole('link', { name: '外部' })
    expect(link.getAttribute('target')).toBe('_blank')
    link.click()
    expect(handler).toHaveBeenCalledWith('https://example.com', { target: 'default' })
    expect(windowOpen).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    windowOpen.mockRestore()
  })

  it('does not intercept in-page anchors', () => {
    const handler = vi.fn(() => true)
    renderWithHandler('<a id="x"></a>\n\n[跳到 x](#x)', handler)
    screen.getByRole('link', { name: '跳到 x' }).click()
    expect(handler).not.toHaveBeenCalled()
  })

  it('does not autolink bare controlled-scheme text', () => {
    const handler = vi.fn(() => true)
    renderWithHandler('doc:getting-started/x and command:workbench.action.openSettings', handler)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders bare paths as plain text while the host owns link resolution', () => {
    // Without a handler these become md-filepath links (covered above); with one, the
    // host decides every clickable target, so the renderer must not invent file links.
    const handler = vi.fn(() => true)
    renderWithHandler(
      '改 apps/editor/src/main.ts 里的解析，见 StructCodec.ts:166-186、@Foo.ts:12 和 `package.json`',
      handler,
    )
    expect(screen.queryByTestId('md-filepath')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText(/apps\/editor\/src\/main\.ts/)).toBeTruthy()
    expect(screen.getByText(/StructCodec\.ts:166-186/)).toBeTruthy()
    expect(screen.getByText(/@Foo\.ts:12/)).toBeTruthy()
    expect(screen.getByText(/package\.json/)).toBeTruthy()
  })

  it('renders inline-code and fenced paths as plain text while the host owns links', () => {
    const handler = vi.fn(() => true)
    const { container } = renderWithHandler(
      '看 `apps/editor/src/main.ts`\n\n```ts\nsrc/renderer/main.tsx\n```\n',
      handler,
    )
    expect(screen.queryByTestId('md-filepath')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(container.querySelector('code')?.textContent).toBe('apps/editor/src/main.ts')
  })
})

describe('MarkdownView file link locations', () => {
  it('jumps to a #L fragment on a non-markdown target', async () => {
    const { setSelection, resolverOpen } = renderFileLink('[x](./a.ts#L196)', ['/repo/docs/a.ts'])

    screen.getByRole('link', { name: 'x' }).click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection).toHaveBeenCalledWith({
      startLineNumber: 196,
      startColumn: 1,
      endLineNumber: 196,
      endColumn: 1,
    })
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('honours the line in the link label when the href has none', async () => {
    const { setSelection } = renderFileLink('[`LiveSystem.ts:196`](./LiveSystem.ts)', [
      '/repo/docs/LiveSystem.ts',
    ])

    screen.getByRole('link', { name: 'LiveSystem.ts:196' }).click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 196 })
  })

  it('accepts a bare file name plus :line as an explicit link target', async () => {
    const { setSelection, resolverOpen } = renderFileLink('[x](a.ts:196)', ['/repo/docs/a.ts'])

    screen.getByRole('link', { name: 'x' }).click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 196 })
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('reveals a bare filename line range in prose', async () => {
    const { setSelection, resolverOpen } = renderFileLink('see StructCodec.ts:166-186', [
      '/repo/docs/StructCodec.ts',
    ])

    screen.getByTestId('md-filepath').click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({
      startLineNumber: 166,
      endLineNumber: 186,
    })
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('reveals a line for a whole-span bare filename in backticks', async () => {
    const { setSelection } = renderFileLink('see `a.ts:196`', ['/repo/docs/a.ts'])

    screen.getByTestId('md-filepath').click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 196 })
  })

  it('opens the first line of a slash-separated line list', async () => {
    const { setSelection, resolverOpen } = renderFileLink(
      'see `FragmentPlaceholderPanel.tsx:389/392`',
      ['/repo/docs/FragmentPlaceholderPanel.tsx'],
    )

    screen.getByTestId('md-filepath').click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 389 })
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('opens an @ref path at its location and ignores the version tag', async () => {
    const { setSelection, resolverOpen } = renderFileLink(
      'see `Common/Misc/EngineCapabilityClient.ts:212@base`',
      ['/repo/docs/Common/Misc/EngineCapabilityClient.ts'],
    )

    screen.getByTestId('md-filepath').click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 212 })
    expect(resolverOpen).not.toHaveBeenCalled()
  })

  it('opens the first line of a comma-separated line list', async () => {
    const { setSelection } = renderFileLink('see P4ClientDataManager.ts:841,843,899', [
      '/repo/docs/P4ClientDataManager.ts',
    ])

    screen.getByTestId('md-filepath').click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 841 })
  })

  it('recovers the line from a #L fragment carrying a trailing @ref', async () => {
    const { setSelection } = renderFileLink('[x](./a.ts#L212@base)', ['/repo/docs/a.ts'])

    screen.getByRole('link', { name: 'x' }).click()

    await waitFor(() => expect(setSelection).toHaveBeenCalledTimes(1))
    expect(setSelection.mock.calls[0]?.[0]).toMatchObject({ startLineNumber: 212 })
  })

  it('does not turn an image fragment into a text editor selection', async () => {
    const { setSelection, resolverOpen } = renderFileLink('[x](/repo/docs/logo.png#L1)', [
      '/repo/docs/logo.png',
    ])

    screen.getByRole('link', { name: 'x' }).click()

    await waitFor(() => expect(resolverOpen).toHaveBeenCalledTimes(1))
    expect(setSelection).not.toHaveBeenCalled()
  })
})

describe('MarkdownView link activation mousedown', () => {
  // Chromium drops the click for an Alt+click on an <a href> that activates an
  // inactive window; cancelling mousedown restores click delivery.
  it('cancels the default of Alt+left mousedown on every link kind', () => {
    renderMarkdown(
      '[external](https://example.com) and src/bare.ts and `src/inline.ts`\n\n```\nsrc/codeblock.ts\n```\n',
    )
    const links = [
      screen.getByRole('link', { name: 'external' }),
      ...screen.getAllByTestId('md-filepath'),
      screen.getByTestId('md-codeblock-filepath'),
    ]
    expect(links).toHaveLength(4)
    for (const link of links) {
      const altDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        altKey: true,
      })
      link.dispatchEvent(altDown)
      expect(altDown.defaultPrevented).toBe(true)
    }
  })

  it('leaves plain, non-left, and non-link mousedown alone', () => {
    const { container } = renderMarkdown('[external](https://example.com) and prose')
    const link = screen.getByRole('link', { name: 'external' })

    const plainDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
    link.dispatchEvent(plainDown)
    expect(plainDown.defaultPrevented).toBe(false)

    const rightAltDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 2,
      altKey: true,
    })
    link.dispatchEvent(rightAltDown)
    expect(rightAltDown.defaultPrevented).toBe(false)

    const prose = container.querySelector('p')
    expect(prose).not.toBeNull()
    const proseAltDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    })
    prose!.dispatchEvent(proseAltDown)
    expect(proseAltDown.defaultPrevented).toBe(false)
  })
})
