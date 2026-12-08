import { useEffect, useMemo, useRef, useState } from 'react'
import type { URI } from '@universe-editor/platform'
import { IConfigurationService, localize, markAsSingleton } from '@universe-editor/platform'
import { ITerminalManagerService } from '../../../services/terminal/TerminalManagerService.js'
import {
  ITerminalXtermService,
  type ITerminalXtermHolder,
} from '../../../services/terminal/TerminalXtermService.js'
import { useOptionalService, useService } from '../../useService.js'
import { useEditorGroup } from '../../editor/EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from '../../editor/editorTabsFocus.js'
import { IVimModeService } from '../../../services/vim/vimModeService.js'
import { IVimInputMethodService } from '../../../../shared/ipc/vimInputMethodService.js'
import { registerTerminalNormalModeController } from '../../../services/terminal/terminalNormalModeRegistry.js'
import { TerminalNormalModeController, createTerminalSurfaceActions } from './terminalNormalMode.js'
import { copyTerminalSelection } from './terminalClipboard.js'
import type { OpenTarget } from '../../../services/editor/openTarget.js'
import type { ResolveTerminalFile } from './terminalLinkProvider.js'
import {
  dragContainsResources,
  getOwnerResizeObserver,
  isNodeLike,
  ListMenu,
  registerVimSurface,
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
  const surfaceKey = `terminal:${id}`
  const [vimNormal, setVimNormal] = useState(false)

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
            event.affectsConfiguration('vim.autoSwitchInputMethod')
          ) {
            read()
            normalModeRef.current?.syncInputMethod()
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
            copySelection: (target) => copyTerminalSelection(target),
          })
    // Vim's terminal surface. The registration is per terminal instance and
    // survives a panel/editor reparent (the xterm holder does); Normal mode is
    // remembered by `surfaceKey` in IVimModeService. Its `actions` drive the
    // Normal-mode controller, so the keymap reuses the generic list.* commands.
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
              contextMenu: () => {
                const host = hostRef.current
                if (host === null) return
                const rect = host.getBoundingClientRect()
                setContextMenu({
                  x: rect.left + TERMINAL_MENU_INSET,
                  y: rect.top + TERMINAL_MENU_INSET,
                  keyboard: true,
                })
              },
            }),
          })
    const normalModeRegistration =
      normalMode === undefined ? undefined : registerTerminalNormalModeController(normalMode)
    normalModeRef.current = normalMode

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
    const ResizeObserverCtor = getOwnerResizeObserver(host)
    const observer = ResizeObserverCtor ? new ResizeObserverCtor(() => holder.scheduleFit()) : null
    observer?.observe(host)

    return () => {
      observer?.disconnect()
      selectionSub.dispose()
      forgetSurfaceOnClose?.dispose()
      host.removeEventListener('focusin', onFocusIn)
      host.removeEventListener('focusout', onFocusOut)
      ownerWindow?.removeEventListener('blur', onWindowBlur)
      ownerWindow?.removeEventListener('focus', onWindowFocus)
      normalModeRegistration?.dispose()
      // Detach only: releases the input method but keeps the remembered mode,
      // which must survive a panel <-> editor reparent.
      normalMode?.dispose()
      if (normalModeRef.current === normalMode) normalModeRef.current = undefined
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
  }, [id, xtermService, surfaceKey, vimModeService, vimInputMethodService, configService, manager])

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
    const stripFocused =
      isEditorActivationPreservingFocus(group) ||
      holder.wrapper.ownerDocument.activeElement?.closest('[data-testid^="view-container-tab-"]') !=
        null
    if (isFocused && !stripFocused) holder.focus()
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

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, keyboard: false })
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
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      />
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
