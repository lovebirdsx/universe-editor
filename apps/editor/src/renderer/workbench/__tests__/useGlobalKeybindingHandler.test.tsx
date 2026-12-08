import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import {
  CommandsRegistry,
  ContextKeyService,
  ICommandService,
  IContextKeyService,
  IStatusBarService,
  InstantiationService,
  KeybindingsRegistry,
  KeybindingWeight,
  ServiceCollection,
  registerAction2,
  type IDisposable,
} from '@universe-editor/platform'
import { StatusBarService } from '../../services/statusbar/StatusBarService.js'
import { ServicesContext } from '../useService.js'
import { useGlobalKeybindingHandler } from '../useGlobalKeybindingHandler.js'
import {
  bindEditorKeybindingContext,
  getEditorKeybindingContext,
  initializeEditorKeybindingContext,
} from '../editor/monaco/editorKeybindingContext.js'
import { resolveActiveShortcut } from '../titlebar/keybindingFormat.js'
import { IKeyboardDebugService } from '../../services/keybinding/keyboardDebugService.js'
import { SplitEditorDownAction } from '../../actions/editorActions.js'
import { OpenKeybindingsEditorAction } from '../../actions/preferencesActions.js'
import { OpenFolderAction } from '../../actions/workspaceActions.js'

function TestHost() {
  useGlobalKeybindingHandler()
  return null
}

function createHarness() {
  const executeCommand = vi.fn().mockResolvedValue(undefined)
  const commandService = { _serviceBrand: undefined, executeCommand }
  const statusBar = new StatusBarService()
  const contextKeyService = new ContextKeyService()
  const services = new ServiceCollection()
  services.set(ICommandService, commandService as never)
  services.set(IContextKeyService, contextKeyService)
  services.set(IStatusBarService, statusBar)
  services.set(IKeyboardDebugService, {
    _serviceBrand: undefined,
    enabled: false,
    onDidChange: () => ({ dispose() {} }),
    toggle: () => false,
    append: () => {},
  } as never)
  const instantiation = new InstantiationService(services)
  return { executeCommand, instantiation, statusBar, contextKeyService }
}

interface DispatchOpts extends KeyboardEventInit {
  from?: HTMLElement
}

function dispatch(opts: DispatchOpts = {}) {
  const { from, ...init } = opts
  const target = from ?? document.body
  const event = new KeyboardEvent('keydown', { cancelable: true, bubbles: true, ...init })
  // happy-dom 把普通 Alt 也报告为 AltGraph，这里显式模拟浏览器的修饰键状态。
  const getModifierState = event.getModifierState.bind(event)
  vi.spyOn(event, 'getModifierState').mockImplementation((modifier: string) =>
    modifier === 'AltGraph' ? (init.modifierAltGraph ?? false) : getModifierState(modifier),
  )
  const preventDefault = vi.spyOn(event, 'preventDefault')
  const stopPropagation = vi.spyOn(event, 'stopPropagation')
  target.dispatchEvent(event)
  return { event, preventDefault, stopPropagation }
}

describe('useGlobalKeybindingHandler', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function bind(key: string, command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ key, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  it('resolves bound key and executes the command', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('ctrl+b', 'test.toggle')
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key: 'b' })
    expect(executeCommand).toHaveBeenCalledWith('test.toggle')
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
  })

  it('resolves user shortcuts, chord completion and menu labels against the target pane', async () => {
    const { executeCommand, instantiation, contextKeyService } = createHarness()
    await initializeEditorKeybindingContext()
    // The last active group has a different language and provider from the clicked pane.
    contextKeyService.set('editorLangId', 'plaintext')
    contextKeyService.set('editorHasDeclarationProvider', false)
    contextKeyService.set('workspaceTrusted', true)
    const host = (live: boolean) => {
      const node = document.createElement('div')
      node.className = 'monaco-editor'
      document.body.appendChild(node)
      const native = {
        getContext: () => ({
          getValue: (key: string) => (key === 'editorHasDeclarationProvider' ? true : undefined),
        }),
      }
      const editor = {
        getDomNode: () => node,
        hasTextFocus: () => true,
        getModel: () => ({ getLanguageId: () => 'typescript' }),
        invokeWithinContext: (fn: (accessor: { get: () => typeof native }) => unknown) =>
          fn({ get: () => native }),
      }
      const unbind = bindEditorKeybindingContext(
        { typeId: 'diff' } as never,
        editor as never,
        2,
        () => live,
      )
      disposables.push({ dispose: unbind })
      return node
    }
    const live = host(true)
    const snapshot = host(false)
    const command = 'test.paneDeclaration'
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        chords: ['ctrl+k', 'f8'],
        command,
        when: "workspaceTrusted && editorTextFocus && !fileEditorTextFocus && editorLangId == 'typescript' && editorHasDeclarationProvider",
        weight: KeybindingWeight.User,
      }),
    )
    mountHost(instantiation)
    expect(
      resolveActiveShortcut(command, getEditorKeybindingContext(contextKeyService, live)),
    ).toBe('Ctrl+K F8')
    expect(
      resolveActiveShortcut(command, getEditorKeybindingContext(contextKeyService, snapshot)),
    ).toBeUndefined()
    dispatch({ key: 'k', ctrlKey: true, from: live })
    dispatch({ key: 'F8', from: snapshot })
    expect(executeCommand).not.toHaveBeenCalled()
    dispatch({ key: 'k', ctrlKey: true, from: live })
    dispatch({ key: 'F8', from: live })
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command)

    const embedded = document.createElement('div')
    embedded.className = 'monaco-editor'
    live.appendChild(embedded)
    const context = getEditorKeybindingContext(contextKeyService, embedded)
    expect(context.get('editorTextFocus')).toBe(false)
    expect(context.get('isInEmbeddedEditor')).toBe(true)
    expect(contextKeyService.get('editorHasDeclarationProvider')).toBe(false)
  })

  it.each([
    ['file', true],
    ['untitled', true],
    ['schemaViewer', false],
    ['textSnapshot', false],
  ])(
    'distinguishes the mounted FileEditor %s from extension text-editor capability',
    (typeId, extensionFocus) => {
      const root = new ContextKeyService()
      const node = document.createElement('div')
      node.className = 'monaco-editor'
      const editor = { getDomNode: () => node, hasTextFocus: () => true, getModel: () => null }
      const unbind = bindEditorKeybindingContext({ typeId } as never, editor as never, 1)
      const context = getEditorKeybindingContext(root, node)
      expect(context.get('fileEditorTextFocus')).toBe(true)
      expect(context.get('extensionTextEditorFocus')).toBe(extensionFocus)
      unbind()
      expect(getEditorKeybindingContext(root, node)).toBe(root)
      root.dispose()
    },
  )

  it.each([
    ['ArrowLeft', 'ctrl+left'],
    ['ArrowRight', 'ctrl+right'],
    ['ArrowUp', 'ctrl+up'],
    ['ArrowDown', 'ctrl+down'],
  ])('maps browser key %s to canonical %s for keybinding lookup', (domKey, binding) => {
    const { executeCommand, instantiation } = createHarness()
    bind(binding, 'test.arrowCmd')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: domKey })
    expect(executeCommand).toHaveBeenCalledWith('test.arrowCmd')
  })

  it.each([
    ['Digit5', '%', 'ctrl+shift+5'],
    ['Backquote', '~', 'ctrl+shift+`'],
  ])('resolves shift-mutated %s via e.code so %s still matches %s', (code, shiftedKey, binding) => {
    const { executeCommand, instantiation } = createHarness()
    bind(binding, 'test.codeCmd')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, shiftKey: true, key: shiftedKey, code })
    expect(executeCommand).toHaveBeenCalledWith('test.codeCmd')
  })

  it('does nothing when no keybinding matches', () => {
    const { executeCommand, instantiation } = createHarness()
    mountHost(instantiation)

    const { preventDefault } = dispatch({ key: 'q' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('does not swallow plain typing in an INPUT element', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('b', 'test.bareB')
    mountHost(instantiation)

    const input = document.createElement('input')
    document.body.appendChild(input)
    const { preventDefault } = dispatch({ key: 'b', from: input })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  // The handler resolves *before* the editable-target check decides whether to
  // bail. Function keys (F1, ArrowDown, Tab, Escape, …) have e.key.length > 1
  // so the "looks-like-typing" guard does NOT bail; the registry binding fires
  // even when focus is inside a textarea/input. This matches VSCode.
  it('non-printable function key (F1) on editable target STILL fires registry binding', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('f1', 'test.help')
    mountHost(instantiation)

    const input = document.createElement('input')
    document.body.appendChild(input)
    dispatch({ key: 'F1', from: input })

    expect(executeCommand).toHaveBeenCalledWith('test.help')
  })

  it('does not swallow shift-only typing (capital letters) in editable target', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('shift+a', 'test.cap')
    mountHost(instantiation)

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    dispatch({ shiftKey: true, key: 'A', from: textarea })

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('does not swallow Delete in editable target even if a global Delete binding exists', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('delete', 'workbench.files.action.delete')
    mountHost(instantiation)

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    const { preventDefault, stopPropagation } = dispatch({ key: 'Delete', from: textarea })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  // The ACP prompt input's EditContext host is not a DOM-editable element, so
  // isEditableTarget() can't see it. `acpPromptInputFocused` (mirrored by
  // PromptMonacoEditor) is what keeps Delete/Backspace/printable keys in the
  // prompt instead of a global binding stealing them.
  it('reserves Delete/Backspace/printable keys for the prompt when acpPromptInputFocused is true', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('delete', 'workbench.files.action.delete')
    bind('backspace', 'test.backspace')
    bind('b', 'test.bareB')
    bind('j', 'test.timelineDown')
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('acpPromptInputFocused', true)
    mountHost(instantiation)

    const del = dispatch({ key: 'Delete' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(del.preventDefault).not.toHaveBeenCalled()

    const back = dispatch({ key: 'Backspace' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(back.preventDefault).not.toHaveBeenCalled()

    const bare = dispatch({ key: 'b' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(bare.preventDefault).not.toHaveBeenCalled()

    const timelineDown = dispatch({ key: 'j' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(timelineDown.preventDefault).not.toHaveBeenCalled()
  })

  it('executes a User binding for a printable key in Vim Normal mode', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'i',
        command: 'test.userInsert',
        weight: KeybindingWeight.User,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.userInsert', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('vimNormalMode', true)
    ck.createKey('editorTextFocus', true)
    mountHost(instantiation)

    // The Vim dispatcher yields Normal-mode strokes to User bindings; dropping
    // them here would run neither the command nor the editor's Vim core.
    const { preventDefault } = dispatch({ key: 'i' })
    expect(executeCommand).toHaveBeenCalledWith('test.userInsert')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  // The ACP prompt is an editor surface too, but bridges `acpPromptInputFocused`
  // instead of `editorTextFocus`. A yielded User binding must run there as well.
  it('executes a User binding for a printable key in the prompt Vim Normal mode', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'i',
        command: 'test.userInsert',
        weight: KeybindingWeight.User,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.userInsert', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('vimNormalMode', true)
    ck.createKey('acpPromptInputFocused', true)
    mountHost(instantiation)

    const { preventDefault } = dispatch({ key: 'i' })
    expect(executeCommand).toHaveBeenCalledWith('test.userInsert')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('keeps typing untouched when the prompt Vim surface is in Insert mode', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'i',
        command: 'test.userInsert',
        weight: KeybindingWeight.User,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.userInsert', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('vimNormalMode', false)
    ck.createKey('acpPromptInputFocused', true)
    mountHost(instantiation)

    const { preventDefault } = dispatch({ key: 'i' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it('blocks global Ctrl+e / Ctrl+y while Vim Normal mode holds text focus', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('ctrl+e', 'test.globalE')
    bind('ctrl+y', 'test.globalY')
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('vimNormalMode', true)
    ck.createKey('editorTextFocus', true)
    mountHost(instantiation)

    for (const key of ['e', 'y']) {
      const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key })
      expect(executeCommand).not.toHaveBeenCalled()
      // Claim the stroke so Monaco's own redo / find never sees it.
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(stopPropagation).toHaveBeenCalledTimes(1)
    }
  })

  // Normal mode owns Ctrl+R/V/O/I through the Vim window-capture dispatcher (see
  // vimDispatcher tests); with Vim off or in Insert mode `vimNormalMode` is false and
  // the workbench / Monaco must keep them. The viewport safety net above must not widen.
  it.each(['r', 'v', 'o', 'i'])(
    'keeps the workbench Ctrl+%s outside Vim Normal mode even with editor text focus',
    (letter) => {
      const { executeCommand, instantiation } = createHarness()
      bind(`ctrl+${letter}`, `test.ctrl.${letter}`)
      const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
      ck.createKey('vimNormalMode', false)
      ck.createKey('editorTextFocus', true)
      mountHost(instantiation)

      const { preventDefault } = dispatch({ ctrlKey: true, key: letter })
      expect(executeCommand).toHaveBeenCalledWith(`test.ctrl.${letter}`)
      expect(preventDefault).toHaveBeenCalledTimes(1)
    },
  )

  it('still executes a User binding for Ctrl+e in Vim Normal mode', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+e',
        command: 'test.userE',
        weight: KeybindingWeight.User,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.userE', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('vimNormalMode', true)
    ck.createKey('editorTextFocus', true)
    mountHost(instantiation)

    const { preventDefault } = dispatch({ ctrlKey: true, key: 'e' })
    expect(executeCommand).toHaveBeenCalledWith('test.userE')
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it('still fires when ctrl is pressed inside editable target', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('ctrl+b', 'test.toggle')
    mountHost(instantiation)

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    dispatch({ ctrlKey: true, key: 'b', from: textarea })

    expect(executeCommand).toHaveBeenCalledWith('test.toggle')
  })

  it('treats contenteditable element the same as INPUT', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('b', 'test.bareB')
    mountHost(instantiation)

    const div = document.createElement('div')
    div.contentEditable = 'true'
    document.body.appendChild(div)
    dispatch({ key: 'b', from: div })

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('detaches the listener on unmount', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('ctrl+b', 'test.toggle')
    const view = mountHost(instantiation)
    view.unmount()

    dispatch({ ctrlKey: true, key: 'b' })
    expect(executeCommand).not.toHaveBeenCalled()
  })
})

describe('useGlobalKeybindingHandler — chord support', () => {
  let disposables: IDisposable[] = []

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function bindChord(chords: readonly [string, string], command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ chords, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  it('shows status bar entry on first chord stroke and clears on completion', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    const first = dispatch({ ctrlKey: true, key: 'k' })
    expect(first.preventDefault).toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(1)
    expect(statusBar.entries.get()[0]!.entry.text).toContain('Ctrl+K')
    expect(executeCommand).not.toHaveBeenCalled()

    const second = dispatch({ ctrlKey: true, key: 's' })
    expect(second.preventDefault).toHaveBeenCalled()
    expect(executeCommand).toHaveBeenCalledWith('chord.openSettings')
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it('non-matching second stroke aborts the chord without firing a command', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    dispatch({ key: 'x' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it('chord pending entry auto-clears after 1.5s timeout', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(1600)
    })

    expect(statusBar.entries.get()).toHaveLength(0)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('cleans up pending chord on unmount', () => {
    const { instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    const view = mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    view.unmount()
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it('ignores standalone modifier keydown events', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'Control' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it.each([
    ['ArrowLeft', 'ctrl+left', 'chord.focusLeft'],
    ['ArrowRight', 'ctrl+right', 'chord.focusRight'],
    ['ArrowUp', 'ctrl+up', 'chord.focusUp'],
    ['ArrowDown', 'ctrl+down', 'chord.focusDown'],
  ])('maps browser key %s in second chord stroke to canonical %s', (domKey, _binding, command) => {
    const { executeCommand, instantiation } = createHarness()
    bindChord(['ctrl+k', _binding], command)
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    dispatch({ ctrlKey: true, key: domKey })
    expect(executeCommand).toHaveBeenCalledWith(command)
  })
})

describe('useGlobalKeybindingHandler — ESC always fires globally', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function bind(key: string, command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ key, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  // ESC 必须能穿透 isEditableTarget 守卫，这样当焦点在 Output 底栏的 <select>
  // 或其他非编辑类但被归为"editable"的元素上时，ESC 仍能将焦点还给编辑器。
  //
  // 新机制下不靠 ESC 硬编码特例：ESC 的 e.key === 'Escape' 长度为 6，不是单字符，
  // 因此不会命中 isPrintableTyping 早退分支，会进入 registry 解析路径。
  // 这些 test 验证 registry-driven 路径在 editable target 上仍能命中 ESC binding。

  it('fires escape-bound command even when a SELECT element is focused', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('escape', 'test.focusEditor')
    mountHost(instantiation)

    const select = document.createElement('select')
    document.body.appendChild(select)
    dispatch({ key: 'Escape', from: select })

    expect(executeCommand).toHaveBeenCalledWith('test.focusEditor')
  })

  it('fires escape-bound command even when an INPUT element is focused', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('escape', 'test.focusEditor')
    mountHost(instantiation)

    const input = document.createElement('input')
    document.body.appendChild(input)
    dispatch({ key: 'Escape', from: input })

    expect(executeCommand).toHaveBeenCalledWith('test.focusEditor')
  })

  it('fires escape-bound command even when a contenteditable div is focused', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('escape', 'test.focusEditor')
    mountHost(instantiation)

    const div = document.createElement('div')
    div.contentEditable = 'true'
    document.body.appendChild(div)
    dispatch({ key: 'Escape', from: div })

    expect(executeCommand).toHaveBeenCalledWith('test.focusEditor')
  })

  // …but not when the key is aimed at an open floating-ui popup (a themed
  // Select dropdown, a context menu). Those move focus into a body-level
  // portal and dismiss themselves on bubble — claiming Escape here would
  // strand the popup open, which a native <select> never did.
  it('leaves Escape alone when the target is inside a floating-ui portal', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('escape', 'test.focusEditor')
    mountHost(instantiation)

    const portal = document.createElement('div')
    portal.setAttribute('data-floating-ui-portal', '')
    const option = document.createElement('div')
    option.setAttribute('role', 'option')
    portal.appendChild(option)
    document.body.appendChild(portal)
    dispatch({ key: 'Escape', from: option })

    expect(executeCommand).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// ContextKey-driven ESC routing. With the refactor, ESC no longer has any
// hardcoded path through the global handler — every consumer registers an
// `escape` keybinding with a `when` clause, and the registry's reverse-iter
// resolution picks the binding whose `when` matches the current context.
//
// Concretely: when Quick Input is visible, `quickInputVisible` is true and
// the CloseQuickInputAction-style binding wins; when it's not visible the
// FocusActiveEditorGroupAction-style binding wins. The handler itself stays
// agnostic — it just forwards whichever command the registry returns.
// ---------------------------------------------------------------------------
describe('useGlobalKeybindingHandler — ESC routing by contextKey', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  it('routes ESC to different commands depending on quickInputVisible', () => {
    const { executeCommand, instantiation } = createHarness()
    const contextKeyService = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    const quickInputVisible = contextKeyService.createKey<boolean>('quickInputVisible', false)

    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'escape',
        command: 'test.focusEditor',
        when: '!quickInputVisible',
      }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'escape',
        command: 'test.closeQuickInput',
        when: 'quickInputVisible',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.focusEditor', () => {}))
    disposables.push(CommandsRegistry.registerCommand('test.closeQuickInput', () => {}))
    mountHost(instantiation)

    // quickInputVisible=false → focus editor
    dispatch({ key: 'Escape' })
    expect(executeCommand).toHaveBeenLastCalledWith('test.focusEditor')

    // Flip the key, dispatch again → close quick input
    quickInputVisible.set(true)
    dispatch({ key: 'Escape' })
    expect(executeCommand).toHaveBeenLastCalledWith('test.closeQuickInput')

    // Flip back → focus editor again
    quickInputVisible.set(false)
    dispatch({ key: 'Escape' })
    expect(executeCommand).toHaveBeenLastCalledWith('test.focusEditor')

    expect(executeCommand).toHaveBeenCalledTimes(3)
  })
})

describe('useGlobalKeybindingHandler — QuickInput isolation', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  function showQuickInput(instantiation: InstantiationService): HTMLInputElement {
    const contextKeyService = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    contextKeyService.createKey<boolean>('quickInputVisible', true)
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    return input
  }

  it.each(['n', 'p'])(
    'swallows Ctrl+%s while Quick Input is open without executing the workbench command',
    (key) => {
      const { executeCommand, instantiation } = createHarness()
      disposables.push(
        KeybindingsRegistry.registerKeybinding({
          key: `ctrl+${key}`,
          command: 'test.globalClaim',
        }),
      )
      disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
      const input = showQuickInput(instantiation)
      mountHost(instantiation)

      const { preventDefault, stopPropagation } = dispatch({
        ctrlKey: true,
        key,
        from: input,
      })

      // Ctrl+P/N are no longer picker aliases: the modal branch resolves them
      // against the global registry, swallows the stroke, and runs nothing.
      expect(executeCommand).not.toHaveBeenCalled()
      expect(preventDefault).toHaveBeenCalled()
      expect(stopPropagation).toHaveBeenCalled()
    },
  )

  it.each(['j', 'k'])(
    'leaves Ctrl+%s for QuickInput navigation without executing the workbench command',
    (key) => {
      const { executeCommand, instantiation } = createHarness()
      disposables.push(
        KeybindingsRegistry.registerKeybinding({
          key: `ctrl+${key}`,
          command: 'test.globalClaim',
        }),
      )
      disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
      const input = showQuickInput(instantiation)
      mountHost(instantiation)

      const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key, from: input })

      expect(executeCommand).not.toHaveBeenCalled()
      expect(preventDefault).not.toHaveBeenCalled()
      expect(stopPropagation).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['j', 'KeyJ'],
    ['k', 'KeyK'],
  ])('leaves Alt+%s for the locked QuickPick list', (key, code) => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: `alt+${key}`, command: 'test.globalClaim' }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({
      altKey: true,
      key,
      code,
      from: input,
    })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it('recognises Alt+letter by physical code when Option composes a character', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'alt+j',
        command: 'test.globalClaim',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({
      altKey: true,
      key: '∆',
      code: 'KeyJ',
      from: input,
    })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it('still routes Escape to the QuickInput close command', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'escape',
        command: 'workbench.action.closeQuickInput',
        when: 'quickInputVisible',
      }),
    )
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({ key: 'Escape', from: input })

    expect(executeCommand).toHaveBeenCalledWith('workbench.action.closeQuickInput')
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
  })

  it('does not enter chord mode while QuickInput is visible', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        chords: ['ctrl+k', 'ctrl+s'],
        command: 'workbench.action.openGlobalKeybindings',
      }),
    )
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key: 'k', from: input })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(0)
    // Ctrl+K is a picker alias: the panel gets it to move the list, and the
    // dispatcher must neither start the chord nor claim the event.
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it('leaves native input editing shortcuts such as Ctrl+A alone', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+a',
        command: 'test.globalSelectAll',
      }),
    )
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key: 'a', from: input })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it.each(['c', 'ç'])(
    'leaves Alt+%s for the QuickPick panel even when a global binding claims it',
    (key) => {
      const { executeCommand, instantiation } = createHarness()
      disposables.push(
        KeybindingsRegistry.registerKeybinding({
          key: `alt+${key}`,
          command: 'test.globalRemove',
        }),
      )
      disposables.push(CommandsRegistry.registerCommand('test.globalRemove', () => {}))
      const input = showQuickInput(instantiation)
      mountHost(instantiation)

      const { preventDefault, stopPropagation } = dispatch({
        altKey: true,
        key,
        code: 'KeyC',
        from: input,
      })

      expect(executeCommand).not.toHaveBeenCalled()
      expect(preventDefault).not.toHaveBeenCalled()
      expect(stopPropagation).not.toHaveBeenCalled()
    },
  )

  it('keeps a global Alt+C binding working outside QuickInput', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'alt+c',
        command: 'test.globalRemove',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.globalRemove', () => {}))
    mountHost(instantiation)

    dispatch({ altKey: true, key: 'c' })

    expect(executeCommand).toHaveBeenCalledWith('test.globalRemove')
  })

  it('does not forward Alt+Shift+C to QuickInput as the Alt+C remove gesture', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'alt+shift+c',
        command: 'test.globalClaim',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({
      altKey: true,
      shiftKey: true,
      key: 'c',
      from: input,
    })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
  })

  // Ctrl+Alt 可能是 AltGr，现有 Quick Input 逻辑已将它留给原生输入。
  it('leaves Ctrl+Alt+C (AltGr) entirely alone in QuickInput', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+alt+c',
        command: 'test.globalClaim',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.globalClaim', () => {}))
    const input = showQuickInput(instantiation)
    mountHost(instantiation)

    dispatch({ altKey: true, ctrlKey: true, key: 'c', from: input })

    expect(executeCommand).not.toHaveBeenCalled()
  })
})

describe('useGlobalKeybindingHandler — popover nav routing by contextKey', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  // The prompt suggestion commands register their navigation keys (Ctrl+J,
  // arrows, Tab, Enter, Escape) with `when: acpPromptPopupVisible`, last, so the
  // newest-wins resolver routes those keys to them while the popover is open and
  // lets any global binding win otherwise. Ctrl+N/P are no longer suggestion
  // aliases — they stay with the global Quick Open / New File commands. There is
  // no hardcoded handler special-case (the old `isNavPopupOwnedKey` pass-through
  // is gone).
  it('routes Ctrl+J to the popover command only while acpPromptPopupVisible is true', () => {
    const { executeCommand, instantiation } = createHarness()
    const contextKeyService = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    const popupVisible = contextKeyService.createKey<boolean>('acpPromptPopupVisible', false)

    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+j', command: 'test.global' }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+j',
        command: 'test.popoverNext',
        when: 'acpPromptPopupVisible',
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('test.global', () => {}))
    disposables.push(CommandsRegistry.registerCommand('test.popoverNext', () => {}))
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    mountHost(instantiation)

    // Popover open → routes to the suggestion command, consuming the key so the
    // textarea never sees it.
    popupVisible.set(true)
    const open = dispatch({ ctrlKey: true, key: 'j', from: ta })
    expect(executeCommand).toHaveBeenLastCalledWith('test.popoverNext')
    expect(open.preventDefault).toHaveBeenCalled()
    expect(open.stopPropagation).toHaveBeenCalled()

    // Popover closed → the global binding wins again.
    popupVisible.set(false)
    dispatch({ ctrlKey: true, key: 'j', from: ta })
    expect(executeCommand).toHaveBeenLastCalledWith('test.global')
  })
})

describe('useGlobalKeybindingHandler — ctrl+k ctrl+s end-to-end', () => {
  const disposables: IDisposable[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    disposables.push(registerAction2(SplitEditorDownAction))
    disposables.push(registerAction2(OpenKeybindingsEditorAction))
    disposables.push(registerAction2(OpenFolderAction))
  })

  afterEach(() => {
    vi.useRealTimers()
    while (disposables.length > 0) disposables.pop()?.dispose()
    document.body.innerHTML = ''
  })

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  it('ctrl+k enters chord mode even with SplitEditorDown registered on the same first key', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    mountHost(instantiation)

    const first = dispatch({ ctrlKey: true, key: 'k' })
    expect(first.preventDefault).toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(1)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('ctrl+k ctrl+s completes the chord and fires OpenKeybindingsEditorAction', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    const second = dispatch({ ctrlKey: true, key: 's' })
    expect(second.preventDefault).toHaveBeenCalled()
    expect(executeCommand).toHaveBeenCalledWith(OpenKeybindingsEditorAction.ID)
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it('ctrl+k ctrl+o completes the chord and fires OpenFolderAction', () => {
    const { executeCommand, instantiation } = createHarness()
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    dispatch({ ctrlKey: true, key: 'o' })

    expect(executeCommand).toHaveBeenCalledWith(OpenFolderAction.ID)
  })

  it('ctrl+k followed by an unbound key aborts the chord without firing any command', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    dispatch({ key: 'z' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  it('SplitEditorDown is NOT fired when ctrl+k would enter chord mode', () => {
    const { executeCommand, instantiation } = createHarness()
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(executeCommand).not.toHaveBeenCalledWith(SplitEditorDownAction.ID)
  })
})

// ---------------------------------------------------------------------------
// Monaco interop: the handler must use document capture phase so that inner-
// element bubble listeners (like Monaco's internal chord dispatcher) cannot
// hide the first chord stroke by calling stopPropagation() before the event
// reaches a window-level bubble listener.
// ---------------------------------------------------------------------------
describe('useGlobalKeybindingHandler — Monaco interop (capture phase)', () => {
  let disposables: IDisposable[] = []

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function bindChord(chords: readonly [string, string], command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ chords, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  // Simulates Monaco's inner container calling stopPropagation() on the first
  // chord stroke (Ctrl+K).  A window-level bubble listener would never see this
  // event; a document capture listener fires first and is unaffected.
  it('enters chord mode even when an inner bubble listener stops propagation on the first stroke', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    // Simulate Monaco container that swallows Ctrl+K in bubble phase.
    const monacoContainer = document.createElement('div')
    document.body.appendChild(monacoContainer)
    monacoContainer.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 'k') e.stopPropagation()
    })

    const innerTextarea = document.createElement('textarea')
    monacoContainer.appendChild(innerTextarea)

    const first = dispatch({ ctrlKey: true, key: 'k', from: innerTextarea })
    expect(first.preventDefault).toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(1)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  // Simulates Monaco also stopping propagation on the second chord stroke.
  it('completes the chord even when an inner bubble listener stops propagation on the second stroke', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    const monacoContainer = document.createElement('div')
    document.body.appendChild(monacoContainer)
    // Monaco stops propagation on both Ctrl+K and Ctrl+S in bubble phase.
    monacoContainer.addEventListener('keydown', (e) => {
      if (e.ctrlKey && (e.key === 'k' || e.key === 's')) e.stopPropagation()
    })

    const innerTextarea = document.createElement('textarea')
    monacoContainer.appendChild(innerTextarea)

    dispatch({ ctrlKey: true, key: 'k', from: innerTextarea })
    expect(statusBar.entries.get()).toHaveLength(1)

    const second = dispatch({ ctrlKey: true, key: 's', from: innerTextarea })
    expect(second.preventDefault).toHaveBeenCalled()
    expect(executeCommand).toHaveBeenCalledWith('chord.openSettings')
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  // Chord abort also works when inner bubble listener is present.
  it('aborts chord when second stroke does not match, even with inner bubble stopPropagation', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    const monacoContainer = document.createElement('div')
    document.body.appendChild(monacoContainer)
    monacoContainer.addEventListener('keydown', (e) => e.stopPropagation())

    const innerTextarea = document.createElement('textarea')
    monacoContainer.appendChild(innerTextarea)

    dispatch({ ctrlKey: true, key: 'k', from: innerTextarea })
    expect(statusBar.entries.get()).toHaveLength(1)

    dispatch({ key: 'z', from: innerTextarea })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(statusBar.entries.get()).toHaveLength(0)
  })

  // Chord timeout still works regardless of Monaco interference.
  it('chord times out even when dispatched from inside a Monaco-like container', () => {
    const { executeCommand, instantiation, statusBar } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'chord.openSettings')
    mountHost(instantiation)

    const monacoContainer = document.createElement('div')
    document.body.appendChild(monacoContainer)
    monacoContainer.addEventListener('keydown', (e) => e.stopPropagation())

    const innerTextarea = document.createElement('textarea')
    monacoContainer.appendChild(innerTextarea)

    dispatch({ ctrlKey: true, key: 'k', from: innerTextarea })
    expect(statusBar.entries.get()).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(1600)
    })

    expect(statusBar.entries.get()).toHaveLength(0)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  // Monaco's own default keys live in the registry at the MonacoDefault tier.
  // When such a binding wins unopposed, the dispatcher defers to Monaco's native
  // dispatch: it must NOT preventDefault and must NOT run the mirror command
  // itself (Monaco re-evaluates the key with its real internal context).
  it('defers to Monaco when a MonacoDefault binding wins unopposed', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+f',
        command: 'actions.find',
        when: 'editorFocus',
        weight: KeybindingWeight.MonacoDefault,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('actions.find', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('editorFocus', true)
    mountHost(instantiation)

    const { preventDefault, stopPropagation } = dispatch({ ctrlKey: true, key: 'f' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  // The prompt's image undo stack claims Ctrl+Z only while it has an entry
  // consumable at the model's current alternative version. While it does, its
  // binding must outrank Monaco's `undo` mirror and be executed here — otherwise
  // Monaco would also undo text. When the `when` clause fails, the key must fall
  // straight back to Monaco's deferred default, so plain text undo is untouched.
  it('a prompt image-undo binding claims Ctrl+Z only while it is available', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+z',
        command: 'undo',
        weight: KeybindingWeight.MonacoDefault,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('undo', () => {}))
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+z',
        command: 'workbench.action.agent.prompt.undoImage',
        when: 'acpPromptInputFocused && acpPromptImageUndoAvailable',
        weight: KeybindingWeight.WorkbenchContrib + 50,
      }),
    )
    disposables.push(
      CommandsRegistry.registerCommand('workbench.action.agent.prompt.undoImage', () => {}),
    )
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey<boolean>('acpPromptInputFocused', true)
    const available = ck.createKey<boolean>('acpPromptImageUndoAvailable', false)
    mountHost(instantiation)

    // Empty image history: the binding is filtered out, Monaco keeps the key.
    const deferred = dispatch({ ctrlKey: true, key: 'z' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(deferred.preventDefault).not.toHaveBeenCalled()

    // An image entry exists: our higher-weight binding wins and claims the key.
    act(() => available.set(true))
    const claimed = dispatch({ ctrlKey: true, key: 'z' })
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.prompt.undoImage')
    expect(claimed.preventDefault).toHaveBeenCalled()
  })

  // A higher-weight binding (project Action2) on the same key as a Monaco
  // default outranks it: the dispatcher claims the key and runs the command,
  // even while the editor is focused. This is Bug 1's fix (alt+shift+o).
  it('a higher-weight binding outranks a MonacoDefault on the same key', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'alt+shift+o',
        command: 'editor.action.organizeImports',
        when: 'editorFocus',
        weight: KeybindingWeight.MonacoDefault,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('editor.action.organizeImports', () => {}))
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'alt+shift+o',
        command: 'workbench.action.showAllSymbols',
        weight: KeybindingWeight.User,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('workbench.action.showAllSymbols', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('editorFocus', true)
    mountHost(instantiation)

    const { preventDefault } = dispatch({ altKey: true, shiftKey: true, key: 'o' })
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.showAllSymbols')
    expect(preventDefault).toHaveBeenCalled()
  })

  // A keyed `-command` negation frees just that key: with F3→nextMatch's Monaco
  // default negated, the project FindNext binding (higher weight) wins F3. This
  // is Bug 2's fix.
  it('a keyed negation lets a higher-weight binding take over the freed key', () => {
    const { executeCommand, instantiation } = createHarness()
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'f3',
        command: 'editor.action.nextMatchFindAction',
        when: 'editorFocus',
        weight: KeybindingWeight.MonacoDefault,
      }),
    )
    disposables.push(
      CommandsRegistry.registerCommand('editor.action.nextMatchFindAction', () => {}),
    )
    // VSCode-layer `{key:"f3", command:"-editor.action.nextMatchFindAction"}`.
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'f3',
        command: 'editor.action.nextMatchFindAction',
        isNegated: true,
      }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'f3',
        command: 'workbench.action.editor.findNext',
        weight: KeybindingWeight.WorkbenchContrib,
      }),
    )
    disposables.push(CommandsRegistry.registerCommand('workbench.action.editor.findNext', () => {}))
    const ck = instantiation.invokeFunction((a) => a.get(IContextKeyService))
    ck.createKey('editorFocus', true)
    mountHost(instantiation)

    const { preventDefault } = dispatch({ key: 'F3' })
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.editor.findNext')
    expect(preventDefault).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
describe('useGlobalKeybindingHandler — terminal key routing', () => {
  let disposables: IDisposable[] = []

  afterEach(() => {
    disposables.forEach((d) => d.dispose())
    disposables = []
    document.body.innerHTML = ''
  })

  function bind(key: string, command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ key, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function bindChord(chords: readonly [string, string], command: string) {
    disposables.push(KeybindingsRegistry.registerKeybinding({ chords, command }))
    disposables.push(CommandsRegistry.registerCommand(command, () => {}))
  }

  function mountHost(instantiation: InstantiationService) {
    return render(
      <ServicesContext.Provider value={instantiation}>
        <TestHost />
      </ServicesContext.Provider>,
    )
  }

  function mountTerminalTarget(): HTMLTextAreaElement {
    const host = document.createElement('div')
    host.setAttribute('data-terminal-id', 'terminal-1')
    const textarea = document.createElement('textarea')
    host.appendChild(textarea)
    document.body.appendChild(host)
    return textarea
  }

  it('sends Ctrl+<letter> to the terminal instead of executing a workbench binding', () => {
    const { executeCommand, instantiation, contextKeyService } = createHarness()
    bind('ctrl+j', 'test.togglePanel')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)
    const textarea = mountTerminalTarget()

    const { preventDefault, stopPropagation } = dispatch({
      from: textarea,
      ctrlKey: true,
      key: 'j',
    })

    expect(executeCommand).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(stopPropagation).not.toHaveBeenCalled()
  })

  it('does not start a Ctrl+K chord and lets the second stroke reach the terminal', () => {
    const { executeCommand, instantiation, statusBar, contextKeyService } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'test.chord')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)
    const textarea = mountTerminalTarget()

    const first = dispatch({ from: textarea, ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(0)
    expect(first.preventDefault).not.toHaveBeenCalled()
    expect(first.stopPropagation).not.toHaveBeenCalled()

    const second = dispatch({ from: textarea, ctrlKey: true, key: 's' })
    expect(executeCommand).not.toHaveBeenCalled()
    expect(second.preventDefault).not.toHaveBeenCalled()
  })

  it('keeps a skip-shell command in the workbench', () => {
    const { executeCommand, instantiation, contextKeyService } = createHarness()
    bind('ctrl+s', 'workbench.action.openSettings')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)
    const textarea = mountTerminalTarget()

    const { preventDefault, stopPropagation } = dispatch({
      from: textarea,
      ctrlKey: true,
      key: 's',
    })

    expect(executeCommand).toHaveBeenCalledWith('workbench.action.openSettings')
    expect(preventDefault).toHaveBeenCalled()
    expect(stopPropagation).toHaveBeenCalled()
  })

  it('leaves non-letter shortcuts on the normal dispatch path', () => {
    const { executeCommand, instantiation, contextKeyService } = createHarness()
    bind('ctrl+shift+p', 'test.commandPalette')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)
    const textarea = mountTerminalTarget()

    const { preventDefault } = dispatch({
      from: textarea,
      ctrlKey: true,
      shiftKey: true,
      key: 'P',
    })

    expect(executeCommand).toHaveBeenCalledWith('test.commandPalette')
    expect(preventDefault).toHaveBeenCalled()
  })

  it('keeps normal dispatch when terminalFocus is false', () => {
    const { executeCommand, instantiation } = createHarness()
    bind('ctrl+j', 'test.togglePanel')
    mountHost(instantiation)
    const textarea = mountTerminalTarget()

    const { preventDefault } = dispatch({ from: textarea, ctrlKey: true, key: 'j' })

    expect(executeCommand).toHaveBeenCalledWith('test.togglePanel')
    expect(preventDefault).toHaveBeenCalled()
  })

  it('keeps normal dispatch when the target is outside any terminal host', () => {
    const { executeCommand, instantiation, contextKeyService } = createHarness()
    bind('ctrl+j', 'test.togglePanel')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)

    const { preventDefault } = dispatch({ ctrlKey: true, key: 'j' })

    expect(executeCommand).toHaveBeenCalledWith('test.togglePanel')
    expect(preventDefault).toHaveBeenCalled()
  })

  it('drops a pending chord when terminalFocus turns on', () => {
    const { executeCommand, instantiation, statusBar, contextKeyService } = createHarness()
    bindChord(['ctrl+k', 'ctrl+s'], 'test.chord')
    mountHost(instantiation)

    dispatch({ ctrlKey: true, key: 'k' })
    expect(statusBar.entries.get()).toHaveLength(1)

    contextKeyService.set('terminalFocus', true)
    expect(statusBar.entries.get()).toHaveLength(0)

    const textarea = mountTerminalTarget()
    dispatch({ from: textarea, ctrlKey: true, key: 's' })
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('does not start a non-Ctrl chord while the terminal owns the keyboard', () => {
    const { executeCommand, instantiation, statusBar, contextKeyService } = createHarness()
    bindChord(['ctrl+shift+x', 'ctrl+s'], 'test.chord')
    mountHost(instantiation)
    contextKeyService.set('terminalFocus', true)
    const textarea = mountTerminalTarget()

    const first = dispatch({ from: textarea, ctrlKey: true, shiftKey: true, key: 'X' })
    expect(statusBar.entries.get()).toHaveLength(0)
    expect(first.preventDefault).not.toHaveBeenCalled()

    dispatch({ from: textarea, ctrlKey: true, key: 's' })
    expect(executeCommand).not.toHaveBeenCalled()
  })
})
