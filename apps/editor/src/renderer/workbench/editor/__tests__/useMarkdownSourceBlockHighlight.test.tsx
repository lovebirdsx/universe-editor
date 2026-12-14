/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for the source-cursor → preview-block highlight hook.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { cleanup, render } from '@testing-library/react'
import {
  IEditorGroupsService,
  IFileService,
  IUriIdentityService,
  InstantiationService,
  ServiceCollection,
  UriIdentityService,
  URI,
  type IEditorGroup,
  type IFileService as IFileServiceType,
} from '@universe-editor/platform'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { FileEditorInput } from '../../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../../services/editor/FileEditorRegistry.js'
import { findMountedMarkdownSourceEditor } from '../markdownSourceEditor.js'
import { ServicesContext } from '../../useService.js'
import {
  ACTIVE_SOURCE_BLOCK_ATTR,
  useMarkdownSourceBlockHighlight,
} from '../useMarkdownSourceBlockHighlight.js'

const SOURCE_URI = URI.file('/repo/doc.md')

function makeFakeFileService(): IFileServiceType {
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
    async exists() {
      return true
    },
    async stat() {
      throw new Error('not used')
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

function makeInstantiation() {
  const groups = new EditorGroupsService()
  const services = new ServiceCollection()
  services.set(IEditorGroupsService, groups)
  services.set(IUriIdentityService, new UriIdentityService('linux'))
  services.set(IFileService, makeFakeFileService())
  return { inst: new InstantiationService(services), groups }
}

function makeFakeEditor(initialLine = 1) {
  let line = initialLine
  let listener: (() => void) | undefined
  const editor = {
    getPosition: () => ({ lineNumber: line, column: 1 }),
    onDidChangeCursorSelection: (fn: () => void) => {
      listener = fn
      return {
        dispose() {
          if (listener === fn) listener = undefined
        },
      }
    },
  }
  return {
    editor,
    moveTo(nextLine: number) {
      line = nextLine
      listener?.()
    },
  }
}

function Host({ enabled = true, version = 0 }: { enabled?: boolean; version?: number }) {
  const rootRef = useRef<HTMLDivElement>(null)
  useMarkdownSourceBlockHighlight(rootRef, SOURCE_URI, enabled)
  return (
    <div ref={rootRef} data-testid="preview">
      <p key={`a-${version}`} data-line={0}>
        first
      </p>
      <p key={`b-${version}`} data-line={2}>
        second
      </p>
    </div>
  )
}

describe('useMarkdownSourceBlockHighlight', () => {
  afterEach(() => {
    cleanup()
    FileEditorRegistry._resetForTests()
  })

  function setup() {
    const { inst, groups } = makeInstantiation()
    const source = inst.createInstance(FileEditorInput, SOURCE_URI)
    groups.activeGroup.openEditor(source, { activate: true, pinned: true })
    const fake = makeFakeEditor(1)
    FileEditorRegistry.register(source, fake.editor as never, groups.activeGroup.id)
    return { inst, source, fake }
  }

  function renderHost(inst: InstantiationService, props?: { enabled?: boolean }) {
    const result = render(
      <ServicesContext.Provider value={inst}>
        <Host {...props} />
      </ServicesContext.Provider>,
    )
    const root = result.container.querySelector<HTMLElement>('[data-testid="preview"]')!
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('p'))
    return { ...result, root, blocks }
  }

  it('marks the block containing the source cursor and follows cursor moves', async () => {
    const { inst, fake } = setup()
    const { blocks } = renderHost(inst)

    await vi.waitFor(() => expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))
    expect(blocks[1]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(false)

    fake.moveTo(3)

    await vi.waitFor(() => expect(blocks[1]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))
    expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(false)
  })

  it('reapplies the mark after the rendered blocks are replaced', async () => {
    const { inst, fake } = setup()
    const { rerender, container, blocks } = renderHost(inst)
    fake.moveTo(3)
    await vi.waitFor(() => expect(blocks[1]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))

    rerender(
      <ServicesContext.Provider value={inst}>
        <Host version={1} />
      </ServicesContext.Provider>,
    )
    const replaced = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="preview"] p'),
    )
    await vi.waitFor(() => expect(replaced[1]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))
  })

  it('clears the mark when the source editor unregisters', async () => {
    const { inst, source, fake } = setup()
    const { blocks } = renderHost(inst)
    await vi.waitFor(() => expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))

    FileEditorRegistry.unregister(source, fake.editor as never)

    await vi.waitFor(() => expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(false))
  })

  it('does nothing when disabled', async () => {
    const { inst, fake } = setup()
    const { blocks } = renderHost(inst, { enabled: false })
    fake.moveTo(3)
    await Promise.resolve()
    expect(blocks.some((block) => block.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR))).toBe(false)
  })

  it('recomputes the highlight when a block data-line attribute changes', async () => {
    const { inst } = setup()
    const { blocks } = renderHost(inst)
    await vi.waitFor(() => expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(true))

    blocks[0]!.setAttribute('data-line', '5')

    await vi.waitFor(() => expect(blocks[0]!.hasAttribute(ACTIVE_SOURCE_BLOCK_ATTR)).toBe(false))
  })

  it('scopes source lookup to the preview part and prefers the active source split', () => {
    const { inst } = makeInstantiation()
    const identity = new UriIdentityService('linux')
    const source = inst.createInstance(FileEditorInput, SOURCE_URI)
    const other = inst.createInstance(FileEditorInput, URI.file('/repo/other.md'))
    const inactiveEditor = { id: 'inactive' }
    const activeEditor = { id: 'active' }
    const auxEditor = { id: 'aux' }
    FileEditorRegistry.register(source, inactiveEditor as never, 11)
    FileEditorRegistry.register(source, activeEditor as never, 12)
    FileEditorRegistry.register(source, auxEditor as never, 21)

    const part = {
      groups: [] as Array<{ id: number; editors: unknown[]; activeEditor: unknown; part: unknown }>,
    }
    const previewGroup = { id: 10, editors: [], activeEditor: undefined, part }
    const inactiveGroup = { id: 11, editors: [source], activeEditor: other, part }
    const activeGroup = { id: 12, editors: [source], activeEditor: source, part }
    const auxGroup = {
      id: 21,
      editors: [source],
      activeEditor: source,
      part: { groups: [] as unknown[] },
    }
    part.groups.push(previewGroup, inactiveGroup, activeGroup)

    const resolved = findMountedMarkdownSourceEditor(
      { groups: [auxGroup] } as unknown as IEditorGroupsService,
      identity,
      SOURCE_URI,
      previewGroup as unknown as IEditorGroup,
    )
    expect(resolved).toBe(activeEditor)
  })
})
