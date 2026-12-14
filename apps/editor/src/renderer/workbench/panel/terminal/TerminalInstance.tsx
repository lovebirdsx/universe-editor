import { useEffect, useMemo, useRef, useState } from 'react'
import type { URI } from '@universe-editor/platform'
import {
  IConfigurationService,
  IThemeService,
  localize,
  markAsSingleton,
} from '@universe-editor/platform'
import { ITerminalManagerService } from '../../../services/terminal/TerminalManagerService.js'
import {
  ITerminalXtermService,
  type ITerminalXtermHolder,
} from '../../../services/terminal/TerminalXtermService.js'
import { useOptionalService, useService } from '../../useService.js'
import { useEditorGroup } from '../../editor/EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from '../../editor/editorTabsFocus.js'
import { isDocumentFocused } from '../../domUtils.js'
import { IVimModeService } from '../../../services/vim/vimModeService.js'
import { IVimInputMethodService } from '../../../../shared/ipc/vimInputMethodService.js'
import { registerTerminalNormalModeController } from '../../../services/terminal/terminalNormalModeRegistry.js'
import {
  TerminalNormalModeController,
  createTerminalSurfaceActions,
  type TerminalSearchActions,
} from './terminalNormalMode.js'
import type { TerminalEscapeToNormal } from './terminalNormalMode.js'
import { copyTerminalSelection } from './terminalClipboard.js'
import { createTerminalVimOverlay, type TerminalVimColors } from './terminalVimOverlay.js'
import { TerminalTextModel } from './terminalTextModel.js'
import {
  TerminalSearchWidget,
  type TerminalSearchDirection,
  type TerminalSearchResults,
} from './TerminalSearchWidget.js'
import type { OpenTarget } from '../../../services/editor/openTarget.js'
import type { ResolveTerminalFile } from './terminalLinkProvider.js'
import {
  dragContainsResources,
  getOwnerResizeObserver,
  isElementLike,
  isNodeLike,
  ListMenu,
  registerVimSurface,
  writeClipboardText,
  type ListMenuEntry,
} from '@universe-editor/workbench-ui'
import { renderMenuIcon } from '../../icons/menuIcon.js'
import {
  formatPathForTerminal,
  readDroppedResources,
} from '../../../services/dnd/resourceDropTransfer.js'
import styles from './TerminalInstance.module.css'

export interface TerminalInstanceProps {
  id: string
  /** Whether this instance is shown (its group/editor is the visible one). */
  active: boolean
  /** Whether this instance should grab focus. Defaults to `active`. */
  focused?: boolean
  cwd: string
  home: string | undefined
  resolveFile: ResolveTerminalFile
  openFile: (uri: URI, line?: number, col?: number, endLine?: number, target?: OpenTarget) => void
}

const TERMINAL_MENU_INSET = 8

export function TerminalInstance({
  id,
  active,
  focused,
  cwd,
  home,
  resolveFile,
  openFile,
}: TerminalInstanceProps) {
  const isFocused = focused ?? active
  const group = useEditorGroup()
  const activationId = group?.activationId
  const manager = useService(ITerminalManagerService)
  const xtermService = useService(ITerminalXtermService)
  // Soft: unit tests render this component without the workbench Vim services.
  const vimModeService = useOptionalService(IVimModeService)
  const vimInputMethodService = useOptionalService(IVimInputMethodService)
  const configService = useOptionalService(IConfigurationService)
  const themeService = useOptionalService(IThemeService)
  const surfaceKey = `terminal:${id}`
  const [vimNormal, setVimNormal] = useState(false)
  const searchFocusedRef = useRef(false)
  const searchOriginRef = useRef<{ line: number; cell: number } | null>(null)
  const searchRequestRef = useRef<{
    direction: TerminalSearchDirection
    count: number
  } | null>(null)
  const lastSearchRef = useRef<{
    text: string
    direction: TerminalSearchDirection
    wholeWord?: boolean
  } | null>(null)
  const searchBridgeRef = useRef<{
    query: (text: string) => 'match' | 'no-match' | 'empty'
    submit: (text: string) => boolean
    cancel: () => void
  } | null>(null)
  const [searchDirection, setSearchDirection] = useState<TerminalSearchDirection | null>(null)
  const [searchResults, setSearchResults] = useState<TerminalSearchResults | null>(null)
  const mouseDownRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (vimModeService === undefined) {
      setVimNormal(false)
      return undefined
    }
    const read = (): void => {
      const next =
        vimModeService.getEnabled() &&
        vimModeService.isSurfaceEnabled('terminal') &&
        vimModeService.getMode(surfaceKey, 'insert') === 'terminal-normal'
      setVimNormal((previous) => (previous === next ? previous : next))
    }
    read()
    const subscriptions = [
      vimModeService.onDidChangeMode((event) => {
        if (event.surfaceKey !== surfaceKey) return
        read()
        // Must stay synchronous: exitNormalMode() re-arms the Insert one-shot
        // before setMode so this subscriber applies it in the same event.
        normalModeRef.current?.syncInputMethod()
        // Re-focus xterm when entering normal mode: switchToEn() may briefly move
        // focus away. Panel terminals recover via `focused` prop re-firing; editor
        // terminals have no such mechanism and must pull focus back explicitly.
        if (event.mode === 'terminal-normal') holderRef.current?.focus()
      }),
    ]
    if (configService !== undefined) {
      subscriptions.push(
        configService.onDidChangeConfiguration((event) => {
          if (
            event.affectsConfiguration('vim.enabled') ||
            event.affectsConfiguration('vim.surfaces.terminalNormalMode') ||
            event.affectsConfiguration('vim.autoSwitchInputMethod') ||
            event.affectsConfiguration('terminal.integrated.autoSwitchInputMethodOnFocus')
          ) {
            read()
            normalModeRef.current?.syncInputMethod()
            // Disabling Vim / the terminal surface while a block cursor is
            // drawn must remove the overlay immediately.
            normalModeRef.current?.refresh()
          }
        }),
      )
    }
    for (const subscription of subscriptions) markAsSingleton(subscription)
    return () => {
      for (const subscription of subscriptions) subscription.dispose()
    }
  }, [surfaceKey, vimModeService, configService])

  const hostRef = useRef<HTMLDivElement>(null)
  const holderRef = useRef<ITerminalXtermHolder | null>(null)
  const normalModeRef = useRef<TerminalNormalModeController | undefined>(undefined)
  // Fresh per effect setup; a deferred teardown step compares it to tell dev
  // StrictMode's rehearsal cleanup (immediately followed by a re-setup) from a
  // real unmount. The object is stable; only its counter changes.
  const setupSessionRef = useRef({ session: 0 })
  const resolveFileRef = useRef(resolveFile)
  resolveFileRef.current = resolveFile
  const openFileRef = useRef(openFile)
  openFileRef.current = openFile
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const homeRef = useRef(home)
  homeRef.current = home

  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    keyboard: boolean
  } | null>(null)
  const [hasSelection, setHasSelection] = useState(false)
  const [dropActive, setDropActive] = useState(false)

  // Reparent the persistent xterm wrapper into this host; never dispose the
  // holder here — it outlives the view and is released on process exit.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const setupSession = setupSessionRef.current
    const setupSeq = ++setupSession.session
    const holder = xtermService.acquire(id)
    holderRef.current = holder
    holder.setLinkHandlers({
      resolveFile: (p, options) => resolveFileRef.current(p, options),
      openFile: (uri, line, col, endLine, target) =>
        openFileRef.current(uri, line, col, endLine, target),
      getCwd: () => cwdRef.current,
      getHome: () => homeRef.current,
    })
    holder.reattachTo(host)
    setHasSelection(holder.hasSelection())

    const openContextMenu = (): void => {
      const host = hostRef.current
      if (host === null) return
      const rect = host.getBoundingClientRect()
      setContextMenu({
        x: rect.left + TERMINAL_MENU_INSET,
        y: rect.top + TERMINAL_MENU_INSET,
        keyboard: true,
      })
    }
    const readVimColors = (): TerminalVimColors => {
      const theme = themeService?.getColorTheme()
      const color = (themeId: string, fallback: string): string =>
        theme?.getColor(themeId)?.toString() ?? fallback
      return {
        cursor: color('terminalCursor.foreground', 'rgba(128, 128, 128, 0.55)'),
        selection: color('terminal.selectionBackground', 'rgba(96, 144, 224, 0.45)'),
      }
    }
    const overlay = createTerminalVimOverlay(holder.term, readVimColors)

    const bufferCell = (line: number, column: number): number =>
      new TerminalTextModel(holder.term.buffer.active).cellForColumn(line, column) ?? 0

    const moveToSearchMatch = (match: { line: number; cell: number }): void => {
      normalModeRef.current?.handleMouseClick(match.line, match.cell)
    }

    // `n` / `N` and `*` / `#` start just past the current match (forward) or one
    // cell before the cursor (backward), so the match under the cursor is skipped.
    const searchOriginFromCursor = (
      direction: TerminalSearchDirection,
      text: string,
    ): { line: number; cell: number } => {
      const cursor = normalModeRef.current?.getCursor() ?? { line: 1, column: 1 }
      const cell = bufferCell(cursor.line, cursor.column)
      return {
        line: cursor.line,
        cell: direction === 'forward' ? cell + text.length : Math.max(0, cell - 1),
      }
    }

    const closeSearch = (): void => {
      // Ending the search also drops the addon's decorations and cached term:
      // otherwise it re-highlights (and re-selects) a stale match after every
      // output write, and that hidden selection would hijack Normal `y`.
      holder.clearSearch()
      searchFocusedRef.current = false
      searchRequestRef.current = null
      searchOriginRef.current = null
      searchBridgeRef.current = null
      setSearchDirection(null)
      setSearchResults(null)
      holder.focus()
      normalModeRef.current?.syncInputMethod()
      normalModeRef.current?.refresh()
    }

    const searchActions: TerminalSearchActions = {
      open(direction, count) {
        const controller = normalModeRef.current
        if (controller === undefined) return
        const cursor = controller.getCursor()
        controller.cancelSelection()
        searchOriginRef.current = {
          line: cursor.line,
          cell: bufferCell(cursor.line, cursor.column),
        }
        searchRequestRef.current = { direction, count }
        searchFocusedRef.current = true
        setSearchResults(null)
        setSearchDirection(direction)
        controller.syncInputMethod()
      },
      repeat(reverse, count) {
        const last = lastSearchRef.current
        if (last === null) return
        const direction: TerminalSearchDirection = reverse
          ? last.direction === 'forward'
            ? 'backward'
            : 'forward'
          : last.direction
        const match = holder.find(
          last.text,
          direction,
          searchOriginFromCursor(direction, last.text),
          count,
          last.wholeWord === true ? { wholeWord: true } : undefined,
        )
        if (match !== null) moveToSearchMatch(match)
        holder.clearSearch()
      },
      searchWord(word, direction, count) {
        lastSearchRef.current = { text: word, direction, wholeWord: true }
        const match = holder.find(word, direction, searchOriginFromCursor(direction, word), count, {
          wholeWord: true,
        })
        if (match !== null) moveToSearchMatch(match)
        holder.clearSearch()
      },
      clear() {
        holder.clearSearch()
      },
    }

    const normalMode =
      vimModeService === undefined
        ? undefined
        : new TerminalNormalModeController({
            surfaceKey,
            target: holder.term,
            getElement: () => hostRef.current,
            vimModeService,
            ...(vimInputMethodService !== undefined
              ? { inputMethodService: vimInputMethodService }
              : {}),
            autoSwitchInputMethod: () =>
              configService?.get<boolean>('vim.autoSwitchInputMethod') !== false,
            autoSwitchInputMethodOnFocus: () =>
              configService?.get<boolean>('terminal.integrated.autoSwitchInputMethodOnFocus') !==
              false,
            escapeToNormal: () =>
              configService?.get<TerminalEscapeToNormal>('vim.terminal.escapeToNormal') ?? 'auto',
            copySelection: (target) => copyTerminalSelection(target),
            writeClipboard: (text) => writeClipboardText(text),
            // Terminal yanks always reach the clipboard: unlike the editor, the
            // terminal has no other paste surface, so vim.useSystemClipboard
            // does not gate it.
            readUseSystemClipboard: () => true,
            readYankFeedback: () => configService?.get<boolean>('vim.yankFeedback') !== false,
            overlay,
            search: searchActions,
            isSearchFocused: () => searchFocusedRef.current,
            onPendingKeysChange: (keys) => vimModeService?.setPendingKeys(keys),
            onSubModeChange: (mode) => vimModeService?.setSurfaceSubMode(mode, surfaceKey),
            contextMenu: openContextMenu,
          })
    // Vim's terminal surface. The registration is per terminal instance and
    // survives a panel/editor reparent (the xterm holder does); Normal mode is
    // remembered by `surfaceKey` in IVimModeService. The controller owns the
    // editor's Vim core, so its actions also provide `handleStroke`.
    const vimSurface =
      vimModeService === undefined || normalMode === undefined
        ? undefined
        : registerVimSurface({
            id: surfaceKey,
            kind: 'terminal',
            getElement: () => hostRef.current,
            focus: 'within',
            getSurfaceKey: () => surfaceKey,
            defaultMode: 'insert',
            actions: createTerminalSurfaceActions(normalMode, {
              contextMenu: openContextMenu,
            }),
          })
    const normalModeRegistration =
      normalMode === undefined ? undefined : registerTerminalNormalModeController(normalMode)
    normalModeRef.current = normalMode

    searchBridgeRef.current =
      normalMode === undefined
        ? null
        : {
            query(text) {
              const request = searchRequestRef.current
              if (request === null) return 'empty'
              if (text === '') {
                holder.clearSearch()
                setSearchResults(null)
                const origin = searchOriginRef.current
                if (origin !== null) moveToSearchMatch(origin)
                return 'empty'
              }
              const match = holder.find(
                text,
                request.direction,
                searchOriginRef.current ?? undefined,
                request.count,
              )
              if (match === null) return 'no-match'
              moveToSearchMatch(match)
              return 'match'
            },
            submit(text) {
              const request = searchRequestRef.current
              if (request === null) return true
              // An empty Enter repeats the previous search, like Vim.
              const value = text === '' ? lastSearchRef.current?.text : text
              if (value === undefined || value === '') return false
              const previous = lastSearchRef.current
              lastSearchRef.current =
                text === '' && previous !== null
                  ? previous
                  : { text: value, direction: request.direction }
              if (text === '') {
                const match = holder.find(
                  value,
                  request.direction,
                  searchOriginRef.current ?? undefined,
                  request.count,
                  previous?.wholeWord === true ? { wholeWord: true } : undefined,
                )
                if (match !== null) moveToSearchMatch(match)
              }
              closeSearch()
              return true
            },
            cancel() {
              holder.clearSearch()
              const origin = searchOriginRef.current
              if (origin !== null) moveToSearchMatch(origin)
              closeSearch()
            },
          }

    // English is held only while this terminal is in Normal mode AND holds DOM
    // focus; Alt+Tab fires the same focusout/window-blur path, so the input
    // method is handed back when the user leaves the app.
    const ownerDoc = host.ownerDocument
    const ownerWindow = ownerDoc.defaultView
    const hostHasFocus = (): boolean => {
      const active = ownerDoc.activeElement
      return active !== null && host.contains(active) && ownerDoc.hasFocus()
    }
    const onFocusIn = (): void => normalMode?.handleFocusIn()
    const onFocusOut = (event: FocusEvent): void => {
      if (isNodeLike(event.relatedTarget) && host.contains(event.relatedTarget)) return
      normalMode?.handleFocusOut()
    }
    const onWindowBlur = (): void => normalMode?.handleFocusOut()
    const onWindowFocus = (): void => {
      if (hostHasFocus()) normalMode?.handleFocusIn()
    }
    host.addEventListener('focusin', onFocusIn)
    host.addEventListener('focusout', onFocusOut)
    ownerWindow?.addEventListener('blur', onWindowBlur)
    ownerWindow?.addEventListener('focus', onWindowFocus)
    // A remount (panel <-> editor reparent) keeps the remembered Normal mode;
    // pick the input method back up if focus is already here.
    if (hostHasFocus()) normalMode?.handleFocusIn()

    // The instance unmounts when the view is reparented (panel <-> editor) and
    // the xterm holder survives that, so mode memory may only be dropped when
    // the terminal process itself is removed.
    const forgetSurfaceOnClose =
      vimModeService === undefined
        ? undefined
        : markAsSingleton(
            manager.onDidRemoveTerminal(({ id: removedId }) => {
              if (removedId === id) vimModeService.forgetSurface(surfaceKey)
            }),
          )

    const selectionSub = markAsSingleton(
      holder.onDidChangeSelection(() => setHasSelection(holder.hasSelection())),
    )
    // xterm's find addon reports the active match index / total while the
    // search box highlights; the widget renders it as "n/m".
    const searchResultsSub = markAsSingleton(
      holder.onDidChangeSearchResults(({ resultIndex, resultCount }) =>
        setSearchResults({ index: resultIndex, count: resultCount }),
      ),
    )
    // New output: keep the virtual cursor on the last line while the user is
    // following it, and re-anchor decorations after a scrollback trim.
    const writeSub = markAsSingleton(
      holder.term.onWriteParsed(() => normalMode?.refreshAfterWrite()),
    )
    // Reflow changes `cols` and the wrapped rows under the virtual cursor, so
    // the overlay has to be redrawn with the new geometry.
    const resizeSub = markAsSingleton(holder.term.onResize(() => normalMode?.refresh()))
    // The double-Esc policy only pairs *consecutive* presses: any other key on
    // its way to the shell breaks the pair.
    const keySub = markAsSingleton(
      holder.term.onKey(({ domEvent }) => normalMode?.noteInsertKey(domEvent.key)),
    )
    const themeSub = themeService?.onDidColorThemeChange(() => normalMode?.refresh())
    const ResizeObserverCtor = getOwnerResizeObserver(host)
    const observer = ResizeObserverCtor ? new ResizeObserverCtor(() => holder.scheduleFit()) : null
    observer?.observe(host)

    return () => {
      observer?.disconnect()
      selectionSub.dispose()
      searchResultsSub.dispose()
      writeSub.dispose()
      resizeSub.dispose()
      keySub.dispose()
      themeSub?.dispose()
      forgetSurfaceOnClose?.dispose()
      host.removeEventListener('focusin', onFocusIn)
      host.removeEventListener('focusout', onFocusOut)
      ownerWindow?.removeEventListener('blur', onWindowBlur)
      ownerWindow?.removeEventListener('focus', onWindowFocus)
      normalModeRegistration?.dispose()
      // Detach only: releases the input method but keeps the remembered mode,
      // which must survive a panel <-> editor reparent.
      normalMode?.dispose()
      overlay.dispose()
      if (normalModeRef.current === normalMode) normalModeRef.current = undefined
      searchBridgeRef.current = null
      searchFocusedRef.current = false
      searchRequestRef.current = null
      searchOriginRef.current = null
      setSearchDirection(null)
      setSearchResults(null)
      vimSurface?.dispose()
      holder.wrapper.remove()
      holderRef.current = null
      // Only a REAL unmount may persist the viewport. StrictMode's rehearsal
      // cleanup runs between the first setup and its synchronous re-setup, when
      // the holder is detached/being repainted — saving there would overwrite
      // the scroll the user actually left with that transient position. Defer
      // one microtask and skip when a newer setup superseded this cleanup.
      queueMicrotask(() => {
        if (setupSession.session === setupSeq) holder.saveScroll()
      })
    }
  }, [
    id,
    xtermService,
    surfaceKey,
    vimModeService,
    vimInputMethodService,
    configService,
    themeService,
    manager,
  ])

  // Becoming active may follow a display:none (size 0) phase; refit, then focus
  // only the instance that should own focus (the active one within its group).
  useEffect(() => {
    if (!active) return
    const holder = holderRef.current
    if (!holder) return
    holder.fit()
    // A container-tab keyboard switch (Vim viewContainerTabs h/l) or an editor
    // tab-strip move keeps focus on the strip; the terminal must not steal it.
    // Mouse clicks focus the view through focusView, so they still land here.
    // Skip while the owning document has no native focus: a background reveal
    // from an auxiliary window must not turn the main window's terminal into
    // the global `terminalFocus` owner (which would also block Alt+`).
    const stripFocused =
      isEditorActivationPreservingFocus(group) ||
      holder.wrapper.ownerDocument.activeElement?.closest('[data-testid^="view-container-tab-"]') !=
        null
    if (isFocused && !stripFocused && isDocumentFocused(holder.wrapper.ownerDocument))
      holder.focus()
    // activationId re-runs this pass when Enter/Escape re-activates the editor
    // without changing `active`.
  }, [active, isFocused, group, activationId])

  // Respond to programmatic focus requests (e.g. FocusTerminalPanelAction).
  useEffect(() => {
    if (!isFocused) return
    const d = markAsSingleton(manager.onFocusRequest(() => holderRef.current?.focus()))
    return () => d.dispose()
  }, [isFocused, manager])

  // Respond to targeted focus requests by terminal id (e.g. FocusActiveEditorGroupAction
  // when a terminal editor is active — the handler must reach the exact xterm instance).
  useEffect(() => {
    const d = markAsSingleton(
      manager.onFocusRequestById((targetId) => {
        if (targetId === id) holderRef.current?.focus()
      }),
    )
    return () => d.dispose()
  }, [id, manager])

  const isSearchWidgetTarget = (target: EventTarget | null): boolean =>
    isElementLike(target) && target.closest('[data-testid="terminal-search"]') !== null

  const handleContextMenu = (e: React.MouseEvent) => {
    // The search input keeps its native edit context menu.
    if (isSearchWidgetTarget(e.target)) return
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, keyboard: false })
  }

  // A plain click (no drag) places the Vim cursor; a drag is xterm's own
  // selection and is left alone, so mouse copy/paste keeps working.
  const handleMouseDown = (e: React.MouseEvent): void => {
    if (e.button === 0) mouseDownRef.current = { x: e.clientX, y: e.clientY }
  }

  const handleMouseUp = (e: React.MouseEvent): void => {
    const start = mouseDownRef.current
    mouseDownRef.current = null
    if (e.button !== 0 || start === null) return
    // Clicking inside the search box must not place the terminal cursor.
    if (isSearchWidgetTarget(e.target)) return
    if (Math.abs(e.clientX - start.x) > 3 || Math.abs(e.clientY - start.y) > 3) return
    const holder = holderRef.current
    const controller = normalModeRef.current
    const host = hostRef.current
    if (!holder || !controller || !host) return
    if (holder.hasSelection()) return
    const screen = host.querySelector<HTMLElement>('.xterm-screen')
    if (screen === null) return
    const rect = screen.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const rows = Math.max(1, holder.term.rows)
    const cols = Math.max(1, holder.term.cols)
    const row = Math.max(
      0,
      Math.min(rows - 1, Math.floor(((e.clientY - rect.top) / rect.height) * rows)),
    )
    const cell = Math.max(
      0,
      Math.min(cols - 1, Math.floor(((e.clientX - rect.left) / rect.width) * cols)),
    )
    controller.handleMouseClick(holder.term.buffer.active.viewportY + row + 1, cell)
  }

  const menuItems = useMemo<readonly ListMenuEntry[]>(
    () => [
      {
        kind: 'item',
        icon: 'copy',
        label: localize('common.copy', 'Copy'),
        disabled: !hasSelection,
        run: () => void holderRef.current?.copy().catch(() => {}),
      },
      {
        kind: 'item',
        icon: 'paste',
        label: localize('common.paste', 'Paste'),
        run: () => void holderRef.current?.paste().catch(() => {}),
      },
    ],
    [hasSelection],
  )

  const handleDragOver = (e: React.DragEvent) => {
    if (!dragContainsResources(e.dataTransfer)) return
    e.preventDefault()
    // Stop the editor group body from also reacting (it would show an "open"
    // overlay) when a terminal is hosted inside an editor group.
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    if (!dropActive) setDropActive(true)
  }

  const handleDragLeave = (e: React.DragEvent) => {
    if (!hostRef.current?.contains(e.relatedTarget as Node | null)) setDropActive(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    setDropActive(false)
    const resources = readDroppedResources(e)
    if (resources.length === 0) return
    e.preventDefault()
    // Prevent the drop from bubbling to the editor group body, which would
    // otherwise open the dropped files as editors in addition to inserting them.
    e.stopPropagation()
    // 本机路径，不随远端工作区变化：拖入终端的文件均来自 OS 本机拖放。
    const text = resources.map((r) => formatPathForTerminal(r.fsPath)).join(' ')
    manager.input(id, `${text} `)
    holderRef.current?.focus()
  }

  return (
    <>
      <div
        ref={hostRef}
        className={[
          styles['instance'],
          active && styles['visible'],
          dropActive && styles['dropActive'],
        ]
          .filter(Boolean)
          .join(' ')}
        data-terminal-id={id}
        data-vim-normal={vimNormal ? 'true' : undefined}
        onContextMenu={handleContextMenu}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {searchDirection !== null && (
          <TerminalSearchWidget
            direction={searchDirection}
            results={searchResults}
            onQuery={(text) => searchBridgeRef.current?.query(text) ?? 'empty'}
            onSubmit={(text) => searchBridgeRef.current?.submit(text) ?? true}
            onCancel={() => searchBridgeRef.current?.cancel()}
          />
        )}
      </div>
      {contextMenu && (
        <ListMenu
          items={menuItems}
          anchor={{ x: contextMenu.x, y: contextMenu.y }}
          autoFocusFirst={contextMenu.keyboard}
          renderIcon={renderMenuIcon}
          {...(hostRef.current?.ownerDocument
            ? { targetDocument: hostRef.current.ownerDocument }
            : {})}
          onClose={() => setContextMenu(null)}
        />
      )}
    </>
  )
}
