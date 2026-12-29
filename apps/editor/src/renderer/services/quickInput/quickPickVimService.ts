/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Turns a filtering Quick Pick into a two-state Vim surface while Vim is on:
 *  `filter` is the default insert mode (type to filter) and `browse` is normal
 *  mode (the input box is read-only and j/k/gg/G navigate the rows). Mode memory
 *  lives in IVimModeService under `quickPick:<sessionId>`; the presentational
 *  panel exposes a navigation handle (setNavigating / moveActive / accept ...)
 *  that this controller drives through surface actions.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  IConfigurationService,
  IQuickInputService,
  InstantiationType,
  createDecorator,
  registerSingleton,
  type Event,
} from '@universe-editor/platform'
import type {
  IVimSurfaceActions,
  QuickInputNavigationHandle,
  QuickPickState,
  VimDirection,
  VimPageDirection,
  VimSurfaceMode,
} from '@universe-editor/workbench-ui'
import { registerVimSurface } from '@universe-editor/workbench-ui'
import type { QuickInputService } from './QuickInputService.js'
import { IVimModeService, type IVimActiveSurface } from '../vim/vimModeService.js'
import { quickPickVimKeymap } from '../vim/vimSurfaceKeymaps.js'

export interface IQuickPickVimService {
  /** browse（normal）状态翻转时触发；filter↔browse。 */
  readonly onDidChangeBrowsing: Event<boolean>
  /** 纳入 Vim 双态的会话开始或结束（含配置中途开关）时触发。 */
  readonly onDidChangeActive: Event<boolean>
  /** 当前是否有纳入 Vim 双态的 Quick Pick 会话（filter 或 browse）。 */
  isActive(): boolean
  /** 当前是否处于 browse（normal）状态。 */
  isBrowsing(): boolean
  /** 该 picker 状态是否（或将会）按 Vim 双态管理；供 portal 决定是否渲染导航外观。 */
  isEnabledFor(state: QuickPickState | null): boolean
  /** 由 portal 在面板挂载/卸载时调用；sessionId 不匹配当前会话的调用忽略。 */
  attachPanel(sessionId: number, handle: QuickInputNavigationHandle | null): void
}

export const IQuickPickVimService = createDecorator<IQuickPickVimService>('quickPickVimService')

/** vim.surfaces.lists also governs Quick Pick (`isSurfaceEnabled('quickPick')`). */
const CONFIG_KEYS = ['vim.enabled', 'vim.surfaces.lists'] as const
const START_MODE_KEY = 'vim.quickPick.startMode'

type QuickPickMode = 'insert' | 'normal'

interface QuickPickVimSession {
  readonly sessionId: number
  readonly key: string
  readonly previous: IVimActiveSurface | undefined
  readonly registration: { dispose(): void }
  readonly defaultMode: QuickPickMode
}

export class QuickPickVimService extends Disposable implements IQuickPickVimService {
  private readonly _onDidChangeBrowsing = this._register(new Emitter<boolean>())
  readonly onDidChangeBrowsing: Event<boolean> = this._onDidChangeBrowsing.event
  private readonly _onDidChangeActive = this._register(new Emitter<boolean>())
  readonly onDidChangeActive: Event<boolean> = this._onDidChangeActive.event

  private readonly _quickInput: QuickInputService
  private _session: QuickPickVimSession | null = null
  private _handle: QuickInputNavigationHandle | null = null
  private _handleSessionId: number | undefined
  private _browsing = false
  private _lastMode: QuickPickMode | undefined

  constructor(
    @IQuickInputService quickInput: IQuickInputService,
    @IVimModeService private readonly _vim: IVimModeService,
    @IConfigurationService private readonly _config: IConfigurationService,
  ) {
    super()
    this._quickInput = quickInput as QuickInputService
    this._register(this._quickInput.onDidChangeState(() => this._sync()))
    this._register(
      this._config.onDidChangeConfiguration((event) => {
        if (CONFIG_KEYS.some((key) => event.affectsConfiguration(key))) this._sync()
      }),
    )
    this._register(
      this._vim.onDidChangeMode((event) => {
        const session = this._session
        if (session === null || event.surfaceKey !== session.key) return
        this._lastMode = event.mode === 'normal' ? 'normal' : 'insert'
        this._projectMode(event.mode)
      }),
    )
    this._register(
      this._vim.onDidChangeActiveSurface((surface) => {
        const session = this._session
        if (session === null) return
        if (surface?.surfaceKey === session.key) return
        // The picker is modal while open: another focus refresh (e.g. before
        // the panel handle mounts) must not steal the status bar / context keys.
        this._activate(session)
      }),
    )
    this._sync()
  }

  isActive(): boolean {
    return this._session !== null
  }

  isBrowsing(): boolean {
    return this._browsing
  }

  isEnabledFor(state: QuickPickState | null): boolean {
    return this._shouldInclude(state)
  }

  attachPanel(sessionId: number, handle: QuickInputNavigationHandle | null): void {
    if (sessionId !== this._quickInput.currentSessionId) return
    if (handle === null) {
      const previous =
        this._handleSessionId === sessionId && this._session?.sessionId === sessionId
          ? this._handle
          : null
      if (this._handleSessionId === sessionId) {
        this._handle = null
        this._handleSessionId = undefined
      }
      previous?.setNavigating(false)
      return
    }
    // Excluded pickers never get navigation chrome, but guard here too so a
    // stale handle can never drive a session that Vim does not manage.
    if (!this._shouldInclude(this._quickInput.currentState)) return
    this._handle = handle
    this._handleSessionId = sessionId
    const session = this._session
    if (session !== null && session.sessionId === sessionId) {
      handle.setNavigating(this._browsing)
    }
  }

  private _shouldInclude(state: QuickPickState | null): boolean {
    return (
      state !== null &&
      state.type === 'pick' &&
      state.quickNavigate === undefined &&
      (!state.filterExternally || state.itemNavigation === true) &&
      this._vim.getEnabled() &&
      this._vim.isSurfaceEnabled('quickPick')
    )
  }

  private _sync(): void {
    const state = this._quickInput.currentState
    const sessionId = this._quickInput.currentSessionId
    const shouldInclude = this._shouldInclude(state)
    const session = this._session
    if (session !== null) {
      if (state === null || session.sessionId !== sessionId || !shouldInclude) {
        this._endSession()
        if (state === null || session.sessionId !== sessionId) {
          this._clearHandle(session.sessionId)
        }
      }
    }
    if (this._session === null && shouldInclude && state !== null) {
      if (this._handleSessionId !== undefined && this._handleSessionId !== sessionId) {
        this._handle = null
        this._handleSessionId = undefined
      }
      this._startSession(sessionId)
    }
  }

  private _startSession(sessionId: number): void {
    const key = `quickPick:${sessionId}`
    const previous = this._vim.activeSurface
    const defaultMode = this._resolveStartMode()
    this._lastMode = defaultMode
    this._vim.forgetSurface(key)
    const registration = registerVimSurface(
      {
        id: key,
        kind: 'quickPick',
        getSurfaceKey: () => key,
        getElement: () => this._activeHandle()?.getElement() ?? null,
        defaultMode,
        coordinatorManagesInputMethod: false,
        actions: this._createActions(key),
        keymap: quickPickVimKeymap,
      },
      this._quickInput.currentDocument,
    )
    this._session = { sessionId, key, previous, registration, defaultMode }
    this._setBrowsing(defaultMode === 'normal')
    this._activate(this._session)
    this._activeHandle()?.setNavigating(defaultMode === 'normal')
    this._onDidChangeActive.fire(true)
  }

  private _resolveStartMode(): QuickPickMode {
    const setting = this._config.get<unknown>(START_MODE_KEY)
    if (setting === 'browse') return 'normal'
    if (setting === 'last') return this._lastMode ?? 'insert'
    return 'insert'
  }

  private _endSession(): void {
    const session = this._session
    if (session === null) {
      this._setBrowsing(false)
      return
    }
    this._session = null
    const handle = this._handleSessionId === session.sessionId ? this._handle : null
    handle?.setNavigating(false)
    session.registration.dispose()
    this._vim.forgetSurface(session.key)
    // `undefined` clears the status entry when no surface was active before.
    this._vim.activateSurface(session.previous)
    this._setBrowsing(false)
    this._onDidChangeActive.fire(false)
  }

  private _clearHandle(sessionId: number): void {
    if (this._handleSessionId !== sessionId) return
    this._handle = null
    this._handleSessionId = undefined
  }

  private _activate(session: QuickPickVimSession): void {
    this._vim.activateSurface({
      surfaceKey: session.key,
      kind: 'quickPick',
      id: session.key,
      defaultMode: session.defaultMode,
      coordinatorManagesInputMethod: false,
    })
  }

  private _activeHandle(): QuickInputNavigationHandle | null {
    const session = this._session
    if (session === null || this._handleSessionId !== session.sessionId) return null
    return this._handle
  }

  private _projectMode(mode: VimSurfaceMode): void {
    const browsing = mode === 'normal'
    this._activeHandle()?.setNavigating(browsing)
    this._setBrowsing(browsing)
  }

  private _setBrowsing(next: boolean): void {
    if (this._browsing === next) return
    this._browsing = next
    this._onDidChangeBrowsing.fire(next)
  }

  private _createActions(key: string): IVimSurfaceActions {
    return {
      move: (direction: VimDirection, count: number) => {
        if (direction !== 'up' && direction !== 'down') return
        this._activeHandle()?.moveActive(direction === 'up' ? -count : count)
      },
      first: (count: number) => {
        this._activeHandle()?.setActiveIndex(count > 0 ? count - 1 : 0)
      },
      last: (count: number) => {
        const handle = this._activeHandle()
        if (handle === null) return
        if (count > 0) handle.setActiveIndex(count - 1)
        else handle.setActiveIndex(Math.max(0, handle.getSelectableCount() - 1))
      },
      page: (direction: VimPageDirection, count: number) => {
        const handle = this._activeHandle()
        if (handle === null) return
        const delta = handle.getPageSize() * count
        handle.moveActive(direction === 'up' ? -delta : delta)
      },
      activate: () => {
        this._activeHandle()?.accept()
      },
      find: () => {
        if (this._session !== null) this._vim.setMode(key, 'insert')
      },
    }
  }

  override dispose(): void {
    this._endSession()
    this._handle = null
    this._handleSessionId = undefined
    super.dispose()
  }
}

registerSingleton(IQuickPickVimService, QuickPickVimService, InstantiationType.Delayed)
