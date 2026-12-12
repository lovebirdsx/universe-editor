/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  TerminalXtermService — owns the live xterm.js instance per terminalId.
 *
 *  The xterm instance and its wrapper DOM node live for the whole terminal
 *  process lifetime, decoupled from React. Views (panel / editor) only reparent
 *  the wrapper into their host element on mount and detach it on unmount — the
 *  instance is never disposed/recreated on a view switch, so cursor, scroll
 *  position and selection survive. The instance is released only when the
 *  terminal process is closed or exits (driven by onDidRemoveTerminal).
 *--------------------------------------------------------------------------------------------*/

import { Terminal, type ILink, type ILinkProvider, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import {
  createDecorator,
  Disposable,
  DisposableStore,
  Emitter,
  IConfigurationService,
  InstantiationType,
  IOpenerService,
  IThemeService,
  registerSingleton,
  type Event,
  type URI,
} from '@universe-editor/platform'
import { ITerminalManagerService } from './TerminalManagerService.js'
import { cancelOwnerFrame, requestOwnerFrame, type OwnerFrame } from '@universe-editor/workbench-ui'
import {
  createFileLinkProvider,
  type ResolveTerminalFile,
} from '../../workbench/panel/terminal/terminalLinkProvider.js'
import type { OpenTarget } from '../editor/openTarget.js'
import {
  copyTerminalSelection,
  handleTerminalClipboardKey,
  pasteClipboardIntoTerminal,
} from '../../workbench/panel/terminal/terminalClipboard.js'
import {
  TERMINAL_FONT_FAMILY_DEFAULT,
  TERMINAL_FONT_SIZE_DEFAULT,
  normalizeFontFamily,
} from '../configuration/fontDefaults.js'

const DEFAULT_SCROLLBACK = 5000

export interface ITerminalLinkHandlers {
  resolveFile: ResolveTerminalFile
  openFile: (uri: URI, line?: number, col?: number, endLine?: number, target?: OpenTarget) => void
  getCwd: () => string
  getHome: () => string | undefined
}

/** Where a search match starts: 1-based buffer line, 0-based cell column. */
export interface ITerminalSearchMatch {
  readonly line: number
  readonly cell: number
}

export interface ITerminalSearchResults {
  readonly resultIndex: number
  readonly resultCount: number
}

export interface ITerminalXtermHolder {
  readonly term: Terminal
  readonly wrapper: HTMLElement
  readonly onDidChangeSelection: Event<void>
  /** Fires while the search addon highlights matches (only when `find` ran). */
  readonly onDidChangeSearchResults: Event<ITerminalSearchResults>
  /**
   * Ask the registered file-link provider what links it reports for a buffer
   * row. Diagnostic only: the ranges are what xterm draws the underline from,
   * and nothing else observes them, so a caller checking the underline geometry
   * has no other way to see it.
   */
  provideLinks(row: number, callback: (links: ILink[] | undefined) => void): void
  setLinkHandlers(handlers: ITerminalLinkHandlers): void
  /** Move the wrapper into a host element and repaint/restore. */
  reattachTo(host: HTMLElement): void
  fit(): void
  scheduleFit(): void
  saveScroll(): void
  restoreScroll(): void
  focus(): void
  /**
   * The element DOM focus actually lands on — xterm's helper textarea, i.e.
   * exactly what `focus()` drives. Lets a view hand the terminal to
   * IFocusableRegistry, whose contract needs the element focus lands on (it
   * verifies the request by comparing against `document.activeElement`).
   * Undefined once the holder is released: the terminal process can exit while
   * the view is still mounted.
   */
  readonly focusElement: HTMLTextAreaElement | undefined
  hasSelection(): boolean
  copy(): Promise<void>
  paste(): Promise<void>
  /**
   * Find `text` in the scrollback, starting at `origin` (or the current
   * selection when omitted). Moves xterm's selection to the match and returns
   * its start (1-based line / 0-based cell); null when there is no match.
   * `count` skips ahead by repeating the search, like Vim's `3/foo`. `wholeWord`
   * matches Vim's `\<...\>` semantics for `*` / `#`.
   */
  find(
    text: string,
    direction: 'forward' | 'backward',
    origin?: { readonly line: number; readonly cell: number },
    count?: number,
    options?: { readonly wholeWord?: boolean },
  ): ITerminalSearchMatch | null
  /** Drop search decorations and the selection they leave behind. */
  clearSearch(): void
}

export interface ITerminalXtermService {
  readonly _serviceBrand: undefined
  /** Lazily create (or return) the persistent xterm holder for a terminal. */
  acquire(id: string): ITerminalXtermHolder
  get(id: string): ITerminalXtermHolder | undefined
  release(id: string): void
}

export const ITerminalXtermService = createDecorator<ITerminalXtermService>('terminalXtermService')

// ---------------------------------------------------------------------------

// xterm 需要具体颜色值（不能用 CSS var()），调色板从主题服务读取
// （universeColorIds.ts 注册的 terminal.* / terminalCursor.* / terminal.ansi*，
// 主题 JSON / colorCustomizations 可覆盖；agent 输出的 --acp-ansi-* 经
// var(--vscode-terminal-ansi*) 消费同一份注册表）。
function buildTerminalTheme(themeService: IThemeService): ITheme {
  const color = (id: string): string | undefined =>
    themeService.getColorTheme().getColor(id)?.toString()
  const theme: ITheme = {}
  const background = color('terminal.background')
  if (background !== undefined) theme.background = background
  const foreground = color('terminal.foreground')
  if (foreground !== undefined) theme.foreground = foreground
  const cursor = color('terminalCursor.foreground')
  if (cursor !== undefined) theme.cursor = cursor
  const selection = color('terminal.selectionBackground')
  if (selection !== undefined) theme.selectionBackground = selection
  const ansiSlots = [
    'black',
    'red',
    'green',
    'yellow',
    'blue',
    'magenta',
    'cyan',
    'white',
    'brightBlack',
    'brightRed',
    'brightGreen',
    'brightYellow',
    'brightBlue',
    'brightMagenta',
    'brightCyan',
    'brightWhite',
  ] as const
  const ansiIds = [
    'terminal.ansiBlack',
    'terminal.ansiRed',
    'terminal.ansiGreen',
    'terminal.ansiYellow',
    'terminal.ansiBlue',
    'terminal.ansiMagenta',
    'terminal.ansiCyan',
    'terminal.ansiWhite',
    'terminal.ansiBrightBlack',
    'terminal.ansiBrightRed',
    'terminal.ansiBrightGreen',
    'terminal.ansiBrightYellow',
    'terminal.ansiBrightBlue',
    'terminal.ansiBrightMagenta',
    'terminal.ansiBrightCyan',
    'terminal.ansiBrightWhite',
  ] as const
  for (let i = 0; i < ansiSlots.length; i++) {
    const value = color(ansiIds[i]!)
    if (value !== undefined) {
      theme[ansiSlots[i]!] = value
    }
  }
  return theme
}

const noopHandlers: ITerminalLinkHandlers = {
  resolveFile: async () => null,
  openFile: () => {},
  getCwd: () => '',
  getHome: () => undefined,
}

// xterm's search decorations require #RRGGBB; the neutral greys keep the
// terminal palette readable instead of painting every hit in a loud color.
const SEARCH_DECORATIONS = {
  matchBackground: '#515c6a',
  matchOverviewRuler: '#ea5c00',
  activeMatchBackground: '#74879f',
  activeMatchColorOverviewRuler: '#74879f',
} as const

class TerminalXtermHolder extends Disposable implements ITerminalXtermHolder {
  readonly term: Terminal
  readonly wrapper: HTMLElement

  private readonly _linkProvider: ILinkProvider
  private readonly _fit: FitAddon
  private readonly _search: SearchAddon
  private readonly _onDidChangeSelection = this._register(new Emitter<void>())
  readonly onDidChangeSelection: Event<void> = this._onDidChangeSelection.event
  private readonly _onDidChangeSearchResults = this._register(new Emitter<ITerminalSearchResults>())
  readonly onDidChangeSearchResults: Event<ITerminalSearchResults> =
    this._onDidChangeSearchResults.event

  private _handlers: ITerminalLinkHandlers = noopHandlers
  private _hasSelection = false
  private _savedScroll: number | undefined
  private _raf: OwnerFrame | undefined
  private readonly _id: string
  private readonly _manager: ITerminalManagerService

  constructor(
    id: string,
    manager: ITerminalManagerService,
    private readonly _config: IConfigurationService,
    private readonly _themeService: IThemeService,
    private readonly _opener: IOpenerService,
  ) {
    super()
    this._id = id
    this._manager = manager

    this.wrapper = document.createElement('div')
    this.wrapper.style.position = 'absolute'
    this.wrapper.style.inset = '0'
    // Margin (not padding) creates visual breathing room around the terminal.
    // Padding would add to clientHeight/clientWidth even when the pane is
    // CSS-hidden (Allotment sets height:0), causing FitAddon's zero-size guard
    // to miss and collapsing the terminal to 1 row on every toggle.
    // Margin keeps clientHeight=0 when the container is 0-height. ✓
    this.wrapper.style.margin = '4px 6px'

    // conpty before build 21376 has no wraparound mode: a line running past the
    // last column arrives as a hard `\r\n` and is never flagged as wrapped, so
    // xterm needs this to enable its Windows wrapping heuristic (without it a
    // file path split across rows is never linkified). The pty backend belongs
    // to the HOST that spawned it — the remote machine for a remote workspace —
    // so it travels on the terminal info rather than being read off this
    // process. It must reach the constructor rather than be assigned after:
    // `attach` below flushes buffered output immediately.
    const windowsPty = manager.terminals.get().find((t) => t.id === id)?.windowsPty

    this.term = new Terminal({
      fontFamily: normalizeFontFamily(
        this._config.get<string>('terminal.integrated.fontFamily'),
        TERMINAL_FONT_FAMILY_DEFAULT,
      ),
      fontSize:
        this._config.get<number>('terminal.integrated.fontSize') ?? TERMINAL_FONT_SIZE_DEFAULT,
      cursorBlink: true,
      scrollback: this._config.get<number>('terminal.integrated.scrollback') ?? DEFAULT_SCROLLBACK,
      theme: buildTerminalTheme(this._themeService),
      // The Vim overlay draws the virtual cursor and Visual selection with
      // registerDecoration, which xterm gates behind the proposed API.
      allowProposedApi: true,
      // Shallow-copied: xterm mutates its options object, and the source lives
      // inside an observable shared with the rest of the workbench.
      ...(windowsPty ? { windowsPty: { ...windowsPty } } : {}),
    })
    this._fit = new FitAddon()
    this.term.loadAddon(this._fit)
    this._search = this._register(new SearchAddon())
    this.term.loadAddon(this._search)
    this._register(
      this._search.onDidChangeResults((event) => this._onDidChangeSearchResults.fire(event)),
    )
    // Route http(s) links through IOpenerService so they reach the OS browser:
    // the default WebLinksAddon handler calls `window.open()` with no URL, which
    // Electron's setWindowOpenHandler denies (empty url) — links never opened.
    this.term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        void this._opener.open(uri, { fromUserGesture: true })
      }),
    )
    this.term.open(this.wrapper)
    this.term.attachCustomKeyEventHandler((event) => handleTerminalClipboardKey(event, this.term))

    // These subscriptions live for the whole terminal-process lifetime and are
    // disposed when the holder is released (onDidRemoveTerminal → release). The
    // holder is registered on the singleton TerminalXtermService, so they root
    // through it and aren't flagged as leaks while a terminal is still open.
    const store = this._register(new DisposableStore())
    store.add(manager.attach(id, (data) => this.term.write(data)))
    store.add(this.term.onData((data) => manager.input(id, data)))
    // A terminal restarted on reconnect keeps this xterm (scrollback intact),
    // so its size is unchanged — but the fresh pty spawned at the host default.
    // Push the current dimensions so wrapping / cursor placement match.
    store.add(
      manager.onDidRestartTerminal(({ id: restartedId }) => {
        if (restartedId !== this._id) return
        this.fit()
        manager.resize(this._id, this.term.cols, this.term.rows)
      }),
    )
    store.add(
      this.term.onSelectionChange(() => {
        this._hasSelection = this.term.hasSelection()
        this._onDidChangeSelection.fire()
      }),
    )
    store.add(
      this._themeService.onDidColorThemeChange(() => {
        this.term.options.theme = buildTerminalTheme(this._themeService)
      }),
    )
    store.add(
      this._config.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('terminal.integrated.scrollback')) {
          this.term.options.scrollback =
            this._config.get<number>('terminal.integrated.scrollback') ?? DEFAULT_SCROLLBACK
        }
        if (e.affectsConfiguration('terminal.integrated.fontSize')) {
          this.term.options.fontSize =
            this._config.get<number>('terminal.integrated.fontSize') ?? TERMINAL_FONT_SIZE_DEFAULT
          this.scheduleFit()
        }
        if (e.affectsConfiguration('terminal.integrated.fontFamily')) {
          this.term.options.fontFamily = normalizeFontFamily(
            this._config.get<string>('terminal.integrated.fontFamily'),
            TERMINAL_FONT_FAMILY_DEFAULT,
          )
          this.scheduleFit()
        }
      }),
    )
    this._linkProvider = createFileLinkProvider(
      this.term,
      (absPath, options) => this._handlers.resolveFile(absPath, options),
      (uri, line, col, endLine, target) => this._handlers.openFile(uri, line, col, endLine, target),
      () => this._handlers.getCwd(),
      () => this._handlers.getHome(),
    )
    store.add(this.term.registerLinkProvider(this._linkProvider))

    this._register({
      dispose: () => {
        cancelOwnerFrame(this._raf)
        this._raf = undefined
        this.wrapper.remove()
        this.term.dispose()
      },
    })
  }

  provideLinks(row: number, callback: (links: ILink[] | undefined) => void): void {
    this._linkProvider.provideLinks(row, callback)
  }

  setLinkHandlers(handlers: ITerminalLinkHandlers): void {
    this._handlers = handlers
  }

  reattachTo(host: HTMLElement): void {
    // The queued fit was scheduled on the previous window; cancel it and fit
    // synchronously below (the observer schedules later frames when needed).
    cancelOwnerFrame(this._raf)
    this._raf = undefined
    // appendChild moves the node (single-host); remove() first is just defensive.
    this.wrapper.remove()
    host.appendChild(this.wrapper)
    this.fit()
    // The DOM renderer skips repaints while detached — force a full repaint so a
    // reattached terminal isn't blank/stale, then restore the saved viewport.
    this.term.refresh(0, this.term.rows - 1)
    this.restoreScroll()
  }

  fit(): void {
    if (this.wrapper.clientWidth === 0 || this.wrapper.clientHeight === 0) return
    const dims = this._fit.proposeDimensions()
    if (!dims || !dims.cols || !dims.rows) return
    // Guard against a transient/hidden layout where proposeDimensions clamps to
    // its 1-row minimum: never resize down to a degenerate buffer.
    if (dims.rows < 2 && this.term.rows >= 2) return
    if (dims.cols === this.term.cols && dims.rows === this.term.rows) return
    this.term.resize(dims.cols, dims.rows)
    this._manager.resize(this._id, dims.cols, dims.rows)
  }

  scheduleFit(): void {
    if (this._raf !== undefined) return
    this._raf = requestOwnerFrame(this.wrapper, () => {
      this._raf = undefined
      this.fit()
    })
  }

  saveScroll(): void {
    // Process exit can release the holder before the view unmounts; touching
    // term.buffer then lazily registers into xterm's disposed store.
    if (this._store.isDisposed) return
    this._savedScroll = this.term.buffer.active.viewportY
  }

  restoreScroll(): void {
    if (this._savedScroll !== undefined) this.term.scrollToLine(this._savedScroll)
  }

  focus(): void {
    this.term.focus()
  }

  get focusElement(): HTMLTextAreaElement | undefined {
    // Process exit can release the holder before the view unmounts; reading
    // through a disposed terminal's core is the same hazard saveScroll guards.
    if (this._store.isDisposed) return undefined
    return this.term.textarea
  }

  hasSelection(): boolean {
    return this._hasSelection
  }

  async copy(): Promise<void> {
    await copyTerminalSelection(this.term)
  }

  async paste(): Promise<void> {
    await pasteClipboardIntoTerminal(this.term)
  }

  find(
    text: string,
    direction: 'forward' | 'backward',
    origin?: { readonly line: number; readonly cell: number },
    count = 1,
    options?: { readonly wholeWord?: boolean },
  ): ITerminalSearchMatch | null {
    // Process exit can release the holder before the view unmounts; touching a
    // disposed terminal's buffer has the same hazard as saveScroll.
    if (this._store.isDisposed) return null
    if (text.length === 0) {
      this.clearSearch()
      return null
    }
    // The search addon only treats a *real* selection as its origin: a
    // zero-length select() is not a selection, and getSelectionPosition() then
    // returns undefined, silently restarting at the buffer top. Seed one cell
    // so the start edge is `origin`, and drop the cached term so the addon
    // starts from that edge instead of the previous match's end.
    if (origin !== undefined) {
      const buffer = this.term.buffer.active
      const row = Math.max(0, Math.min(buffer.length - 1, origin.line - 1))
      const cell = Math.max(0, Math.min(this.term.cols - 1, origin.cell))
      this.term.select(cell, row, 1)
    } else {
      this.term.clearSelection()
    }
    this._search.clearDecorations()
    const searchOptions = {
      decorations: SEARCH_DECORATIONS,
      ...(options?.wholeWord === true ? { wholeWord: true } : {}),
    }
    let found = false
    for (let i = 0; i < Math.max(1, Math.floor(count)); i++) {
      found =
        direction === 'forward'
          ? this._search.findNext(text, searchOptions)
          : this._search.findPrevious(text, searchOptions)
      if (!found) break
    }
    if (!found) return null
    const selection = this.term.getSelectionPosition()
    if (selection === undefined) return null
    return { line: selection.start.y + 1, cell: selection.start.x }
  }

  clearSearch(): void {
    if (this._store.isDisposed) return
    this._search.clearDecorations()
    this.term.clearSelection()
  }
}

export class TerminalXtermService extends Disposable implements ITerminalXtermService {
  declare readonly _serviceBrand: undefined

  private readonly _holders = new Map<string, TerminalXtermHolder>()

  constructor(
    @ITerminalManagerService private readonly _manager: ITerminalManagerService,
    @IConfigurationService private readonly _config: IConfigurationService,
    @IThemeService private readonly _themeService: IThemeService,
    @IOpenerService private readonly _opener: IOpenerService,
  ) {
    super()
    this._register(this._manager.onDidRemoveTerminal(({ id }) => this.release(id)))
  }

  acquire(id: string): ITerminalXtermHolder {
    let holder = this._holders.get(id)
    if (!holder) {
      holder = this._register(
        new TerminalXtermHolder(id, this._manager, this._config, this._themeService, this._opener),
      )
      this._holders.set(id, holder)
    }
    return holder
  }

  get(id: string): ITerminalXtermHolder | undefined {
    return this._holders.get(id)
  }

  release(id: string): void {
    const holder = this._holders.get(id)
    if (!holder) return
    this._holders.delete(id)
    // delete() both disposes the holder and removes it from this service's
    // store, so closed terminals don't accumulate as dead refs over a session.
    this._store.delete(holder)
  }

  override dispose(): void {
    this._holders.clear()
    super.dispose()
  }
}

registerSingleton(ITerminalXtermService, TerminalXtermService, InstantiationType.Delayed)
