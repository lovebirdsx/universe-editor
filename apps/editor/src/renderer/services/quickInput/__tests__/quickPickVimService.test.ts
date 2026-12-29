/*---------------------------------------------------------------------------------------------
 *  Tests for QuickPickVimService — inclusion matrix, per-session surface
 *  lifecycle, mode projection onto the panel handle and action forwarding.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Emitter } from '@universe-editor/platform'
import {
  __getVimSurfaceCountForTests,
  __resetVimSurfacesForTests,
  getActiveVimSurface,
} from '@universe-editor/workbench-ui'
import type { QuickPickState, VimSurfaceKind, VimSurfaceMode } from '@universe-editor/workbench-ui'
import type { IVimActiveSurface } from '../../vim/vimModeService.js'
import { quickPickVimKeymap } from '../../vim/vimSurfaceKeymaps.js'
import { QuickPickVimService } from '../quickPickVimService.js'

interface ModeChangeEvent {
  readonly surfaceKey: string
  readonly mode: VimSurfaceMode
}

class FakeVim {
  enabled: boolean
  listsEnabled: boolean
  modes = new Map<string, VimSurfaceMode>()
  active: IVimActiveSurface | undefined
  get activeSurface(): IVimActiveSurface | undefined {
    return this.active
  }
  readonly activateCalls: (IVimActiveSurface | undefined)[] = []
  readonly forgetCalls: string[] = []
  private readonly modeEmitter = new Emitter<ModeChangeEvent>()
  private readonly activeEmitter = new Emitter<IVimActiveSurface | undefined>()
  readonly onDidChangeMode = this.modeEmitter.event
  readonly onDidChangeActiveSurface = this.activeEmitter.event

  constructor(enabled = true, listsEnabled = true) {
    this.enabled = enabled
    this.listsEnabled = listsEnabled
  }

  getEnabled(): boolean {
    return this.enabled
  }

  isSurfaceEnabled(kind: VimSurfaceKind): boolean {
    return kind === 'quickPick' ? this.listsEnabled : true
  }

  getMode(surfaceKey: string, defaultMode: VimSurfaceMode): VimSurfaceMode {
    return this.modes.get(surfaceKey) ?? defaultMode
  }

  setMode(surfaceKey: string, mode: VimSurfaceMode): void {
    if (this.modes.get(surfaceKey) === mode) return
    this.modes.set(surfaceKey, mode)
    this.modeEmitter.fire({ surfaceKey, mode })
  }

  forgetSurface(surfaceKey: string): void {
    this.forgetCalls.push(surfaceKey)
    this.modes.delete(surfaceKey)
  }

  activateSurface(surface: IVimActiveSurface | undefined): void {
    this.activateCalls.push(surface)
    const same =
      this.active?.surfaceKey === surface?.surfaceKey &&
      this.active?.kind === surface?.kind &&
      this.active?.id === surface?.id &&
      this.active?.coordinatorManagesInputMethod === surface?.coordinatorManagesInputMethod
    if (same) {
      this.active = surface
      return
    }
    this.active = surface
    this.activeEmitter.fire(surface)
  }
}

interface FakeHandleOptions {
  selectableCount?: number
  pageSize?: number
}

function createHandle(options: FakeHandleOptions = {}) {
  const element = {
    nodeType: 1,
    tagName: 'DIV',
    isContentEditable: false,
    parentElement: null,
    contains: () => true,
  } as unknown as HTMLElement
  const handle = {
    setNavigating: vi.fn(),
    isNavigating: vi.fn(() => false),
    getElement: vi.fn(() => element),
    getSelectableCount: vi.fn(() => options.selectableCount ?? 10),
    getActiveIndex: vi.fn(() => 0),
    setActiveIndex: vi.fn(),
    getPageSize: vi.fn(() => options.pageSize ?? 5),
    moveActive: vi.fn(),
    focusInput: vi.fn(),
    accept: vi.fn(),
    close: vi.fn(),
  }
  return { handle, element }
}

interface HarnessOptions {
  enabled?: boolean
  listsEnabled?: boolean
  previous?: IVimActiveSurface
  config?: Record<string, unknown>
}

type PickPatch = Partial<QuickPickState> & { itemNavigation?: boolean }

const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
  __resetVimSurfacesForTests()
})

function createHarness(options: HarnessOptions = {}) {
  const state = {
    current: null as QuickPickState | null,
    sessionId: 0,
    document: { defaultView: {}, activeElement: null } as unknown as Document,
  }
  const stateEmitter = new Emitter<QuickPickState | null>()
  const configEmitter = new Emitter<{ affectsConfiguration(key: string): boolean }>()
  const quickInput = {
    get currentState() {
      return state.current
    },
    get currentSessionId() {
      return state.sessionId
    },
    get currentDocument() {
      return state.document
    },
    onDidChangeState: stateEmitter.event,
  }
  const configValues: Record<string, unknown> = { ...(options.config ?? {}) }
  const config = {
    get<T>(key: string): T | undefined {
      return configValues[key] as T | undefined
    },
    onDidChangeConfiguration: configEmitter.event,
  }
  const vim = new FakeVim(options.enabled ?? true, options.listsEnabled ?? true)
  if (options.previous !== undefined) vim.active = options.previous
  const service = new QuickPickVimService(quickInput as never, vim as never, config as never)
  const browsing: boolean[] = []
  const active: boolean[] = []
  const sub = service.onDidChangeBrowsing((value) => browsing.push(value))
  const activeSub = service.onDidChangeActive((value) => active.push(value))
  cleanups.push(() => {
    sub.dispose()
    activeSub.dispose()
    service.dispose()
    stateEmitter.dispose()
    configEmitter.dispose()
  })

  const fire = (next: QuickPickState | null): void => {
    state.current = next
    stateEmitter.fire(next)
  }
  const openPick = (patch: PickPatch = {}): void => {
    state.sessionId++
    fire({ type: 'pick', ...patch })
  }
  const openInput = (patch: PickPatch = {}): void => {
    state.sessionId++
    fire({ type: 'input', ...patch })
  }
  const update = (patch: PickPatch): void => {
    if (state.current === null) throw new Error('no open picker')
    fire({ ...state.current, ...patch })
  }
  const hide = (): void => fire(null)
  const fireConfig = (...keys: string[]): void => {
    configEmitter.fire({ affectsConfiguration: (key) => keys.includes(key) })
  }
  const setConfig = (key: string, value: unknown): void => {
    configValues[key] = value
    fireConfig(key)
  }
  const attach = (
    sessionId: number,
    handle: ReturnType<typeof createHandle>['handle'] | null,
    element?: HTMLElement,
  ): void => {
    if (element !== undefined) {
      ;(state.document as unknown as { activeElement: unknown }).activeElement = element
    }
    service.attachPanel(sessionId, handle as never)
  }

  return {
    service,
    vim,
    config,
    browsing,
    active,
    state,
    openPick,
    openInput,
    update,
    hide,
    fireConfig,
    setConfig,
    attach,
  }
}

const EDITOR_SURFACE: IVimActiveSurface = {
  surfaceKey: 'editor:1:1',
  kind: 'editor',
  id: 'editor:1:1',
  defaultMode: 'normal',
}

describe('QuickPickVimService — inclusion', () => {
  it('includes a filtering pick and activates its surface before any panel handle mounts', () => {
    const h = createHarness()
    h.openPick()

    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
    expect(h.vim.active?.kind).toBe('quickPick')
    expect(h.vim.active?.id).toBe('quickPick:1')
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(h.vim.active?.coordinatorManagesInputMethod).toBe(false)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(1)
  })

  it('includes multi-select pickers', () => {
    const h = createHarness()
    h.openPick({ canSelectMany: true, selectedItems: [] })

    expect(h.service.isActive()).toBe(true)
  })

  it('excludes input boxes', () => {
    const h = createHarness()
    h.openInput()

    expect(h.service.isActive()).toBe(false)
    expect(h.vim.active).toBeUndefined()
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)
  })

  it('excludes externally filtered pickers', () => {
    const h = createHarness()
    h.openPick({ filterExternally: true })

    expect(h.service.isActive()).toBe(false)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)
  })

  it('includes externally filtered pickers that opt into item navigation', () => {
    const h = createHarness()
    h.openPick({ filterExternally: true, itemNavigation: true })

    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(1)
  })

  it('starts managing an externally filtered picker once it declares itemNavigation', () => {
    const h = createHarness()
    h.openPick({ filterExternally: true })
    expect(h.service.isActive()).toBe(false)

    h.update({ itemNavigation: true })
    expect(h.service.isActive()).toBe(true)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
  })

  it('excludes input boxes and quickNavigate pickers even with itemNavigation', () => {
    const h = createHarness()
    h.openInput({ itemNavigation: true })
    expect(h.service.isActive()).toBe(false)

    h.openPick({ quickNavigate: { modifier: 'alt' } as never, itemNavigation: true })
    expect(h.service.isActive()).toBe(false)
  })

  it('excludes quickNavigate pickers even after the panel unlocks', () => {
    const h = createHarness()
    h.openPick({ quickNavigate: { modifier: 'alt' } as never })
    expect(h.service.isActive()).toBe(false)

    // Unlocking is panel-local state; the state still carries quickNavigate.
    h.update({ items: [{ id: 'a', label: 'A' }], quickNavigate: { modifier: 'alt' } as never })
    expect(h.service.isActive()).toBe(false)
  })

  it('excludes when vim.enabled is off and includes on the same open picker once enabled', () => {
    const h = createHarness({ enabled: false })
    h.openPick()
    expect(h.service.isActive()).toBe(false)

    h.vim.enabled = true
    h.fireConfig('vim.enabled')
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
  })

  it('follows vim.surfaces.lists for vim.isSurfaceEnabled("quickPick")', () => {
    const h = createHarness({ listsEnabled: false })
    h.openPick()
    expect(h.service.isActive()).toBe(false)

    h.vim.listsEnabled = true
    h.fireConfig('vim.surfaces.lists')
    expect(h.service.isActive()).toBe(true)

    h.vim.listsEnabled = false
    h.fireConfig('vim.surfaces.lists')
    expect(h.service.isActive()).toBe(false)
  })

  it('ends an active session when the state becomes excluded mid-session', () => {
    const h = createHarness()
    const previous = EDITOR_SURFACE
    h.vim.active = previous
    h.openPick()
    expect(h.service.isActive()).toBe(true)

    h.update({ filterExternally: true })
    expect(h.service.isActive()).toBe(false)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)
    expect(h.vim.forgetCalls).toContain('quickPick:1')
    expect(h.vim.active).toBe(previous)
  })

  it('reports eligibility synchronously and fires active flips on open, close and config changes', () => {
    const h = createHarness()
    expect(h.service.isEnabledFor({ type: 'input' })).toBe(false)
    expect(h.service.isEnabledFor({ type: 'pick', filterExternally: true })).toBe(false)
    expect(
      h.service.isEnabledFor({ type: 'pick', filterExternally: true, itemNavigation: true }),
    ).toBe(true)
    expect(
      h.service.isEnabledFor({ type: 'pick', quickNavigate: { modifier: 'alt' } as never }),
    ).toBe(false)
    expect(h.service.isEnabledFor({ type: 'pick' })).toBe(true)
    expect(h.service.isEnabledFor(null)).toBe(false)
    expect(h.active).toEqual([])

    h.openPick()
    expect(h.active).toEqual([true])

    h.vim.enabled = false
    h.fireConfig('vim.enabled')
    expect(h.active).toEqual([true, false])
    h.vim.enabled = true
    h.fireConfig('vim.enabled')
    expect(h.active).toEqual([true, false, true])

    h.hide()
    expect(h.active).toEqual([true, false, true, false])
  })
})

describe('QuickPickVimService — session lifecycle', () => {
  it('resets a new session to filter mode and keeps same-session item updates intact', () => {
    const h = createHarness()
    h.openPick()
    h.vim.setMode('quickPick:1', 'normal')
    expect(h.service.isBrowsing()).toBe(true)

    h.update({ items: [{ id: 'a', label: 'A' }], placeholder: 'async' })
    expect(h.service.isBrowsing()).toBe(true)
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('normal')

    h.hide()
    h.openPick()
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:2')
    expect(h.vim.getMode('quickPick:2', 'insert')).toBe('insert')
    expect(h.browsing.at(-1)).toBe(false)
  })

  it('restores the previous active surface and forgets the surface on close', () => {
    const h = createHarness()
    h.vim.active = EDITOR_SURFACE
    h.openPick()
    const { handle } = createHandle()
    h.attach(1, handle)
    h.vim.setMode('quickPick:1', 'normal')
    expect(h.service.isBrowsing()).toBe(true)

    h.hide()
    expect(h.service.isActive()).toBe(false)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.browsing).toEqual([true, false])
    expect(handle.setNavigating).toHaveBeenLastCalledWith(false)
    expect(h.vim.forgetCalls).toContain('quickPick:1')
    expect(h.vim.active).toBe(EDITOR_SURFACE)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)
  })

  it('tears down the old session when a new picker replaces it', () => {
    const h = createHarness()
    h.vim.active = EDITOR_SURFACE
    h.openPick()
    const oldHandle = createHandle()
    h.attach(1, oldHandle.handle)
    h.vim.setMode('quickPick:1', 'normal')

    h.openPick() // quick input emits null then a new pick; modelled as a new session id
    expect(h.vim.forgetCalls).toContain('quickPick:1')
    expect(h.vim.active?.surfaceKey).toBe('quickPick:2')
    expect(h.service.isBrowsing()).toBe(false)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(1)
  })

  it('re-includes as a fresh filter session when config is toggled off then on while open', () => {
    const h = createHarness()
    h.vim.active = EDITOR_SURFACE
    h.openPick()
    const { handle, element } = createHandle()
    h.attach(1, handle, element)
    h.vim.setMode('quickPick:1', 'normal')
    expect(h.service.isBrowsing()).toBe(true)

    h.vim.enabled = false
    h.fireConfig('vim.enabled')
    expect(h.service.isActive()).toBe(false)
    expect(h.service.isBrowsing()).toBe(false)
    expect(handle.setNavigating).toHaveBeenLastCalledWith(false)
    expect(h.vim.active).toBe(EDITOR_SURFACE)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)

    h.vim.enabled = true
    h.fireConfig('vim.enabled')
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('insert')
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(1)
    const active = getActiveVimSurface(h.state.document)
    expect(active?.surfaceKey).toBe('quickPick:1')
    expect(active?.surface.actions.move).toBeTypeOf('function')
    expect(active?.surface.keymap).toBe(quickPickVimKeymap)
  })

  it('disposes the surface and restores the previous surface when the service is disposed', () => {
    const h = createHarness()
    h.vim.active = EDITOR_SURFACE
    h.openPick()
    expect(h.service.isActive()).toBe(true)

    h.service.dispose()
    expect(h.service.isActive()).toBe(false)
    expect(h.vim.active).toBe(EDITOR_SURFACE)
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(0)
  })
})

describe('QuickPickVimService — handle attach and mode projection', () => {
  it('projects matching mode changes onto the attached handle and fires browsing flips', () => {
    const h = createHarness()
    h.openPick()
    const { handle } = createHandle()
    h.attach(1, handle)

    h.vim.setMode('quickPick:1', 'normal')
    expect(handle.setNavigating).toHaveBeenLastCalledWith(true)
    expect(h.service.isBrowsing()).toBe(true)
    expect(h.browsing).toEqual([true])

    h.vim.setMode('quickPick:1', 'insert')
    expect(handle.setNavigating).toHaveBeenLastCalledWith(false)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.browsing).toEqual([true, false])
  })

  it('ignores mode changes for other surfaces', () => {
    const h = createHarness()
    h.openPick()
    const { handle } = createHandle()
    h.attach(1, handle)
    handle.setNavigating.mockClear()

    h.vim.setMode('editor:1:1', 'insert')
    expect(handle.setNavigating).not.toHaveBeenCalled()
    expect(h.service.isBrowsing()).toBe(false)
  })

  it('applies the current mode immediately when the handle attaches late', () => {
    const h = createHarness()
    h.openPick()
    h.vim.setMode('quickPick:1', 'normal')

    const { handle } = createHandle()
    h.attach(1, handle)
    expect(handle.setNavigating).toHaveBeenCalledWith(true)
  })

  it('ignores attachPanel calls for a different session', () => {
    const h = createHarness()
    h.openPick()
    const { handle, element } = createHandle()
    h.attach(99, handle, element)

    expect(handle.setNavigating).not.toHaveBeenCalled()
    // Lazy getElement stays empty, so the surface cannot claim focus.
    expect(getActiveVimSurface(h.state.document)).toBeUndefined()

    h.attach(1, handle, element)
    expect(getActiveVimSurface(h.state.document)?.surfaceKey).toBe('quickPick:1')
  })

  it('clears only the matching session handle when the panel unmounts', () => {
    const h = createHarness()
    h.openPick()
    const { handle, element } = createHandle()
    h.attach(1, handle, element)
    expect(getActiveVimSurface(h.state.document)?.surfaceKey).toBe('quickPick:1')

    h.attach(99, null as never, element)
    expect(getActiveVimSurface(h.state.document)?.surfaceKey).toBe('quickPick:1')

    h.attach(1, null, element)
    expect(h.service.isActive()).toBe(true)
    expect(getActiveVimSurface(h.state.document)).toBeUndefined()
  })

  it('re-activates the picker surface if another surface steals the active slot', () => {
    const h = createHarness()
    h.openPick()
    h.vim.activateSurface({
      surfaceKey: 'editor:1:1',
      kind: 'editor',
      id: 'editor:1:1',
      defaultMode: 'normal',
    })
    expect(h.vim.active?.surfaceKey).toBe('quickPick:1')
  })
})

describe('QuickPickVimService — start mode', () => {
  it('defaults to filter (insert) start', () => {
    const h = createHarness()
    h.openPick()

    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('insert')
  })

  it('starts in browse (normal) when configured, including browsing flags and handle state', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'browse' } })
    const observedBrowsing: boolean[] = []
    const sub = h.service.onDidChangeBrowsing(() => {
      observedBrowsing.push(h.service.isBrowsing())
    })
    h.openPick()

    expect(h.service.isBrowsing()).toBe(true)
    expect(h.browsing).toEqual([true])
    expect(observedBrowsing).toEqual([true])
    expect(h.vim.active?.defaultMode).toBe('normal')
    expect(h.vim.modes.has('quickPick:1')).toBe(false)
    expect(h.vim.getMode('quickPick:1', h.vim.active!.defaultMode)).toBe('normal')
    expect(__getVimSurfaceCountForTests(h.state.document)).toBe(1)

    const { handle, element } = createHandle()
    h.attach(1, handle, element)
    expect(handle.setNavigating).toHaveBeenCalledWith(true)
    expect(getActiveVimSurface(h.state.document)?.surface.defaultMode).toBe('normal')
    sub.dispose()
  })

  it('applies browse start to a handle that is already attached when the session restarts', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'browse' } })
    h.openPick()
    const { handle } = createHandle()
    h.attach(1, handle)
    handle.setNavigating.mockClear()

    h.vim.enabled = false
    h.fireConfig('vim.enabled')
    expect(h.service.isActive()).toBe(false)
    handle.setNavigating.mockClear()

    h.vim.enabled = true
    h.fireConfig('vim.enabled')
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(true)
    expect(handle.setNavigating).toHaveBeenCalledWith(true)
  })

  it('follows last mode and falls back to filter when there is no memory', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'last' } })
    h.openPick()

    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('insert')
  })

  it('remembers browse across sessions when startMode is last', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'last' } })
    h.openPick()
    h.vim.setMode('quickPick:1', 'normal')
    expect(h.service.isBrowsing()).toBe(true)
    h.hide()

    h.openPick()
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(true)
    expect(h.vim.active?.surfaceKey).toBe('quickPick:2')
    expect(h.vim.active?.defaultMode).toBe('normal')
    expect(h.vim.modes.has('quickPick:2')).toBe(false)
  })

  it('remembers returning to insert within a session for the next last start', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'last' } })
    h.openPick()
    h.vim.setMode('quickPick:1', 'normal')
    h.vim.setMode('quickPick:1', 'insert')
    expect(h.service.isBrowsing()).toBe(false)
    h.hide()

    h.openPick()
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.defaultMode).toBe('insert')
  })

  it('records the opening mode for future last starts', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'browse' } })
    h.openPick()
    expect(h.service.isBrowsing()).toBe(true)
    h.hide()

    h.setConfig('vim.quickPick.startMode', 'last')
    h.openPick()
    expect(h.service.isBrowsing()).toBe(true)
    expect(h.vim.active?.defaultMode).toBe('normal')
  })

  it('applies a mid-session startMode change only to the next session', () => {
    const h = createHarness()
    h.openPick()
    expect(h.service.isBrowsing()).toBe(false)

    h.setConfig('vim.quickPick.startMode', 'browse')
    expect(h.service.isActive()).toBe(true)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.defaultMode).toBe('insert')
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('insert')

    h.hide()
    h.openPick()
    expect(h.service.isBrowsing()).toBe(true)
    expect(h.vim.active?.defaultMode).toBe('normal')
  })

  it('falls back to filter for an invalid startMode value', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'bogus' } })
    h.openPick()

    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active?.defaultMode).toBe('insert')
  })

  it('leaves input boxes and quickNavigate pickers unaffected by browse start', () => {
    const h = createHarness({ config: { 'vim.quickPick.startMode': 'browse' } })
    h.openInput()
    expect(h.service.isActive()).toBe(false)
    expect(h.service.isBrowsing()).toBe(false)
    expect(h.vim.active).toBeUndefined()

    h.openPick({ quickNavigate: { modifier: 'alt' } as never })
    expect(h.service.isActive()).toBe(false)
    expect(h.service.isBrowsing()).toBe(false)
  })
})

describe('QuickPickVimService — surface actions', () => {
  function setup() {
    const h = createHarness()
    h.openPick()
    const { handle, element } = createHandle({ selectableCount: 10, pageSize: 5 })
    h.attach(1, handle, element)
    const active = getActiveVimSurface(h.state.document)
    expect(active).toBeDefined()
    return { h, handle, actions: active!.surface.actions, surface: active! }
  }

  it('forwards move / first / last / page with count semantics', () => {
    const { handle, actions } = setup()

    actions.move?.('down', 2)
    expect(handle.moveActive).toHaveBeenLastCalledWith(2)
    actions.move?.('up', 3)
    expect(handle.moveActive).toHaveBeenLastCalledWith(-3)
    handle.moveActive.mockClear()
    actions.move?.('left', 1)
    actions.move?.('right', 1)
    expect(handle.moveActive).not.toHaveBeenCalled()

    actions.first?.(0)
    expect(handle.setActiveIndex).toHaveBeenLastCalledWith(0)
    actions.first?.(3)
    expect(handle.setActiveIndex).toHaveBeenLastCalledWith(2)

    actions.last?.(0)
    expect(handle.setActiveIndex).toHaveBeenLastCalledWith(9)
    actions.last?.(4)
    expect(handle.setActiveIndex).toHaveBeenLastCalledWith(3)
    handle.getSelectableCount.mockReturnValue(0)
    actions.last?.(0)
    expect(handle.setActiveIndex).toHaveBeenLastCalledWith(0)

    handle.moveActive.mockClear()
    actions.page?.('down', 2)
    expect(handle.moveActive).toHaveBeenLastCalledWith(10)
    actions.page?.('up', 1)
    expect(handle.moveActive).toHaveBeenLastCalledWith(-5)
  })

  it('forwards activate to handle.accept', () => {
    const { handle, actions } = setup()
    actions.activate?.(1, false)
    expect(handle.accept).toHaveBeenCalledTimes(1)
  })

  it('find returns to insert (filter) mode and clears browsing', () => {
    const { h, handle, actions } = setup()
    h.vim.setMode('quickPick:1', 'normal')
    expect(h.service.isBrowsing()).toBe(true)

    actions.find?.()
    expect(h.vim.getMode('quickPick:1', 'insert')).toBe('insert')
    expect(handle.setNavigating).toHaveBeenLastCalledWith(false)
    expect(h.service.isBrowsing()).toBe(false)
  })
})
