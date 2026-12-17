/*---------------------------------------------------------------------------------------------
 *  Failure-path tests for the auxiliary window service: creation cleanup,
 *  move/copy revalidation, close veto and salvage ownership.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EditorInput,
  EditorRegistry,
  Emitter,
  Event,
  GroupDirection,
  InstantiationService,
  ServiceCollection,
  URI,
  localize,
  type ILoggerService,
  type INotificationService,
  type IEditorGroupsService,
  type ServicesAccessor,
} from '@universe-editor/platform'
import {
  AUXILIARY_WINDOW_MARKER_KEY,
  type AuxiliaryWindowState,
  type IAuxiliaryWindowsService,
  type PreparedAuxiliaryWindow,
} from '../../../../shared/ipc/auxiliaryWindowService.js'
import { EditorGroupsService } from '../../editor/EditorGroupsService.js'
import { EditorViewStateCache } from '../../editor/EditorViewStateCache.js'
import { WorkbenchWindowService } from '../workbenchWindowService.js'
import { AuxiliaryEditorWindowService } from '../auxiliaryEditorWindowService.js'
import type { IAuxiliaryEditorWindow } from '../auxiliaryEditorWindowService.js'
import { FakeWindowFocusService } from '../testing/fakeWindowFocusService.js'
import { getWorkbenchDocuments } from '../workbenchDocuments.js'

vi.mock('../monacoWindowRegistration.js', () => ({
  registerMonacoWindow: vi.fn(async () => ({ dispose: () => {} })),
}))

class TestInput extends EditorInput {
  static readonly TYPE_ID = 'aux.test'
  constructor(private readonly _path: string) {
    super()
  }
  get typeId(): string {
    return TestInput.TYPE_ID
  }
  get resource(): URI {
    return URI.from({ scheme: 'aux-test', path: this._path })
  }
  getName(): string {
    return this._path
  }
  override serialize(): unknown {
    return { path: this._path }
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeLogger() {
  return {
    level: 0,
    onDidChangeLogLevel: Event.None,
    setLevel: vi.fn(),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    flush: vi.fn(),
    dispose: vi.fn(),
  }
}

interface FakeAux extends IAuxiliaryWindowsService {
  closeEmitter: Emitter<{ token: string }>
  stateEmitter: Emitter<AuxiliaryWindowState>
  prepareOpen: ReturnType<typeof vi.fn>
  cancelPrepared: ReturnType<typeof vi.fn>
  finalizeClose: ReturnType<typeof vi.fn>
  focusWindow: ReturnType<typeof vi.fn>
}

function makeAux(): FakeAux {
  let seq = 0
  const closeEmitter = new Emitter<{ token: string }>()
  const stateEmitter = new Emitter<AuxiliaryWindowState>()
  return {
    _serviceBrand: undefined,
    onDidCreateWindow: Event.None,
    onDidCloseWindow: closeEmitter.event,
    onDidRequestClose: Event.None,
    onDidChangeWindowState: stateEmitter.event,
    closeEmitter,
    stateEmitter,
    prepareOpen: vi.fn(async (): Promise<PreparedAuxiliaryWindow> => {
      const token = `token-${++seq}`
      return { token, frameName: token }
    }),
    cancelPrepared: vi.fn(async () => {}),
    getWindows: vi.fn(async () => []),
    getWindowState: vi.fn(async () => null),
    focusWindow: vi.fn(async () => {}),
    requestClose: vi.fn(async () => {}),
    finalizeClose: vi.fn(async () => {}),
    zoomIn: vi.fn(async () => {}),
    zoomOut: vi.fn(async () => {}),
    resetZoom: vi.fn(async () => {}),
    minimizeWindow: vi.fn(async () => {}),
    toggleMaximizeWindow: vi.fn(async () => {}),
  }
}

function fakeWindow(doc: Document, options: { marker?: boolean; closed?: boolean } = {}): Window {
  const win = {
    document: doc,
    closed: options.closed === true,
    close() {
      this.closed = true
    },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  }
  if (options.marker !== false) {
    ;(win as unknown as Record<string, unknown>)[AUXILIARY_WINDOW_MARKER_KEY] = { marker: true }
  }
  return win as unknown as Window
}

function setup() {
  const mainDoc = document.implementation.createHTMLDocument('main')
  const auxDoc = document.implementation.createHTMLDocument('aux')
  const groups = new EditorGroupsService()
  const windows = new WorkbenchWindowService()
  windows.registerMainWindow(groups.mainPart, mainDoc)
  const aux = makeAux()
  const windowFocus = new FakeWindowFocusService(
    (win) => {
      const target = win.isMain ? windows.mainWindow : win
      windows.noteKeyboardOwner(target.document)
    },
    (group) => {
      const target = windows.getWindowForPart(group.part)
      if (target) windows.noteKeyboardOwner(target.document)
    },
  )
  const instantiation = new InstantiationService(new ServiceCollection())
  const notifications = {
    _serviceBrand: undefined,
    notify: vi.fn(),
  } as unknown as INotificationService
  const logger = makeLogger()
  const loggerService: ILoggerService = {
    _serviceBrand: undefined,
    createLogger: () => logger,
    setLevel: () => {},
    getLevel: () => 0,
  } as unknown as ILoggerService
  const service = new AuxiliaryEditorWindowService(
    groups as IEditorGroupsService,
    windows,
    aux,
    windowFocus,
    instantiation,
    notifications,
    loggerService,
  )
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fakeWindow(auxDoc))
  return {
    mainDoc,
    auxDoc,
    groups,
    windows,
    aux,
    windowFocus,
    instantiation,
    service,
    openSpy,
    logger,
    notifications,
  }
}

describe('AuxiliaryEditorWindowService failure paths', () => {
  let ctx: ReturnType<typeof setup>

  beforeEach(() => {
    ctx = setup()
  })

  afterEach(() => {
    ctx.service.dispose()
    ctx.groups.dispose()
    ctx.windows.dispose()
    ctx.instantiation.dispose()
    ctx.openSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('removes a window part it created when window.open is blocked', async () => {
    ctx.openSpy.mockReturnValueOnce(null)
    const result = await ctx.service.createEmptyWindow()
    expect(result.window).toBeUndefined()
    expect(ctx.groups.parts).toHaveLength(1)
    expect(ctx.aux.cancelPrepared).toHaveBeenCalled()
  })

  it('seeds an empty auxiliary title that is distinguishable from the main window', async () => {
    // 复制主工作区标题会让 Alt+Tab 出现两个完全相同的条目。
    const mainTitle = ctx.mainDoc.title
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    expect(window).toBeDefined()
    expect(ctx.auxDoc.title).not.toBe(mainTitle)
    expect(ctx.auxDoc.title).toBe(localize('auxiliaryWindow.windowTitle', 'Editor Window'))
  })

  it('keeps an explicitly requested title', async () => {
    await ctx.service.createEmptyWindow({ explicitEmpty: true, title: 'Custom' })
    expect(ctx.auxDoc.title).toBe('Custom')
  })

  it('removes a window part it created when the preload marker is missing', async () => {
    ctx.openSpy.mockReturnValueOnce(
      fakeWindow(ctx.auxDoc, { marker: false, closed: true }) as unknown as Window,
    )
    const result = await ctx.service.createEmptyWindow()
    expect(result.window).toBeUndefined()
    expect(ctx.groups.parts).toHaveLength(1)
  })

  it('keeps a caller-provided part when the window fails after registration', async () => {
    const part = ctx.groups.createAuxiliaryPart({ activate: false })
    const input = new TestInput('/kept')
    part.activeGroup.openEditor(input)
    // Any post-registration failure must preserve a caller-provided part. Window
    // focus is fire-and-forget in the real service, so simulate the unlikely
    // synchronous throw (e.g. a disposed DI service) to exercise that path.
    const focusSpy = vi.spyOn(ctx.windowFocus, 'focusWindow').mockImplementationOnce(() => {
      throw new Error('focus failed')
    })

    const result = await ctx.service.createEmptyWindow({ part })
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(result.window).toBeUndefined()
    // The restore path salvages this part's editors; it must not be destroyed
    // by the failure cleanup.
    expect(ctx.groups.parts).toContain(part)
    expect(part.activeGroup.contains(input)).toBe(true)
    expect(ctx.windows.windows).toHaveLength(1)
  })

  it('refuses to move an editor whose source disappeared while the window opened', async () => {
    const pending = deferred<PreparedAuxiliaryWindow>()
    ctx.aux.prepareOpen.mockReturnValueOnce(pending.promise)
    const source = ctx.groups.mainPart.activeGroup
    const input = new TestInput('/gone')
    source.openEditor(input)

    const move = ctx.service.moveEditorToNewWindow(input, source)
    source.closeEditor(input)
    pending.resolve({ token: 'late', frameName: 'late' })

    expect(await move).toBe(false)
    expect(ctx.service.windows).toHaveLength(0)
    expect(ctx.groups.parts).toHaveLength(1)
  })

  it('opens a new input directly in the auxiliary window and forwards placement hints', async () => {
    const input = new TestInput('/fresh')
    const result = await ctx.service.openEditorInNewWindow(input, {
      preferOtherDisplayMaximized: true,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.editor).toBe(input)
    expect(result.window.part.activeGroup.contains(input)).toBe(true)
    expect(ctx.aux.prepareOpen).toHaveBeenCalledWith(
      expect.objectContaining({ preferOtherDisplayMaximized: true }),
    )
    expect(ctx.service.windows).toHaveLength(1)
    // The window must survive: explicitEmpty was cleared once the editor landed.
    expect(result.window.explicitEmpty).toBe(false)
  })

  it('refuses open mode for an input that is still open in another group', async () => {
    const source = ctx.groups.mainPart.activeGroup
    const input = new TestInput('/already-open')
    source.openEditor(input)

    const result = await ctx.service.openEditorInNewWindow(input)
    expect(result).toEqual({ ok: false, reason: 'error' })
    expect(ctx.aux.prepareOpen).not.toHaveBeenCalled()
    expect(ctx.service.windows).toHaveLength(0)
    expect(source.contains(input)).toBe(true)
  })

  it('opens a distinct instance that only shares the id of an already-open editor', async () => {
    const source = ctx.groups.mainPart.activeGroup
    const mounted = new TestInput('/same-id')
    source.openEditor(mounted)
    const fresh = new TestInput('/same-id')
    expect(fresh.id).toBe(mounted.id)
    expect(fresh).not.toBe(mounted)

    const result = await ctx.service.openEditorInNewWindow(fresh)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.editor).toBe(fresh)
    expect(result.window.part.activeGroup.editors.includes(fresh)).toBe(true)
    expect(result.window.part.activeGroup.editors.includes(mounted)).toBe(false)
    expect(source.editors.includes(mounted)).toBe(true)
    expect(source.editors.includes(fresh)).toBe(false)
    expect(ctx.service.windows).toHaveLength(1)
  })

  it('moves an already-open editor into the new window', async () => {
    const source = ctx.groups.mainPart.activeGroup
    const input = new TestInput('/move-me')
    source.openEditor(input)

    const result = await ctx.service.openEditorInNewWindow(input, {
      mode: 'move',
      source,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(source.contains(input)).toBe(false)
    expect(result.window.part.activeGroup.contains(input)).toBe(true)
    expect(result.editor).toBe(input)
  })

  it('copies an already-open editor, leaving the original tab alone', async () => {
    const registration = EditorRegistry.registerEditorProvider({
      typeId: TestInput.TYPE_ID,
      componentKey: TestInput.TYPE_ID,
      deserialize: (data) => new TestInput((data as { path: string }).path),
    })
    try {
      const source = ctx.groups.mainPart.activeGroup
      const input = new TestInput('/copy-me')
      source.openEditor(input)

      const result = await ctx.service.openEditorInNewWindow(input, {
        mode: 'copy',
        source,
        preferOtherDisplayMaximized: true,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(source.contains(input)).toBe(true)
      expect(result.editor).not.toBe(input)
      expect(result.window.part.activeGroup.contains(result.editor)).toBe(true)
      expect(result.editor.resource?.toString()).toBe(input.resource?.toString())
    } finally {
      registration.dispose()
    }
  })

  it('reports uncopyable inputs without creating a window', async () => {
    const source = ctx.groups.mainPart.activeGroup
    const input = new TestInput('/uncopyable')
    source.openEditor(input)
    // No EditorRegistry provider is registered for TestInput in this test.

    const result = await ctx.service.openEditorInNewWindow(input, {
      mode: 'copy',
      source,
    })
    expect(result).toEqual({ ok: false, reason: 'uncopyable' })
    expect(ctx.service.windows).toHaveLength(0)
    expect(source.contains(input)).toBe(true)
  })

  it('leaves a caller-owned open input intact when the window cannot be created', async () => {
    ctx.openSpy.mockReturnValueOnce(null)
    const input = new TestInput('/blocked')
    const result = await ctx.service.openEditorInNewWindow(input)
    expect(result).toEqual({ ok: false, reason: 'error' })
    expect(input.isDisposed).toBe(false)
    expect(ctx.groups.parts).toHaveLength(1)
  })

  it('keeps group metadata snapshotted before the window is created', async () => {
    const source = ctx.groups.mainPart.activeGroup
    const first = new TestInput('/first')
    const second = new TestInput('/second')
    source.openEditor(first, { activate: false })
    source.openEditor(second)
    source.stickEditor(first)
    source.lock(true)

    const pending = deferred<PreparedAuxiliaryWindow>()
    ctx.aux.prepareOpen.mockReturnValueOnce(pending.promise)
    const move = ctx.service.moveGroupToNewWindow(source)

    // Mutate the live group while the native window is being prepared.
    source.unstickEditor(first)
    source.lock(false)
    source.setActive(first)

    pending.resolve({ token: 'group', frameName: 'group' })
    expect(await move).toBe(true)

    const target = ctx.service.windows[0]!.part.activeGroup
    expect(target.isSticky(first)).toBe(true)
    expect(target.isLocked).toBe(true)
    expect(target.activeEditor).toBe(second)
  })

  it('does not close protected editors when the migration silently no-ops', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const input = new TestInput('/dirty')
    input.setDirty(true)
    const source = window.part.activeGroup
    source.openEditor(input)

    const moveSpy = vi.spyOn(ctx.groups, 'moveEditor').mockImplementation(() => {})
    expect(await ctx.service.closeWindow(window)).toBe(false)
    expect(ctx.service.windows).toHaveLength(1)
    expect(source.contains(input)).toBe(true)
    expect(input.isDisposed).toBe(false)
    moveSpy.mockRestore()
  })

  it('salvages editors into a fresh group when the preferred migration throws', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const input = new TestInput('/salvage')
    input.setDirty(true)
    window.part.activeGroup.openEditor(input)

    const moveSpy = vi.spyOn(ctx.groups, 'moveEditor')
    moveSpy.mockImplementationOnce(() => {
      throw new Error('same-id migrate conflict')
    })
    ctx.aux.closeEmitter.fire({ token: window.token })

    await expect.poll(() => ctx.groups.groups.some((group) => group.contains(input))).toBe(true)
    await expect.poll(() => ctx.service.windows.length).toBe(0)
    expect(input.isDisposed).toBe(false)
    expect(ctx.groups.parts).toHaveLength(1)
    // The retry used an independent main group rather than the conflicting target.
    expect(ctx.groups.mainPart.groups.some((group) => group.contains(input))).toBe(true)
  })

  it('requests native focus for a newly created window', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!

    expect(ctx.windowFocus.focusedWindows).toContain(window.window)
    // Creation must go through the cross-window service, never the raw IPC
    // channel — the service is the only place that dedupes DOM-focused windows.
    expect(ctx.aux.focusWindow).not.toHaveBeenCalled()
  })

  it('does not request native focus for activate:false windows (restore path)', async () => {
    const result = await ctx.service.createEmptyWindow({ explicitEmpty: true, activate: false })

    expect(result.window).toBeDefined()
    expect(ctx.windowFocus.focusedWindows).toHaveLength(0)
  })

  it('restore-all ends by requesting main-window focus', async () => {
    await ctx.service.createEmptyWindow({ explicitEmpty: true })

    ctx.service.restoreAllToMainWindow()

    expect(ctx.windowFocus.focusMainWindowCalls).toBe(1)
    // Restore is an explicit reveal: the salvaged editor must not inherit the
    // window-activation preserve intent (same failure mode as a move).
    expect(ctx.groups.mainPart.activeGroup.lastActivationPreservedFocus).toBe(false)
  })

  it('input restores the command target after a programmatic activation elsewhere', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true, activate: false }))
      .window!
    ctx.windows.noteKeyboardOwner(window.window.document)
    expect(ctx.groups.activePart).toBe(window.part)

    // A command that selects a part in another window leaves the global target
    // there until input proves which window actually has the keyboard.
    ctx.groups.activatePart(ctx.groups.mainPart)
    expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)

    ctx.windows.noteKeyboardOwner(window.window.document)
    expect(ctx.groups.activePart).toBe(window.part)
    expect(ctx.windows.activeWindow).toBe(window.window)
  })

  it('native window-state focus acts as keyboard ownership evidence', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true, activate: false }))
      .window!
    expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)

    ctx.aux.stateEmitter.fire({
      token: window.token,
      title: '',
      geometry: {} as never,
      isFocused: true,
      isVisible: true,
    })

    expect(ctx.windows.activeWindow).toBe(window.window)
    expect(ctx.groups.activePart).toBe(window.part)
  })

  it('repeated input in the active auxiliary window restores its open target', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    ctx.windows.noteKeyboardOwner(window.window.document)
    ctx.groups.activatePart(ctx.groups.mainPart, { updateOpenTarget: true })
    expect(ctx.groups.openTargetPart).toBe(ctx.groups.mainPart)

    ctx.windows.noteKeyboardOwner(window.window.document)

    expect(ctx.groups.activePart).toBe(window.part)
    expect(ctx.groups.openTargetPart).toBe(window.part)
  })

  it('restore requests native focus and waits for ownership before retargeting parts', async () => {
    const registration = EditorRegistry.registerEditorProvider({
      typeId: TestInput.TYPE_ID,
      componentKey: TestInput.TYPE_ID,
      deserialize: (data) => new TestInput((data as { path: string }).path),
    })
    try {
      const seed = new EditorGroupsService()
      const seedAux = seed.createAuxiliaryPart({ activate: false })
      seedAux.activeGroup.openEditor(new TestInput('/restored-active'))
      const state = {
        windows: [{ state: seedAux.toJSON() }],
        activeIndex: 0,
      }
      seed.dispose()
      const requests: unknown[] = []
      const focusSpy = vi
        .spyOn(ctx.windowFocus, 'focusWindow')
        .mockImplementation((win) => requests.push(win))
      const accessor = { get: () => undefined } as unknown as ServicesAccessor

      const restored = await ctx.service.restore(state, accessor)

      expect(restored).toHaveLength(1)
      expect(ctx.service.windows).toHaveLength(1)
      expect(requests).toEqual([ctx.service.windows[0]!.window])
      expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
      expect(ctx.groups.openTargetPart).toBe(ctx.groups.mainPart)

      const window = ctx.service.windows[0]!
      ctx.windows.noteKeyboardOwner(window.window.document)
      expect(ctx.groups.activePart).toBe(window.part)
      expect(ctx.groups.openTargetPart).toBe(window.part)
      focusSpy.mockRestore()
    } finally {
      registration.dispose()
    }
  })

  it('restore without a saved active window leaves main as the target', async () => {
    const registration = EditorRegistry.registerEditorProvider({
      typeId: TestInput.TYPE_ID,
      componentKey: TestInput.TYPE_ID,
      deserialize: (data) => new TestInput((data as { path: string }).path),
    })
    try {
      const seed = new EditorGroupsService()
      const seedAux = seed.createAuxiliaryPart({ activate: false })
      seedAux.activeGroup.openEditor(new TestInput('/restored-background'))
      const state = { windows: [{ state: seedAux.toJSON() }] }
      seed.dispose()
      const focusSpy = vi.spyOn(ctx.windowFocus, 'focusWindow')
      const accessor = { get: () => undefined } as unknown as ServicesAccessor

      const restored = await ctx.service.restore(state, accessor)

      expect(restored).toHaveLength(1)
      expect(focusSpy).not.toHaveBeenCalled()
      expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
      expect(ctx.groups.openTargetPart).toBe(ctx.groups.mainPart)
    } finally {
      registration.dispose()
    }
  })

  it('window activation moves focus but only auxiliary activation retargets opens', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true, activate: false }))
      .window!
    ctx.windows.noteKeyboardOwner(window.window.document)
    expect(ctx.groups.activePart).toBe(window.part)
    expect(ctx.groups.openTargetPart).toBe(window.part)

    // Focusing the main sidebar (Ctrl+Shift+E → focusMainWindow) only moves the
    // active window; opens keep following the last-used editor surface.
    ctx.windows.noteKeyboardOwner(ctx.windows.mainWindow.document)
    expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)
    expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
    expect(ctx.groups.openTargetPart).toBe(window.part)
  })

  it('falls back to the main part when the active part loses its window but survives', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    expect(ctx.groups.activePart).toBe(window.part)

    // Salvage-close keeps a part with editors alive after its window is gone;
    // opens must not keep targeting that invisible part.
    ctx.windows.unregisterWindow(window.window)
    expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
    expect(ctx.groups.openTargetPart).toBe(ctx.groups.mainPart)
  })

  it('keeps the focused part when only the open-target window disappears', async () => {
    const focused = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const target = (await ctx.service.createEmptyWindow({ explicitEmpty: true, activate: false }))
      .window!
    ctx.windows.noteKeyboardOwner(focused.window.document)
    // Tab activation in another window retargets opens without moving focus.
    ctx.groups.activateGroup(target.part.activeGroup)
    expect(ctx.groups.activePart).toBe(focused.part)
    expect(ctx.groups.openTargetPart).toBe(target.part)

    const announced: unknown[] = []
    ctx.groups.onDidActivateOpenTargetGroup((group) => announced.push(group))

    ctx.windows.unregisterWindow(target.window)

    expect(ctx.groups.activePart).toBe(focused.part)
    expect(ctx.groups.openTargetPart).toBe(focused.part)
    // A fallback must not announce: that would bring a background window front.
    expect(announced).toHaveLength(0)
  })

  it('restore-all keeps the main window multi-group layout intact', async () => {
    const first = ctx.groups.mainPart.activeGroup
    const kept = new TestInput('/kept-in-main')
    first.openEditor(kept)
    const second = ctx.groups.addGroup(first, GroupDirection.Right)
    ctx.groups.activateGroup(second)

    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const moved = new TestInput('/from-aux')
    window.part.activeGroup.openEditor(moved)

    ctx.service.restoreAllToMainWindow()

    expect(ctx.service.windows).toHaveLength(0)
    expect(ctx.groups.mainPart.groups).toEqual([first, second])
    expect(first.contains(kept)).toBe(true)
    expect(second.contains(moved)).toBe(true)
    expect(second.lastActivationPreservedFocus).toBe(false)
    expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
    expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)
    // The normal path leaves no orphan part/window or failure notification.
    expect(ctx.groups.parts).toHaveLength(1)
    expect(ctx.service.serialize().windows).toHaveLength(0)
    expect(ctx.notifications.notify).not.toHaveBeenCalled()
  })

  it('serializes a part kept after both salvage moves fail and rescues it once the fault clears', async () => {
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const input = new TestInput('/orphan')
    window.part.activeGroup.openEditor(input)

    // Both the preferred target and the fresh fallback group reject the move.
    const moveSpy = vi.spyOn(ctx.groups, 'moveEditor').mockImplementation(() => {
      throw new Error('move unavailable')
    })
    ctx.aux.closeEmitter.fire({ token: window.token })
    await expect.poll(() => ctx.service.windows.length).toBe(0)

    expect(input.isDisposed).toBe(false)
    expect(ctx.groups.groups.some((group) => group.contains(input))).toBe(true)
    // The user gets a recovery affordance instead of only a log line.
    expect(ctx.notifications.notify).toHaveBeenCalled()
    const serialized = ctx.service.serialize()
    expect(serialized.windows).toHaveLength(1)
    expect(JSON.stringify(serialized)).toContain('/orphan')

    moveSpy.mockRestore()
    ctx.service.restoreAllToMainWindow()

    expect(ctx.groups.mainPart.groups.some((group) => group.contains(input))).toBe(true)
    expect(ctx.groups.parts).toHaveLength(1)
    expect(ctx.service.serialize().windows).toHaveLength(0)
  })

  it('does not register a window when its part is cleared while prepareOpen is pending', async () => {
    const pending = deferred<PreparedAuxiliaryWindow>()
    ctx.aux.prepareOpen.mockReturnValueOnce(pending.promise)

    const created = ctx.service.createEmptyWindow()
    // Workspace scope swap: auxiliary parts are destroyed underneath us.
    ctx.groups.clearAll()
    pending.resolve({ token: 'stale', frameName: 'stale' })

    const result = await created
    expect(result.window).toBeUndefined()
    expect(ctx.service.windows).toHaveLength(0)
    expect(ctx.groups.parts).toHaveLength(1)
    expect(ctx.windows.windows).toHaveLength(1)
    expect(ctx.openSpy).not.toHaveBeenCalled()
    expect(ctx.aux.cancelPrepared).toHaveBeenCalled()
  })

  it('does not register a window for a caller-provided part cleared while prepareOpen is pending', async () => {
    const part = ctx.groups.createAuxiliaryPart({ activate: false })
    part.activeGroup.openEditor(new TestInput('/stale-provided'))
    const pending = deferred<PreparedAuxiliaryWindow>()
    ctx.aux.prepareOpen.mockReturnValueOnce(pending.promise)

    const created = ctx.service.createEmptyWindow({ part, activate: false })
    ctx.groups.clearAll()
    pending.resolve({ token: 'stale-provided', frameName: 'stale-provided' })

    const result = await created
    expect(result.window).toBeUndefined()
    expect(ctx.service.windows).toHaveLength(0)
    expect(ctx.groups.parts).toHaveLength(1)
    expect(ctx.windows.windows).toHaveLength(1)
    expect(ctx.openSpy).not.toHaveBeenCalled()
    expect(ctx.aux.cancelPrepared).toHaveBeenCalled()
  })

  it('releases the main document registration when disposed', () => {
    expect(getWorkbenchDocuments()).toContain(ctx.mainDoc)
    ctx.windows.dispose()
    expect(getWorkbenchDocuments()).not.toContain(ctx.mainDoc)
    // afterEach disposes again; Disposable is idempotent.
  })

  it('creates the fallback group only when a move fails', async () => {
    const before = ctx.groups.mainPart.groups.length
    const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
    const input = new TestInput('/plain')
    window.part.activeGroup.openEditor(input)
    ctx.aux.closeEmitter.fire({ token: window.token })
    await expect.poll(() => ctx.service.windows.length).toBe(0)
    expect(ctx.groups.mainPart.groups.length).toBe(before)
  })

  describe('move back to the main window', () => {
    async function moveToAuxWindow(input: TestInput): Promise<IAuxiliaryEditorWindow> {
      const source = ctx.groups.mainPart.activeGroup
      source.openEditor(input)
      const result = await ctx.service.openEditorInNewWindow(input, { mode: 'move', source })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('auxiliary window creation failed')
      return result.window
    }

    it('moves one editor into the main window and brings it forward', async () => {
      const input = new TestInput('/move-back')
      const window = await moveToAuxWindow(input)
      const source = window.part.activeGroup
      expect(ctx.groups.activePart).toBe(window.part)

      expect(ctx.service.moveEditorToMainWindow(input, source)).toBe(true)

      const target = ctx.groups.mainPart.activeGroup
      expect(target.contains(input)).toBe(true)
      expect(source.contains(input)).toBe(false)
      expect(input.isDisposed).toBe(false)
      expect(ctx.groups.activePart).toBe(ctx.groups.mainPart)
      expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(1)
      // An explicit move back is a reveal too: the migrated editor must receive
      // focus instead of the window-activation intent vetoing it.
      expect(target.lastActivationPreservedFocus).toBe(false)
    })

    it('closes the auxiliary window after its last editor leaves', async () => {
      const input = new TestInput('/last-editor')
      const window = await moveToAuxWindow(input)

      expect(ctx.service.moveEditorToMainWindow(input, window.part.activeGroup)).toBe(true)
      await Promise.resolve()
      expect(ctx.aux.requestClose).toHaveBeenCalledWith(window.token)
    })

    it('keeps a non-empty auxiliary window open while the main window comes forward', async () => {
      const first = new TestInput('/first-tab')
      const window = await moveToAuxWindow(first)
      const second = new TestInput('/second-tab')
      window.part.activeGroup.openEditor(second)

      expect(ctx.service.moveEditorToMainWindow(first, window.part.activeGroup)).toBe(true)
      await Promise.resolve()

      expect(ctx.service.windows).toHaveLength(1)
      expect(window.part.activeGroup.contains(second)).toBe(true)
      expect(ctx.aux.requestClose).not.toHaveBeenCalled()
      expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)
    })

    it('skips a locked main group and lands in the most recent unlocked one', async () => {
      const locked = ctx.groups.mainPart.activeGroup
      const unlocked = ctx.groups.addGroup(locked, GroupDirection.Right)
      locked.lock(true)
      const input = new TestInput('/unlock-target')
      const window = await moveToAuxWindow(input)

      expect(ctx.service.moveEditorToMainWindow(input, window.part.activeGroup)).toBe(true)
      expect(locked.contains(input)).toBe(false)
      expect(unlocked.contains(input)).toBe(true)
      expect(ctx.groups.mainPart.activeGroup).toBe(unlocked)
    })

    it('rejects main-window sources, stale sources and disposed editors without focus side effects', async () => {
      const main = ctx.groups.mainPart.activeGroup
      const inMain = new TestInput('/in-main')
      main.openEditor(inMain)
      expect(ctx.service.moveEditorToMainWindow(inMain, main)).toBe(false)

      const input = new TestInput('/stale')
      const window = await moveToAuxWindow(input)
      const other = ctx.groups.mainPart.activeGroup
      expect(ctx.service.moveEditorToMainWindow(input, other)).toBe(false)

      input.dispose()
      expect(ctx.service.moveEditorToMainWindow(input, window.part.activeGroup)).toBe(false)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(0)
    })

    it('reports a silently rejected move without touching focus', async () => {
      const input = new TestInput('/silent-noop')
      const window = await moveToAuxWindow(input)
      const source = window.part.activeGroup
      const moveSpy = vi.spyOn(ctx.groups, 'moveEditor').mockImplementation(() => {})

      expect(ctx.service.moveEditorToMainWindow(input, source)).toBe(false)
      expect(source.contains(input)).toBe(true)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(0)
      expect(ctx.groups.activePart).toBe(window.part)

      moveSpy.mockRestore()
    })

    it('moves a whole group preserving order, sticky and active editor', async () => {
      const first = new TestInput('/group-first')
      const window = await moveToAuxWindow(first)
      const second = new TestInput('/group-second')
      const source = window.part.activeGroup
      source.openEditor(second)
      source.stickEditor(first)
      source.setActive(first)

      expect(ctx.service.moveGroupToMainWindow(source)).toBe(true)

      const target = ctx.groups.mainPart.activeGroup
      expect(target.editors.filter((editor) => editor === first || editor === second)).toEqual([
        first,
        second,
      ])
      expect(target.isSticky(first)).toBe(true)
      expect(target.activeEditor).toBe(first)
      expect(source.count).toBe(0)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(1)
      expect(target.lastActivationPreservedFocus).toBe(false)
      await Promise.resolve()
      expect(ctx.aux.requestClose).toHaveBeenCalledWith(window.token)
    })

    it('drops an emptied split while another auxiliary group keeps the window open', async () => {
      const first = new TestInput('/split-first')
      const window = await moveToAuxWindow(first)
      const source = window.part.activeGroup
      const other = ctx.groups.addGroup(source, GroupDirection.Right)
      const kept = new TestInput('/split-kept')
      other.openEditor(kept)

      expect(ctx.service.moveGroupToMainWindow(source)).toBe(true)
      await Promise.resolve()

      expect(window.part.groups).toEqual([other])
      expect(ctx.service.windows).toHaveLength(1)
      expect(ctx.aux.requestClose).not.toHaveBeenCalled()
      expect(ctx.groups.mainPart.activeGroup.contains(first)).toBe(true)
    })

    it('keeps unmoved editors in the source group when a group move fails midway', async () => {
      const first = new TestInput('/partial-first')
      const window = await moveToAuxWindow(first)
      const second = new TestInput('/partial-second')
      const source = window.part.activeGroup
      source.openEditor(second)

      const original = ctx.groups.moveEditor.bind(ctx.groups)
      let calls = 0
      const moveSpy = vi
        .spyOn(ctx.groups, 'moveEditor')
        .mockImplementation((editor, target, src) => {
          calls++
          if (calls === 2) throw new Error('rejected')
          original(editor, target, src)
        })

      expect(ctx.service.moveGroupToMainWindow(source)).toBe(false)
      expect(first.isDisposed).toBe(false)
      expect(second.isDisposed).toBe(false)
      expect(ctx.groups.mainPart.activeGroup.contains(first)).toBe(true)
      expect(source.contains(second)).toBe(true)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(0)

      moveSpy.mockRestore()
    })

    it('ignores main-window and empty groups', async () => {
      const main = ctx.groups.mainPart.activeGroup
      expect(ctx.service.moveGroupToMainWindow(main)).toBe(false)

      const window = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      expect(ctx.service.moveGroupToMainWindow(window.part.activeGroup)).toBe(false)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(0)
    })
  })

  describe('move/copy into an existing window', () => {
    afterEach(() => EditorViewStateCache._resetForTests())

    async function openAux(input: TestInput): Promise<IAuxiliaryEditorWindow> {
      const source = ctx.groups.mainPart.activeGroup
      source.openEditor(input)
      const result = await ctx.service.openEditorInNewWindow(input, { mode: 'move', source })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error('auxiliary window creation failed')
      return result.window
    }

    function registerCloneableType() {
      return EditorRegistry.registerEditorProvider({
        typeId: TestInput.TYPE_ID,
        componentKey: TestInput.TYPE_ID,
        deserialize: (data) => new TestInput((data as { path: string }).path),
      })
    }

    it('moves one editor into another auxiliary window and brings it forward', async () => {
      const input = new TestInput('/to-window')
      const sourceWindow = await openAux(input)
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      const source = sourceWindow.part.activeGroup
      // The command runs in the source window: the destination is not active,
      // so the transfer really latches the window-activation intent.
      ctx.groups.activatePart(sourceWindow.part, { updateOpenTarget: true })

      expect(ctx.service.openEditorInWindow(input, source, destination.window)).toBe(true)

      expect(destination.part.activeGroup.contains(input)).toBe(true)
      expect(destination.part.activeGroup.activeEditor).toBe(input)
      expect(source.contains(input)).toBe(false)
      expect(ctx.windowFocus.focusedWindows).toContain(destination.window)
      // A transfer is an explicit reveal: the window-activation preserve intent
      // must not survive it, or the moved editor refuses DOM focus until Esc.
      expect(destination.part.activeGroup.lastActivationPreservedFocus).toBe(false)
      await Promise.resolve()
      expect(ctx.aux.requestClose).toHaveBeenCalledWith(sourceWindow.token)
    })

    it('clears the activation intent when the command runs outside the destination window', async () => {
      // The real workflow starts in the source window: the destination is an
      // existing window that is not the active part. Only then does
      // `activatePart(preserveFocus: true)` latch the intent on the transfer.
      const input = new TestInput('/inactive-destination')
      const main = ctx.groups.mainPart.activeGroup
      main.openEditor(input)
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      ctx.groups.activatePart(ctx.groups.mainPart, { updateOpenTarget: true })

      expect(ctx.service.openEditorInWindow(input, main, destination.window)).toBe(true)

      expect(destination.part.activeGroup.activeEditor).toBe(input)
      expect(ctx.groups.activePart).toBe(destination.part)
      expect(destination.part.activeGroup.lastActivationPreservedFocus).toBe(false)
    })

    it('copies one editor into another auxiliary window and keeps the source tab', async () => {
      const registration = registerCloneableType()
      try {
        const input = new TestInput('/copy-to-window')
        const sourceWindow = await openAux(input)
        const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
        const source = sourceWindow.part.activeGroup
        source.stickEditor(input)
        // The command runs in the source window: the destination is not active.
        ctx.groups.activatePart(sourceWindow.part, { updateOpenTarget: true })

        expect(
          ctx.service.openEditorInWindow(input, source, destination.window, { mode: 'copy' }),
        ).toBe(true)

        expect(source.contains(input)).toBe(true)
        const clones = destination.part.activeGroup.editors.filter(
          (candidate) => candidate.resource?.toString() === input.resource?.toString(),
        )
        expect(clones).toHaveLength(1)
        expect(clones[0]).not.toBe(input)
        expect(destination.part.activeGroup.isSticky(clones[0]!)).toBe(true)
        expect(destination.part.activeGroup.lastActivationPreservedFocus).toBe(false)
      } finally {
        registration.dispose()
      }
    })

    it('copies one editor from an auxiliary window back into the main window', async () => {
      const registration = registerCloneableType()
      try {
        const input = new TestInput('/copy-to-main')
        const window = await openAux(input)
        const source = window.part.activeGroup

        expect(
          ctx.service.openEditorInWindow(input, source, ctx.windows.mainWindow, { mode: 'copy' }),
        ).toBe(true)

        expect(source.contains(input)).toBe(true)
        expect(
          ctx.groups.mainPart.activeGroup.editors.some(
            (candidate) =>
              candidate !== input && candidate.resource?.toString() === input.resource.toString(),
          ),
        ).toBe(true)
        expect(ctx.windows.activeWindow).toBe(ctx.windows.mainWindow)
        expect(ctx.windowFocus.focusMainWindowCalls).toBe(1)
        expect(ctx.groups.mainPart.activeGroup.lastActivationPreservedFocus).toBe(false)
      } finally {
        registration.dispose()
      }
    })

    it('reports uncopyable editors without touching the destination', async () => {
      const input = new TestInput('/uncopyable-window')
      const sourceWindow = await openAux(input)
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!

      expect(
        ctx.service.openEditorInWindow(input, sourceWindow.part.activeGroup, destination.window, {
          mode: 'copy',
        }),
      ).toBe(false)
      expect(ctx.notifications.notify).toHaveBeenCalled()
      expect(destination.part.isEmpty).toBe(true)
      expect(sourceWindow.part.activeGroup.contains(input)).toBe(true)
    })

    it('moves a whole group into another auxiliary window preserving order, sticky and active', async () => {
      const first = new TestInput('/window-group-first')
      const sourceWindow = await openAux(first)
      const second = new TestInput('/window-group-second')
      const source = sourceWindow.part.activeGroup
      source.openEditor(second)
      source.stickEditor(first)
      source.setActive(first)
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      // The command runs in the source window: the destination is not active.
      ctx.groups.activatePart(sourceWindow.part, { updateOpenTarget: true })

      expect(ctx.service.openGroupInWindow(source, destination.window)).toBe(true)

      const target = destination.part.activeGroup
      expect(target.editors.filter((editor) => editor === first || editor === second)).toEqual([
        first,
        second,
      ])
      expect(target.isSticky(first)).toBe(true)
      expect(target.activeEditor).toBe(first)
      expect(source.count).toBe(0)
      expect(ctx.windowFocus.focusedWindows).toContain(destination.window)
      expect(target.lastActivationPreservedFocus).toBe(false)
    })

    it('carries cursor/view state into the destination group', async () => {
      const input = new TestInput('/view-state')
      const sourceWindow = await openAux(input)
      const source = sourceWindow.part.activeGroup
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      const uri = input.resource.toString()
      EditorViewStateCache.save(source.id, uri, { kind: 'state' })
      EditorViewStateCache.saveCursor(source.id, uri, { lineNumber: 12, column: 4 })

      expect(ctx.service.openEditorInWindow(input, source, destination.window)).toBe(true)

      const target = destination.part.activeGroup
      expect(EditorViewStateCache.load(target.id, uri)).toEqual({ kind: 'state' })
      expect(EditorViewStateCache.loadCursor(target.id, uri)).toEqual({
        lineNumber: 12,
        column: 4,
      })
    })

    it('copies a whole group into another auxiliary window', async () => {
      const registration = registerCloneableType()
      try {
        const first = new TestInput('/copy-group-first')
        const sourceWindow = await openAux(first)
        const second = new TestInput('/copy-group-second')
        const source = sourceWindow.part.activeGroup
        source.openEditor(second)
        source.stickEditor(first)
        const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
        // The command runs in the source window: the destination is not active.
        ctx.groups.activatePart(sourceWindow.part, { updateOpenTarget: true })

        expect(ctx.service.openGroupInWindow(source, destination.window, { mode: 'copy' })).toBe(
          true,
        )

        const target = destination.part.activeGroup
        const copies = target.editors.filter((editor) => editor !== first && editor !== second)
        expect(copies.map((editor) => editor.resource?.toString())).toEqual([
          first.resource?.toString(),
          second.resource?.toString(),
        ])
        expect(target.isSticky(copies[0]!)).toBe(true)
        expect(target.activeEditor).toBe(copies[1])
        expect(source.contains(first)).toBe(true)
        expect(source.contains(second)).toBe(true)
        expect(target.lastActivationPreservedFocus).toBe(false)
      } finally {
        registration.dispose()
      }
    })

    it('moves an editor back into the main window through the shared API', async () => {
      const input = new TestInput('/api-to-main')
      const window = await openAux(input)
      const source = window.part.activeGroup

      expect(ctx.service.openEditorInWindow(input, source, ctx.windows.mainWindow)).toBe(true)

      expect(ctx.groups.mainPart.activeGroup.contains(input)).toBe(true)
      expect(source.contains(input)).toBe(false)
      expect(ctx.windowFocus.focusMainWindowCalls).toBe(1)
      expect(ctx.groups.mainPart.activeGroup.lastActivationPreservedFocus).toBe(false)
    })

    it('keeps the destination view state when the editor is already open there', async () => {
      const registration = registerCloneableType()
      try {
        const input = new TestInput('/already-open')
        const mainGroup = ctx.groups.mainPart.activeGroup
        mainGroup.openEditor(input)
        const result = await ctx.service.openEditorInNewWindow(input, {
          mode: 'copy',
          source: mainGroup,
        })
        expect(result.ok).toBe(true)
        if (!result.ok) throw new Error('auxiliary window creation failed')
        const source = result.window.part.activeGroup
        const sourceEditor = source.activeEditor!
        expect(sourceEditor).not.toBe(input)
        const uri = input.resource.toString()
        EditorViewStateCache.saveCursor(mainGroup.id, uri, { lineNumber: 99, column: 1 })
        EditorViewStateCache.saveCursor(source.id, uri, { lineNumber: 12, column: 4 })

        expect(ctx.service.openEditorInWindow(sourceEditor, source, ctx.windows.mainWindow)).toBe(
          true,
        )

        // Same id → destination instance wins; its cursor must not be replaced
        // by the position the source window was showing.
        expect(EditorViewStateCache.loadCursor(mainGroup.id, uri)).toEqual({
          lineNumber: 99,
          column: 1,
        })
      } finally {
        registration.dispose()
      }
    })

    it('rejects a destination that closed before the transfer ran', async () => {
      const input = new TestInput('/destination-closed')
      const sourceWindow = await openAux(input)
      const destination = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      expect(await ctx.service.closeWindow(destination)).toBe(true)
      const activePartBefore = ctx.groups.activePart
      const focusedBefore = ctx.windowFocus.focusedWindows.length

      expect(
        ctx.service.openEditorInWindow(input, sourceWindow.part.activeGroup, destination.window),
      ).toBe(false)
      expect(sourceWindow.part.activeGroup.contains(input)).toBe(true)
      expect(ctx.groups.activePart).toBe(activePartBefore)
      expect(ctx.windowFocus.focusedWindows).toHaveLength(focusedBefore)
    })

    it('rejects same-window targets, stale sources and disposed editors without focus side effects', async () => {
      const input = new TestInput('/reject-window')
      const window = await openAux(input)
      const source = window.part.activeGroup
      const focusedBefore = ctx.windowFocus.focusedWindows.length

      expect(ctx.service.openEditorInWindow(input, source, window.window)).toBe(false)
      expect(
        ctx.service.openEditorInWindow(input, ctx.groups.mainPart.activeGroup, window.window),
      ).toBe(false)

      input.dispose()
      expect(ctx.service.openEditorInWindow(input, source, ctx.windows.mainWindow)).toBe(false)
      expect(ctx.windowFocus.focusedWindows).toHaveLength(focusedBefore)
      expect(ctx.groups.activePart).toBe(window.part)
    })
  })

  describe('reuse existing auxiliary window', () => {
    afterEach(() => EditorViewStateCache._resetForTests())

    async function openAux(
      input: TestInput,
      reuseExisting = true,
    ): Promise<IAuxiliaryEditorWindow> {
      const result = await ctx.service.openEditorInNewWindow(input, { reuseExisting })
      if (!result.ok) throw new Error('auxiliary window creation failed')
      return result.window
    }

    it('opens a second Alt gesture as a new tab in the same window', async () => {
      const first = new TestInput('/reuse-first')
      const firstWindow = await openAux(first)
      const second = new TestInput('/reuse-second')

      const result = await ctx.service.openEditorInNewWindow(second, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(ctx.aux.prepareOpen).toHaveBeenCalledTimes(1)
      expect(ctx.service.windows).toHaveLength(1)
      expect(result.window.token).toBe(firstWindow.token)
      const target = result.group ?? result.window.part.activeGroup
      expect(target.contains(first)).toBe(true)
      expect(target.contains(second)).toBe(true)
      expect(target.activeEditor).toBe(second)
      expect(ctx.windowFocus.focusedWindows).toContain(firstWindow.window)
    })

    it('focuses the newly opened editor after reusing a window from another one', async () => {
      const first = new TestInput('/reuse-focus-first')
      const firstWindow = await openAux(first)
      // Return to the main window, then Alt-open another file: the auxiliary
      // part is the open target but main is the focused part.
      ctx.windows.noteKeyboardOwner(ctx.windows.mainWindow.document)
      const second = new TestInput('/reuse-focus-second')

      const result = await ctx.service.openEditorInNewWindow(second, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      const target = result.group ?? result.window.part.activeGroup
      expect(result.window.token).toBe(firstWindow.token)
      expect(target.activeEditor).toBe(second)
      expect(ctx.groups.activePart).toBe(result.window.part)
      // A reused-window open is an explicit reveal: the preserve-focus intent
      // must be cleared or the late-mounted editor refuses DOM focus.
      expect(target.lastActivationPreservedFocus).toBe(false)
    })

    it('focuses the window already showing an exact open instance instead of moving it', async () => {
      const input = new TestInput('/reuse-exact')
      const window = await openAux(input)
      const source = window.part.activeGroup
      ctx.windows.noteKeyboardOwner(ctx.windows.mainWindow.document)
      const focusCount = ctx.windowFocus.focusedWindows.length

      const result = await ctx.service.openEditorInNewWindow(input, {
        mode: 'move',
        source,
        reuseExisting: true,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(ctx.aux.prepareOpen).toHaveBeenCalledTimes(1)
      expect(result.window.token).toBe(window.token)
      expect(source.contains(input)).toBe(true)
      expect(ctx.windowFocus.focusedWindows).toContain(window.window)
      expect(ctx.windowFocus.focusedWindows.length).toBe(focusCount + 1)
    })

    it('upgrades an existing tab when a fresh input shares its id', async () => {
      const original = new TestInput('/reuse-by-id')
      const window = await openAux(original)
      const fresh = new TestInput('/reuse-by-id')

      const result = await ctx.service.openEditorInNewWindow(fresh, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(ctx.aux.prepareOpen).toHaveBeenCalledTimes(1)
      expect(ctx.service.windows).toHaveLength(1)
      expect(result.window.token).toBe(window.token)
      expect(result.editor).toBe(original)
      expect(window.part.activeGroup.editors).toHaveLength(1)
    })

    it('prefers the window showing the target over the most recently focused one', async () => {
      const first = new TestInput('/prefer-target-first')
      const firstWindow = await openAux(first)
      const second = new TestInput('/prefer-target-second')
      const secondWindow = await openAux(second, false)
      const fresh = new TestInput('/prefer-target-first')
      const result = await ctx.service.openEditorInNewWindow(fresh, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.window.token).toBe(firstWindow.token)
      expect(ctx.service.windows).toHaveLength(2)
      expect(ctx.windowFocus.focusedWindows).toContain(firstWindow.window)
      expect(secondWindow.part.activeGroup.activeEditor).toBe(second)
    })

    it('falls back to the most recently focused window after returning to main', async () => {
      const first = new TestInput('/mru-first')
      const firstWindow = await openAux(first)
      const second = new TestInput('/mru-second')
      await openAux(second, false)
      ctx.windows.noteKeyboardOwner(firstWindow.window.document)
      ctx.windows.noteKeyboardOwner(ctx.windows.mainWindow.document)
      const third = new TestInput('/mru-third')

      const result = await ctx.service.openEditorInNewWindow(third, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.window.token).toBe(firstWindow.token)
      expect(firstWindow.part.activeGroup.contains(third)).toBe(true)
      expect(ctx.windowFocus.focusedWindows).toContain(firstWindow.window)
    })

    it('falls back to the newest live window without any focus history', async () => {
      const firstWindow = (
        await ctx.service.createEmptyWindow({ activate: false, explicitEmpty: true })
      ).window!
      const secondWindow = (
        await ctx.service.createEmptyWindow({ activate: false, explicitEmpty: true })
      ).window!
      const input = new TestInput('/no-history')

      const result = await ctx.service.openEditorInNewWindow(input, {
        reuseExisting: true,
        activate: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.window.token).toBe(secondWindow.token)
      expect(secondWindow.part.activeGroup.contains(input)).toBe(true)
      expect(firstWindow.part.isEmpty).toBe(true)
    })

    it('keeps the reused window and its tabs when a copy cannot be cloned', async () => {
      const existing = new TestInput('/reuse-uncopyable-kept')
      const window = await openAux(existing)
      const mainGroup = ctx.groups.mainPart.activeGroup
      const uncopyable = new TestInput('/reuse-uncopyable-source')
      mainGroup.openEditor(uncopyable)

      const result = await ctx.service.openEditorInNewWindow(uncopyable, {
        mode: 'copy',
        source: mainGroup,
        reuseExisting: true,
      })

      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.reason).toBe('uncopyable')
      expect(ctx.service.windows).toHaveLength(1)
      expect(window.part.activeGroup.contains(existing)).toBe(true)
      expect(mainGroup.contains(uncopyable)).toBe(true)
      expect(ctx.notifications.notify).toHaveBeenCalled()
    })

    it('does not activate the reused window with activate:false', async () => {
      const first = new TestInput('/reuse-inactive-first')
      const window = await openAux(first)
      const focusedBefore = ctx.windowFocus.focusedWindows.length
      const ownerBefore = ctx.windows.activeWindow
      const second = new TestInput('/reuse-inactive-second')

      const result = await ctx.service.openEditorInNewWindow(second, {
        reuseExisting: true,
        activate: false,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(window.part.activeGroup.contains(second)).toBe(true)
      expect(window.part.activeGroup.activeEditor).toBe(first)
      expect(ctx.windowFocus.focusedWindows).toHaveLength(focusedBefore)
      expect(ctx.windows.activeWindow).toBe(ownerBefore)
      expect(result.group).toBe(window.part.activeGroup)
    })

    it('reuses an explicit empty window and clears its linger flag', async () => {
      const empty = (await ctx.service.createEmptyWindow({ explicitEmpty: true })).window!
      const input = new TestInput('/reuse-empty')

      const result = await ctx.service.openEditorInNewWindow(input, { reuseExisting: true })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.window.token).toBe(empty.token)
      expect(result.window.explicitEmpty).toBe(false)
      expect(empty.part.activeGroup.contains(input)).toBe(true)
    })

    it('still creates a new window for drag-out when one is already open', async () => {
      const first = new TestInput('/drag-out-first')
      await openAux(first)
      const mainGroup = ctx.groups.mainPart.activeGroup
      const dragged = new TestInput('/drag-out-second')
      mainGroup.openEditor(dragged)

      expect(await ctx.service.moveEditorToNewWindow(dragged, mainGroup)).toBe(true)
      expect(ctx.aux.prepareOpen).toHaveBeenCalledTimes(2)
      expect(ctx.service.windows).toHaveLength(2)
    })

    it('copies into the reused window and keeps the source tab', async () => {
      const registration = EditorRegistry.registerEditorProvider({
        typeId: TestInput.TYPE_ID,
        componentKey: TestInput.TYPE_ID,
        deserialize: (data) => new TestInput((data as { path: string }).path),
      })
      try {
        const anchor = new TestInput('/reuse-copy-anchor')
        const window = await openAux(anchor)
        const mainGroup = ctx.groups.mainPart.activeGroup
        const source = new TestInput('/reuse-copy-source')
        mainGroup.openEditor(source)

        const result = await ctx.service.openEditorInNewWindow(source, {
          mode: 'copy',
          source: mainGroup,
          reuseExisting: true,
        })

        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.window.token).toBe(window.token)
        expect(mainGroup.contains(source)).toBe(true)
        const copied = result.editor
        expect(copied).not.toBe(source)
        expect(window.part.activeGroup.contains(copied)).toBe(true)
        expect(window.part.activeGroup.contains(anchor)).toBe(true)
        expect(ctx.aux.prepareOpen).toHaveBeenCalledTimes(1)
      } finally {
        registration.dispose()
      }
    })
  })
})
