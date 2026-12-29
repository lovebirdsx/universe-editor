/*---------------------------------------------------------------------------------------------
 *  Regression: under React StrictMode (or a fast remount) the first effect's
 *  cleanup marks its `released` flag, but the shared pendingActivity promise is
 *  reused by the second effect. The shared task must not throw based on the
 *  first effect's closure state — otherwise the second effect surfaces
 *  "cancelled" as a load error and never binds the held source's model.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import {
  IConfigurationService,
  IEditorGroupsService,
  IFileService,
  IUriIdentityService,
  InstantiationService,
  ServiceCollection,
  URI,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import {
  IPendingActivityService,
  PendingActivityService,
} from '../../../services/pending/pendingActivityService.js'
import type { MarkdownPreviewInput } from '../../../services/editor/MarkdownPreviewInput.js'
import { MarkdownPreviewEditor } from '../MarkdownPreviewEditor.js'

const loaderControl = vi.hoisted(() => {
  let resolve: () => void = () => {}
  let promise: Promise<void> = Promise.resolve()
  return {
    reset(): void {
      promise = new Promise<void>((r) => {
        resolve = r
      })
    },
    resolve(): void {
      resolve()
    },
    promise: (): Promise<void> => promise,
  }
})

vi.mock('../monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => loaderControl.promise() },
}))

vi.mock('../monaco/MonacoModelRegistry.js', () => ({
  MonacoModelRegistry: {
    peek: () => undefined,
    acquire: vi.fn(),
    release: vi.fn(),
  },
}))

vi.mock('../../../services/editor/mermaidFenceEdit.js', () => ({
  applyMermaidSubgraphSourceToggle: () => 'noop',
}))

vi.mock('../../markdown/MarkdownView.js', () => ({
  MarkdownView: ({ text }: { text: string }) => <div data-testid="markdown-body">{text}</div>,
}))

vi.mock('../MarkdownReaderOverlays.js', () => ({ MarkdownReaderOverlays: () => null }))
vi.mock('../MarkdownPreviewHelp.js', () => ({ MarkdownPreviewHelp: () => null }))

vi.mock('../../markdown/linkContextMenu/useMarkdownLinkContextMenu.js', () => ({
  useMarkdownLinkContextMenu: () => ({ onContextMenu: () => {}, menu: null }),
}))

vi.mock('../useMarkdownSyncScroll.js', () => ({ useMarkdownSyncScroll: () => {} }))
vi.mock('../useMarkdownSourceBlockHighlight.js', () => ({
  useMarkdownSourceBlockHighlight: () => {},
}))
vi.mock('../useMarkdownPreviewClickToSource.js', () => ({
  useMarkdownPreviewClickToSource: () => {},
}))
vi.mock('../useMarkdownPreviewScrollRestore.js', () => ({
  useMarkdownPreviewScrollRestore: () => {},
}))
vi.mock('../useMarkdownReaderNav.js', () => ({
  useMarkdownReaderNav: () => ({
    find: undefined,
    linkHints: undefined,
    helpVisible: false,
    closeHelp: () => {},
  }),
}))
vi.mock('../useMarkdownPreviewFont.js', () => ({
  useMarkdownPreviewFont: () => ({
    fontFamily: 'inherit',
    fontSize: 14,
    lineHeight: 1.6,
    codeFontFamily: 'monospace',
  }),
}))

function deferred<T>(): {
  readonly promise: Promise<T>
  resolve(value: T): void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const disposables: Array<{ dispose(): void }> = []

beforeEach(() => {
  loaderControl.reset()
})

afterEach(() => {
  cleanup()
  while (disposables.length > 0) disposables.pop()?.dispose()
})

describe('MarkdownPreviewEditor — StrictMode remount', () => {
  it('binds the held source model after StrictMode remount without surfacing cancelled error', async () => {
    const pendingActivity = new PendingActivityService({
      _serviceBrand: undefined,
      withProgress: vi.fn().mockResolvedValue(undefined),
    } as never)
    disposables.push(pendingActivity)

    const services = new ServiceCollection()
    services.set(IFileService, { _serviceBrand: undefined } as never)
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: undefined,
      groups: [],
    } as never)
    services.set(IUriIdentityService, { _serviceBrand: undefined } as never)
    services.set(IConfigurationService, {
      _serviceBrand: undefined,
      get: () => undefined,
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
    } as never)
    services.set(IPendingActivityService, pendingActivity)
    const instantiation = new InstantiationService(services)

    const sourceUri = URI.file('/workspace/doc.md')
    const modelDeferred = deferred<{
      getValue(): string
      onDidChangeContent(listener: () => void): { dispose(): void }
      isDisposed(): boolean
    }>()
    const resolveModel = vi.fn(() => modelDeferred.promise)
    const input = {
      id: 'markdown-preview:file:///workspace/doc.md',
      label: 'Preview doc.md',
      sourceUri,
      sourceInput: { resolveModel },
    } as unknown as MarkdownPreviewInput

    render(
      <StrictMode>
        <ServicesContext.Provider value={instantiation}>
          <MarkdownPreviewEditor input={input} />
        </ServicesContext.Provider>
      </StrictMode>,
    )
    await act(async () => {})

    // The first effect cleaned up; the second shares the same pending promise.
    loaderControl.resolve()
    await act(async () => {})
    expect(resolveModel).toHaveBeenCalledTimes(1)

    const model = {
      getValue: () => '# hello',
      onDidChangeContent: () => ({ dispose: () => {} }),
      isDisposed: () => false,
    }
    await act(async () => {
      modelDeferred.resolve(model)
    })

    await waitFor(() => {
      expect(screen.getByTestId('markdown-body').textContent).toBe('# hello')
    })
    expect(screen.queryByTestId('error-placeholder')).toBeNull()
  })
})
