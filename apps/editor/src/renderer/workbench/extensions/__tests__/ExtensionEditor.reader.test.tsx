/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Extension detail README — the reader Vim surface wiring. The README used to
 *  mount only the generic link-hints host (f/F, no scroll/find/help). It now
 *  shares useMarkdownReaderNav with the markdown preview, doc center, trigger
 *  report and release notes; switching to Contributions unmounts it and
 *  unregisters the controller, so the two tabs never claim the same keys.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  ContextKeyService,
  ICommandService,
  IContextKeyService,
  IEditorGroupsService,
  InstantiationService,
  ServiceCollection,
  type IEditorGroup,
} from '@universe-editor/platform'
import { __resetVimSurfacesForTests } from '@universe-editor/workbench-ui'
import {
  EnablementState,
  IExtensionsWorkbenchService,
  type IExtensionEntry,
} from '../../../services/extensionsWorkbench/ExtensionsWorkbenchService.js'
import { ExtensionEditorInput } from '../../../services/editor/ExtensionEditorInput.js'
import { MarkdownPreviewRegistry } from '../../../services/editor/MarkdownPreviewRegistry.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../../editor/EditorGroupContext.js'
import { ExtensionEditor } from '../ExtensionEditor.js'

const README = [
  '# Markdown Language Features',
  '',
  'Some [docs](https://example.com/docs) and body text.',
  '',
  '## Details',
  '',
  'Enough content to exercise the shared reader.',
].join('\n')

function makeEntry(): IExtensionEntry {
  return {
    id: 'universe-editor/markdown',
    displayName: 'Markdown Language Features',
    publisher: 'universe-editor',
    description: 'Markdown support',
    version: '1.0.0',
    installed: true,
    outdated: false,
    installing: false,
    isBuiltin: true,
    isUnderDevelopment: false,
    enabled: true,
    enablementState: EnablementState.EnabledGlobally,
    isVersionIncompatible: false,
    installIncompatible: false,
  }
}

function renderEditor(): {
  readonly input: ExtensionEditorInput
  readonly contextKeys: ContextKeyService
} {
  const input = new ExtensionEditorInput(makeEntry().id)
  const entry = makeEntry()
  const contextKeys = new ContextKeyService()
  const group = {
    id: 1,
    activationId: 0,
    lastActivationPreservedFocus: false,
    get activeEditor() {
      return input
    },
    indexOf: () => -1,
    closeEditor: () => true,
    openEditor: () => {},
  } as unknown as IEditorGroup

  const service = {
    _serviceBrand: undefined,
    onDidChange: () => ({ dispose: () => {} }),
    refreshInstalled: async () => {},
    find: () => entry,
    getReadme: async () => README,
    getIcon: async () => '',
    canInstallInRemote: async () => false,
    hasWorkspace: () => false,
    remoteLabel: undefined,
    setEnablement: async () => {},
    uninstall: async () => {},
    install: async () => {},
    installInRemote: async () => {},
    update: async () => false,
  } as unknown as IExtensionsWorkbenchService

  const services = new ServiceCollection()
  services.set(IExtensionsWorkbenchService, service)
  services.set(IContextKeyService, contextKeys)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand: async () => undefined,
  } as unknown as ICommandService)
  services.set(IEditorGroupsService, {
    _serviceBrand: undefined,
    activeGroup: group,
  } as unknown as IEditorGroupsService)
  const instantiation = new InstantiationService(services)

  render(
    <ServicesContext.Provider value={instantiation}>
      <EditorGroupContext.Provider value={group}>
        <ExtensionEditor input={input} />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>,
  )
  return { input, contextKeys }
}

afterEach(() => {
  cleanup()
  MarkdownPreviewRegistry._resetForTests()
  __resetVimSurfacesForTests()
  vi.restoreAllMocks()
})

describe('ExtensionEditor — README as a markdown reader surface', () => {
  it('focuses the README body and publishes the reader context keys', async () => {
    const { input, contextKeys } = renderEditor()
    const body = await screen.findByTestId('extension-editor-body')

    await waitFor(() => expect(document.activeElement).toBe(body))
    expect(contextKeys.get('markdownPreviewFocused')).toBe(true)
    expect(contextKeys.get('markdownLinkHintsAvailable')).toBe(true)
    expect(MarkdownPreviewRegistry.get(input.resource)).toBeDefined()
  })

  it('routes find and help through the registered controller', async () => {
    const { input } = renderEditor()
    await screen.findByTestId('extension-editor-body')

    await waitFor(() => expect(MarkdownPreviewRegistry.get(input.resource)).toBeDefined())
    const controller = MarkdownPreviewRegistry.get(input.resource)!

    act(() => controller.openFind())
    expect(await screen.findByTestId('acp-find-input')).toBeTruthy()
    act(() => controller.closeFind())

    act(() => controller.toggleHelp())
    expect(screen.getByTestId('md-preview-help')).not.toBeNull()
  })

  it('unregisters the reader on Contributions and restores it on Details', async () => {
    const { input, contextKeys } = renderEditor()
    await screen.findByTestId('extension-editor-body')
    await waitFor(() => expect(contextKeys.get('markdownPreviewFocused')).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'Contributions' }))
    await waitFor(() => expect(contextKeys.get('markdownPreviewFocused')).toBe(false))
    expect(MarkdownPreviewRegistry.get(input.resource)).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    await waitFor(() => expect(contextKeys.get('markdownPreviewFocused')).toBe(true))
    expect(MarkdownPreviewRegistry.get(input.resource)).toBeDefined()
  })

  it('registers exactly one live controller keyed by input.resource', async () => {
    const register = vi.spyOn(MarkdownPreviewRegistry, 'register')
    const unregister = vi.spyOn(MarkdownPreviewRegistry, 'unregister')
    const { input } = renderEditor()
    await screen.findByTestId('extension-editor-body')

    await waitFor(() => expect(MarkdownPreviewRegistry.get(input.resource)).toBeDefined())
    // StrictMode mounts effects twice: one register is paired with the cleanup
    // unregister, leaving exactly one live controller. The old link-hints host
    // would leave a second live registration for the same URI.
    expect(register.mock.calls.length - unregister.mock.calls.length).toBe(1)
    const matching = register.mock.calls.filter(
      ([uri]) => uri.toString() === input.resource.toString(),
    )
    expect(matching.length).toBeGreaterThan(0)
  })
})
