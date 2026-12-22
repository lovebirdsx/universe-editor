/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/actions/gotoLocationActions.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  ContextKeyService,
  IEditorGroupsService,
  IFileService,
  IInstantiationService,
  InstantiationService,
  IProgressService,
  KeybindingsRegistry,
  MenuId,
  MenuRegistry,
  ServiceCollection,
  URI,
  registerAction2,
  type IDisposable,
} from '@universe-editor/platform'
import { gotoLocationActions, NAVIGATION_COMMANDS } from '../gotoLocationActions.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { UntitledEditorInput } from '../../services/editor/UntitledEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { ILanguageFeaturesService } from '../../services/languageFeatures/LanguageFeaturesService.js'
import { MonacoModelRegistry } from '../../workbench/editor/monaco/MonacoModelRegistry.js'
import * as paneKeys from '../../workbench/editor/monaco/editorKeybindingContext.js'

function stubFs() {
  return {
    _serviceBrand: undefined,
    async readFile() {
      return new Uint8Array()
    },
    async readFileText() {
      return ''
    },
    async writeFile() {},
    async exists() {
      return false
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
  }
}

describe('gotoLocationActions', () => {
  const disposables: IDisposable[] = []
  afterEach(() => {
    while (disposables.length > 0) {
      disposables.pop()?.dispose()
    }
    FileEditorRegistry._resetForTests()
    DiffEditorRegistry._resetForTests()
    vi.restoreAllMocks()
    MonacoModelRegistry._resetForTests()
  })

  function setup(opts: { hasActive?: boolean }) {
    const services = new ServiceCollection()
    services.set(IFileService, stubFs() as never)
    const inst = new InstantiationService(services)
    services.set(IInstantiationService, inst)

    const triggerSpy = vi.fn()
    const focusSpy = vi.fn()
    let input: FileEditorInput | null = null
    if (opts.hasActive !== false) {
      input = inst.createInstance(FileEditorInput, URI.file('/ws/a.ts'))
      FileEditorRegistry.register(input, { trigger: triggerSpy, focus: focusSpy } as never)
      disposables.push({ dispose: () => input?.dispose() })
    }
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: { activeEditor: input },
    } as never)
    services.set(ILanguageFeaturesService, {
      _serviceBrand: undefined,
      hasStartingLanguageServer: () => false,
      whenLanguageServersSettled: () => Promise.resolve(),
    } as never)
    const withProgressSpy = vi.fn(
      (_options: unknown, task: (...args: unknown[]) => Promise<unknown>) => task(),
    )
    services.set(IProgressService, {
      _serviceBrand: undefined,
      withProgress: withProgressSpy,
    } as never)
    return { services, inst, triggerSpy, focusSpy, withProgressSpy }
  }

  it.each([
    'editor.action.revealDefinition',
    'editor.action.revealDefinitionAside',
    'editor.action.revealDefinitionInNewWindow',
    'editor.action.peekDefinition',
    'editor.action.revealDeclaration',
    'editor.action.peekDeclaration',
    'editor.action.goToTypeDefinition',
    'editor.action.peekTypeDefinition',
    'editor.action.goToImplementation',
    'editor.action.peekImplementation',
    'editor.action.goToReferences',
    'editor.action.referenceSearch.trigger',
  ])('routes %s only to the live modified pane in its source group', (id) => {
    const { inst, services } = setup({ hasActive: false })
    const uri = URI.file('/ws/a.ts')
    const input = new DiffEditorInput(uri, '', '', uri, uri, true, stubFs() as never)
    disposables.push(input)
    const model = { isDisposed: () => false }
    vi.spyOn(input, 'peekModifiedModel').mockReturnValue(model as never)
    const pane = () => ({
      getModel: () => model,
      hasTextFocus: () => false,
      focus: vi.fn(),
      trigger: vi.fn(),
    })
    const original = pane()
    const modified = pane()
    const other = pane()
    const diff = { getOriginalEditor: () => original, getModifiedEditor: () => modified }
    const group = { id: 1, activeEditor: input }
    services.set(IEditorGroupsService, { activeGroup: group, getGroup: () => undefined } as never)
    DiffEditorRegistry.register(input, diff as never, group.id)
    DiffEditorRegistry.register(input, { ...diff, getModifiedEditor: () => other } as never, 2)
    const action = gotoLocationActions.find((ctor) => new ctor().desc.id === id)!
    disposables.push(registerAction2(action))
    const run = (...args: unknown[]) =>
      inst.invokeFunction((accessor) => CommandsRegistry.getCommand(id)!.handler(accessor, ...args))

    run()
    expect(modified.trigger).toHaveBeenCalledExactlyOnceWith('universe', id, {})
    expect(other.focus).not.toHaveBeenCalled()
    original.hasTextFocus = () => true
    run()
    expect(modified.trigger).toHaveBeenCalledTimes(1)
    expect(original.trigger).not.toHaveBeenCalled()
    original.hasTextFocus = () => false

    const source = { input, groupId: group.id, editor: modified, model }
    run(source)
    expect(modified.trigger).toHaveBeenCalledTimes(2)
    run({ ...source, editor: original })
    run({ ...source, groupId: 2, editor: other })
    run({ ...source, model: {} })
    vi.mocked(input.peekModifiedModel).mockReturnValue(undefined)
    run()
    run(source)
    DiffEditorRegistry.unregister(input, diff as never)
    run(source)
    expect(modified.trigger).toHaveBeenCalledTimes(2)
    expect(other.trigger).not.toHaveBeenCalled()
  })

  it('registers every command with category, F1 palette entry', () => {
    for (const ctor of gotoLocationActions) disposables.push(registerAction2(ctor))
    for (const ctor of gotoLocationActions) {
      const id = new ctor().desc.id
      expect(CommandsRegistry.getCommand(id)).toBeDefined()
      expect(
        MenuRegistry.getMenuItems(MenuId.CommandPalette).some(
          (i) => 'command' in i && i.command === id,
        ),
      ).toBe(true)
    }
  })

  it('binds the documented default keys', () => {
    for (const ctor of gotoLocationActions) disposables.push(registerAction2(ctor))
    expect(KeybindingsRegistry.resolveKeybinding('f12')).toBe('editor.action.revealDefinition')
    expect(KeybindingsRegistry.resolveKeybinding('shift+f12')).toBe('editor.action.goToReferences')
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+f12')).toBe(
      'editor.action.goToImplementation',
    )
    expect(KeybindingsRegistry.resolveKeybinding('alt+f12')).toBe('editor.action.peekDefinition')
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+shift+f12')).toBe(
      'editor.action.peekImplementation',
    )
    expect(
      NAVIGATION_COMMANDS.find((c) => c.id === 'editor.action.revealDefinitionInNewWindow')
        ?.keybinding,
    ).toBeUndefined()
  })

  it('claims F12 only in a file or Diff text pane, including snapshots with native bindings', () => {
    for (const ctor of gotoLocationActions) disposables.push(registerAction2(ctor))
    const keys = new ContextKeyService()
    disposables.push(keys)
    keys.set('hasActiveEditor', true)
    keys.set('activeEditorTypeId', 'file')
    const resolve = () => KeybindingsRegistry.resolveKeystroke('f12', keys)
    expect(resolve().kind).toBe('no-match')
    keys.set('editorTextFocus', true)
    expect(resolve().kind).toBe('no-match')
    keys.set('editorHasDefinitionProvider', true)
    expect(resolve()).toMatchObject({ kind: 'execute', command: 'editor.action.revealDefinition' })
    keys.set('activeEditorTypeId', 'merge')
    expect(resolve().kind).toBe('no-match')
    keys.set('activeEditorTypeId', 'untitled')
    expect(resolve()).toMatchObject({ kind: 'execute', command: 'editor.action.revealDefinition' })
    keys.set('activeEditorTypeId', 'merge')
    expect(resolve().kind).toBe('no-match')
    keys.set('editorTextFocus', false)
    keys.set('diffEditorTextFocus', true)
    expect(resolve()).toMatchObject({ kind: 'execute', command: 'editor.action.revealDefinition' })
  })

  it('routes navigation to an untitled editor target and rejects malformed or stale targets', () => {
    const { inst, services } = setup({ hasActive: false })
    const input = new UntitledEditorInput('Untitled-1', 'const x = 1')
    disposables.push(input)
    const model = { isDisposed: () => false }
    const trigger = vi.fn()
    const focus = vi.fn()
    const editor = { getModel: () => model, trigger, focus }
    const group = { id: 3, activeEditor: input }
    services.set(IEditorGroupsService, {
      activeGroup: group,
      getGroup: () => group,
    } as never)
    FileEditorRegistry.register(input, editor as never, group.id)
    const id = 'editor.action.revealDefinition'
    disposables.push(registerAction2(gotoLocationActions.find((c) => new c().desc.id === id)!))
    const run = (...args: unknown[]) =>
      inst.invokeFunction((accessor) => CommandsRegistry.getCommand(id)!.handler(accessor, ...args))

    run({ input, groupId: group.id, editor, model })
    expect(focus).toHaveBeenCalledTimes(1)
    expect(trigger).toHaveBeenCalledWith('universe', id, {})
    run({ input, groupId: 9, editor, model })
    run({ input })
    run({ input, groupId: group.id, editor, model: { isDisposed: () => true } })
    expect(trigger).toHaveBeenCalledTimes(1)
  })

  it('binds Open Definition to the Side as a Ctrl+K F12 chord', () => {
    for (const ctor of gotoLocationActions) disposables.push(registerAction2(ctor))
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k')).toMatchObject({
      kind: 'enter-chord',
      pending: ['ctrl+k'],
    })
    expect(KeybindingsRegistry.resolveKeystroke('f12', undefined, ['ctrl+k'])).toMatchObject({
      kind: 'execute',
      command: 'editor.action.revealDefinitionAside',
    })
  })

  it('run() focuses then triggers the matching Monaco command id', async () => {
    const revealCtor = gotoLocationActions.find(
      (c) => new c().desc.id === 'editor.action.revealDefinition',
    )!
    disposables.push(registerAction2(revealCtor))
    const { inst, triggerSpy, focusSpy } = setup({})

    await inst.invokeFunction((accessor) => {
      CommandsRegistry.getCommand('editor.action.revealDefinition')!.handler(accessor)
    })

    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(triggerSpy).toHaveBeenCalledWith('universe', 'editor.action.revealDefinition', {})
  })

  it('shows progress while a language server is still starting', async () => {
    const revealCtor = gotoLocationActions.find(
      (c) => new c().desc.id === 'editor.action.revealDefinition',
    )!
    disposables.push(registerAction2(revealCtor))
    const services = new ServiceCollection()
    services.set(IFileService, stubFs() as never)
    const inst = new InstantiationService(services)
    services.set(IInstantiationService, inst)
    const input = inst.createInstance(FileEditorInput, URI.file('/ws/a.ts'))
    FileEditorRegistry.register(input, { trigger: vi.fn(), focus: vi.fn() } as never)
    disposables.push({ dispose: () => input.dispose() })
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: { activeEditor: input },
    } as never)
    services.set(ILanguageFeaturesService, {
      _serviceBrand: undefined,
      hasStartingLanguageServer: () => true,
      whenLanguageServersSettled: () => Promise.resolve(),
    } as never)
    const withProgressSpy = vi.fn((_options: unknown, task: () => Promise<unknown>) => task())
    services.set(IProgressService, {
      _serviceBrand: undefined,
      withProgress: withProgressSpy,
    } as never)

    await inst.invokeFunction((accessor) => {
      CommandsRegistry.getCommand('editor.action.revealDefinition')!.handler(accessor)
    })

    expect(withProgressSpy).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch an unavailable provider while an unrelated language server starts', () => {
    const { inst, services, triggerSpy, withProgressSpy } = setup({})
    vi.spyOn(paneKeys, 'getPaneContext').mockReturnValue({
      getContextKeyValue: () => false,
    } as never)
    services.set(ILanguageFeaturesService, { hasStartingLanguageServer: () => true } as never)
    const id = 'editor.action.revealDeclaration'
    disposables.push(registerAction2(gotoLocationActions.find((c) => new c().desc.id === id)!))
    inst.invokeFunction((accessor) => CommandsRegistry.getCommand(id)!.handler(accessor))
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(withProgressSpy).not.toHaveBeenCalled()
  })

  it('run() is a no-op when there is no active editor', async () => {
    const revealCtor = gotoLocationActions.find(
      (c) => new c().desc.id === 'editor.action.revealDefinition',
    )!
    disposables.push(registerAction2(revealCtor))
    const { inst, triggerSpy } = setup({ hasActive: false })

    await expect(
      Promise.resolve(
        inst.invokeFunction((accessor) => {
          CommandsRegistry.getCommand('editor.action.revealDefinition')!.handler(accessor)
        }),
      ),
    ).resolves.not.toThrow()
    expect(triggerSpy).not.toHaveBeenCalled()
  })

  function setupStartingProgress(whenSettled: () => Promise<void>) {
    const services = new ServiceCollection()
    services.set(IFileService, stubFs() as never)
    const inst = new InstantiationService(services)
    services.set(IInstantiationService, inst)
    const input = inst.createInstance(FileEditorInput, URI.file('/ws/a.ts'))
    FileEditorRegistry.register(input, { trigger: vi.fn(), focus: vi.fn() } as never)
    disposables.push({ dispose: () => input.dispose() })
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: { activeEditor: input },
    } as never)
    services.set(ILanguageFeaturesService, {
      _serviceBrand: undefined,
      hasStartingLanguageServer: () => true,
      whenLanguageServersSettled: whenSettled,
    } as never)
    const withProgressSpy = vi.fn((_options: unknown, task: () => Promise<unknown>) => task())
    services.set(IProgressService, {
      _serviceBrand: undefined,
      withProgress: withProgressSpy,
    } as never)
    return {
      withProgressSpy,
      run: () =>
        inst.invokeFunction((accessor) => {
          CommandsRegistry.getCommand('editor.action.revealDefinition')!.handler(accessor)
        }),
    }
  }

  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

  it('shows at most one progress for rapid navigation while a server is starting', async () => {
    const revealCtor = gotoLocationActions.find(
      (c) => new c().desc.id === 'editor.action.revealDefinition',
    )!
    disposables.push(registerAction2(revealCtor))

    let resolveSettled: () => void = () => {}
    const settled = new Promise<void>((r) => (resolveSettled = r))
    const { run, withProgressSpy } = setupStartingProgress(() => settled)

    run()
    run()
    run()
    expect(withProgressSpy).toHaveBeenCalledTimes(1)

    // After the first progress settles, a later navigation shows a fresh one.
    resolveSettled()
    await flush()
    run()
    expect(withProgressSpy).toHaveBeenCalledTimes(2)
  })

  it('allows a fresh progress after the previous one rejects', async () => {
    const revealCtor = gotoLocationActions.find(
      (c) => new c().desc.id === 'editor.action.revealDefinition',
    )!
    disposables.push(registerAction2(revealCtor))

    const { run, withProgressSpy } = setupStartingProgress(() =>
      Promise.reject(new Error('server failed')),
    )

    run()
    expect(withProgressSpy).toHaveBeenCalledTimes(1)
    await flush()
    run()
    expect(withProgressSpy).toHaveBeenCalledTimes(2)
  })
})
