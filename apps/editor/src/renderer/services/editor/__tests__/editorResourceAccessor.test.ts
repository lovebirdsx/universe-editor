import { describe, it, expect } from 'vitest'
import {
  URI,
  type ICommandService,
  type IFileService,
  type IWorkspaceService,
} from '@universe-editor/platform'
import {
  getEditorFileResource,
  getOriginalResource,
  previewSourceResource,
} from '../editorResourceAccessor.js'
import { CustomEditorInput } from '../CustomEditorInput.js'
import { DiffEditorInput } from '../DiffEditorInput.js'
import { FileEditorInput } from '../FileEditorInput.js'
import { HtmlPreviewInput } from '../HtmlPreviewInput.js'
import { ImageEditorInput } from '../ImageEditorInput.js'
import { MarkdownPreviewInput } from '../MarkdownPreviewInput.js'
import { MergeEditorInput } from '../MergeEditorInput.js'
import { SettingsEditorInput } from '../SettingsEditorInput.js'
import { WebviewDiffInput } from '../WebviewDiffInput.js'

const fileService = {} as IFileService
const commandService = {} as ICommandService
const workspaceService = { current: null } as IWorkspaceService

describe('getOriginalResource', () => {
  it('returns the resource of a file editor', () => {
    const uri = URI.file('/ws/a.ts')
    expect(getOriginalResource(new FileEditorInput(uri, fileService))?.toString()).toBe(
      uri.toString(),
    )
  })

  it('resolves a same-file diff to the file itself (timeline stays on the file)', () => {
    const uri = URI.file('/ws/a.ts')
    expect(
      getOriginalResource(
        new DiffEditorInput(uri, 'base', 'current', undefined, undefined, false, fileService),
      )?.toString(),
    ).toBe(uri.toString())
  })

  it('resolves a cross-file diff to the modified (right-hand) side', () => {
    const left = URI.file('/ws/a.ts')
    const right = URI.file('/ws/b.ts')
    expect(
      getOriginalResource(
        new DiffEditorInput(left, 'A', 'B', right, undefined, false, fileService),
      )?.toString(),
    ).toBe(right.toString())
  })

  it('resolves a webview diff to the modified (right-hand) side', () => {
    const left = URI.file('/ws/a.xlsx')
    const right = URI.file('/ws/b.xlsx')
    const input = new WebviewDiffInput(
      'universe.excel',
      left,
      right,
      new Uint8Array(),
      new Uint8Array(),
      't',
    )
    expect(getOriginalResource(input)?.toString()).toBe(right.toString())
  })

  it('resolves a merge editor to the conflicted file', () => {
    const input = new MergeEditorInput(
      {
        path: '/ws/a.ts',
        base: '',
        current: '',
        incoming: '',
        merged: '',
        currentLabel: 'HEAD',
        incomingLabel: 'theirs',
      },
      fileService,
      commandService,
      workspaceService,
    )
    expect(getOriginalResource(input)?.toString()).toBe(URI.file('/ws/a.ts').toString())
  })

  it('returns undefined for editors with no backing file', () => {
    expect(getOriginalResource(new SettingsEditorInput())).toBeUndefined()
    expect(getOriginalResource(undefined)).toBeUndefined()
  })
})

describe('previewSourceResource', () => {
  it('maps markdown and html previews to their source file', () => {
    const md = URI.file('/ws/docs/note.md')
    const html = URI.file('/ws/site/index.html')

    expect(previewSourceResource(new MarkdownPreviewInput(md))?.toString()).toBe(md.toString())
    expect(previewSourceResource(new HtmlPreviewInput(html))?.toString()).toBe(html.toString())
  })

  it('returns undefined for non-preview inputs', () => {
    const input = new FileEditorInput(URI.file('/ws/a.ts'), fileService)

    expect(previewSourceResource(input)).toBeUndefined()
    expect(previewSourceResource(undefined)).toBeUndefined()
  })
})

describe('getEditorFileResource', () => {
  it('returns the resource of a file editor', () => {
    const uri = URI.file('/ws/a.ts')
    expect(getEditorFileResource(new FileEditorInput(uri, fileService))?.toString()).toBe(
      uri.toString(),
    )
  })

  it('maps previews to the source file they render', () => {
    const md = URI.file('/ws/docs/note.md')
    const html = URI.file('/ws/site/index.html')

    expect(getEditorFileResource(new MarkdownPreviewInput(md))?.toString()).toBe(md.toString())
    expect(getEditorFileResource(new HtmlPreviewInput(html))?.toString()).toBe(html.toString())
  })

  it('returns the real file for image and custom editors (namespaced identity only)', () => {
    const image = URI.file('/ws/pic.png')
    const custom = URI.file('/ws/data.bin')

    expect(getEditorFileResource(new ImageEditorInput(image))?.toString()).toBe(image.toString())
    expect(getEditorFileResource(new CustomEditorInput('acme.viewer', custom))?.toString()).toBe(
      custom.toString(),
    )
  })

  it('keeps the virtual resource for editors without a backing file (callers filter by scheme)', () => {
    expect(getEditorFileResource(new SettingsEditorInput())?.scheme).toBe('universe')
  })

  it('keeps the synthetic diff scheme so reveal stays gated off', () => {
    const left = URI.file('/ws/a.ts')
    const right = URI.file('/ws/b.ts')
    const input = new DiffEditorInput(left, 'A', 'B', right, undefined, false, fileService)

    expect(getEditorFileResource(input)?.scheme).toBe('diff')
  })

  it('returns undefined without an editor', () => {
    expect(getEditorFileResource(undefined)).toBeUndefined()
    expect(getEditorFileResource(null)).toBeUndefined()
  })
})
