/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  React integration for single-card Vim navigation inside `ChatScroll`.
 *  Registers the `editor:chat-card:<sessionId>` Vim surface, resolves/expands
 *  the focused timeline card, observes streaming DOM mutations on the active
 *  card only, and coordinates context-menu Selection preservation.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { IConfigurationService } from '@universe-editor/platform'
import {
  findRowElement,
  getOwnerWindow,
  isElementLike,
  useVimSurface,
  useVimSurfaceKey,
  writeClipboardText,
} from '@universe-editor/workbench-ui'
import { IVimModeService } from '../../../services/vim/vimModeService.js'
import { useOptionalService } from '../../useService.js'
import type { CardFlashConfig } from './cardFlashSession.js'
import {
  createCardVimController,
  type CardContextMenuAnchor,
  type CardVimController,
  type CardVimEntryMode,
  type CardVimExitOptions,
} from './cardVimController.js'

const BODY_TESTID = 'acp-collapsible-body'
const DEFAULT_LABEL_CHARS = 'asdfghjkl'
const DEFAULT_MAX_TARGETS = 300

/** Key shown in the Unsupported status feedback when the target card cannot be entered. */
const ENTRY_MODE_KEY: Readonly<Record<CardVimEntryMode, string>> = {
  normal: 'n',
  jump: 's',
  visual: 'v',
  'visual-line': 'V',
}

export interface UseCardVimOptions {
  readonly sessionId: string
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly linkHintsActive: boolean
  readonly findVisible: boolean
  readonly getFocusedKey: () => string | null
  readonly ensureFocusedKey: () => string | null
  readonly isSlotCollapsed: (key: string) => boolean
  readonly expandSlot: (key: string) => void
  readonly onRequestContextMenu: (anchor: CardContextMenuAnchor) => boolean
}

export interface UseCardVimResult {
  readonly active: boolean
  readonly activeCardKey: string | null
  readonly enterCardVim: (entryMode: CardVimEntryMode, explicitKey?: string) => boolean
  readonly exitCardVim: (options?: CardVimExitOptions) => void
  readonly getSelectedText: () => string
  readonly notifyContextMenuOpened: () => void
  readonly notifyContextMenuClosed: (restoreFocus: boolean) => void
  readonly syncViewport: () => void
}

function findCardRow(scrollContainer: HTMLElement, key: string): HTMLElement | null {
  const inScroll =
    findRowElement(scrollContainer, 'data-timeline-key', key) ??
    findRowElement(scrollContainer, 'data-sticky-key', key)
  if (inScroll !== null) return inScroll
  const chatParent = scrollContainer.parentElement
  if (chatParent !== null) {
    return (
      findRowElement(chatParent, 'data-timeline-key', key) ??
      findRowElement(chatParent, 'data-sticky-key', key)
    )
  }
  return null
}

function resolveCardTargetRoot(scrollContainer: HTMLElement, key: string): HTMLElement | null {
  const row = findCardRow(scrollContainer, key)
  if (row === null) return null
  // Prefer the card's own collapsible body over its header chrome; ensure we do
  // not accidentally grab a nested child card's body when `row` has no body itself.
  const bodies = row.querySelectorAll<HTMLElement>(`[data-testid="${BODY_TESTID}"]`)
  for (const body of bodies) {
    const ownerRow = body.closest('[data-sticky-key], [data-timeline-key]')
    if (ownerRow === row || ownerRow === null) {
      return body
    }
  }
  return row
}

export function useCardVim(options: UseCardVimOptions): UseCardVimResult {
  const { sessionId, containerRef, linkHintsActive, findVisible } = options
  const configService = useOptionalService(IConfigurationService)
  const vimModeService = useOptionalService(IVimModeService)

  const surfaceKey = useVimSurfaceKey('editor', `chat-card:${sessionId}`)
  const surfaceKeyRef = useRef(surfaceKey)
  surfaceKeyRef.current = surfaceKey

  const optionsRef = useRef(options)
  optionsRef.current = options
  const configServiceRef = useRef(configService)
  configServiceRef.current = configService
  const vimModeServiceRef = useRef(vimModeService)
  vimModeServiceRef.current = vimModeService

  const controllerRef = useRef<CardVimController | null>(null)
  const [activeState, setActiveState] = useState<{
    readonly active: boolean
    readonly cardKey: string | null
  }>({ active: false, cardKey: null })

  const pendingExpandEnterRef = useRef<{
    readonly key: string
    readonly entryMode: CardVimEntryMode
  } | null>(null)

  const readFlashConfig = useCallback((): CardFlashConfig => {
    const cfg = configServiceRef.current
    if (!cfg) {
      return {
        enabled: true,
        labelChars: DEFAULT_LABEL_CHARS,
        maxTargets: DEFAULT_MAX_TARGETS,
      }
    }
    return {
      enabled: cfg.get<boolean>('vim.flash.enabled') !== false,
      labelChars: cfg.get<string>('vim.flash.labelChars') ?? DEFAULT_LABEL_CHARS,
      maxTargets: cfg.get<number>('vim.flash.maxTargets') ?? DEFAULT_MAX_TARGETS,
    }
  }, [])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return

    const controller = createCardVimController({
      scrollContainer: container,
      surfaceKey: () => surfaceKeyRef.current,
      readFlashConfig,
      readUseSystemClipboard: () =>
        configServiceRef.current?.get<boolean>('vim.useSystemClipboard') !== false,
      readYankFeedback: () => configServiceRef.current?.get<boolean>('vim.yankFeedback') !== false,
      writeClipboard: (text) => writeClipboardText(text),
      onYank: (summary) => {
        vimModeServiceRef.current?.reportYank(summary)
      },
      onPendingKeysChange: (keys) => {
        vimModeServiceRef.current?.setPendingKeys(keys)
      },
      onUnsupportedKey: (key) => {
        vimModeServiceRef.current?.reportUnsupportedKey(key)
      },
      onSubModeChange: (mode, key) => {
        vimModeServiceRef.current?.setMode(key, mode === 'insert' ? 'insert' : 'normal')
        vimModeServiceRef.current?.setEditorSubMode(mode, key)
      },
      onActiveChange: (isNowActive, nextCardKey) => {
        setActiveState((prev) =>
          prev.active === isNowActive && prev.cardKey === nextCardKey
            ? prev
            : { active: isNowActive, cardKey: nextCardKey },
        )
      },
      onRequestContextMenu: (anchor) => optionsRef.current.onRequestContextMenu(anchor),
    })
    controllerRef.current = controller

    return () => {
      pendingExpandEnterRef.current = null
      controllerRef.current = null
      controller.dispose()
      setActiveState({ active: false, cardKey: null })
    }
  }, [containerRef, sessionId, readFlashConfig])

  // Complete a deferred enter after expanding a folded card.
  useLayoutEffect(() => {
    const pending = pendingExpandEnterRef.current
    const container = containerRef.current
    const controller = controllerRef.current
    if (!pending || !container || !controller) return
    if (optionsRef.current.isSlotCollapsed(pending.key)) return
    const root = resolveCardTargetRoot(container, pending.key)
    if (root === null) return
    pendingExpandEnterRef.current = null
    controller.enter(pending.key, root, pending.entryMode)
  })

  // Yield cleanly when the in-chat Find bar (`Ctrl+F`) opens.
  useEffect(() => {
    if (findVisible && controllerRef.current?.active) {
      controllerRef.current.exit({ clearSelection: true, focusContainer: false })
    }
  }, [findVisible])

  // Observe streaming mutations on the active card only, coalesced to animation frames,
  // and keep viewport clipping synced on window resize or pointer interactions outside.
  useEffect(() => {
    if (!activeState.active || activeState.cardKey === null) return
    const container = containerRef.current
    const controller = controllerRef.current
    if (!container || !controller) return

    const row = findCardRow(container, activeState.cardKey)
    const doc = container.ownerDocument
    const win = getOwnerWindow(container)
    let rafId: number | null = null

    const scheduleRefresh = (): void => {
      if (rafId !== null || !win) {
        if (!win) controller.refreshModel()
        return
      }
      rafId = win.requestAnimationFrame(() => {
        rafId = null
        controller.refreshModel()
      })
    }

    const observer =
      row !== null
        ? new MutationObserver(() => {
            scheduleRefresh()
          })
        : null
    observer?.observe(row!, {
      childList: true,
      characterData: true,
      subtree: true,
    })

    const onResize = (): void => {
      controller.syncViewport()
    }
    win?.addEventListener('resize', onResize)

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!isElementLike(target)) return
      if (target.closest('[data-testid="acp-card-vim-overlay"]')) return
      if (target.closest('[data-floating-ui-portal], [role="menu"]')) return
      // Preserve Visual selection on right-click so mouse right-click after `v`
      // selection still opens `AgentChatContextMenu` with `hasSelection = true`.
      if (event.button === 2 && controller.visual !== null) return
      controller.exit({ clearSelection: false, focusContainer: false })
    }
    doc.addEventListener('pointerdown', onPointerDown, true)

    return () => {
      if (rafId !== null && win) win.cancelAnimationFrame(rafId)
      observer?.disconnect()
      win?.removeEventListener('resize', onResize)
      doc.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [activeState.active, activeState.cardKey, containerRef])

  useVimSurface({
    id: surfaceKey,
    kind: 'editor',
    focus: 'within',
    getElement: () => containerRef.current,
    getSurfaceKey: () => surfaceKey,
    defaultMode: 'normal',
    enabled: activeState.active && !linkHintsActive && !findVisible,
    actions: {
      handleStroke: (event) => controllerRef.current?.handleKeyDown(event) ?? false,
      isAwaitingCharArg: () => controllerRef.current?.isAwaitingCharArg() ?? false,
      releaseForEngine: () => controllerRef.current?.releaseForEngine(),
      isVimTextInputFocused: () => controllerRef.current?.isTextInputFocused() ?? false,
      takeCount: () => controllerRef.current?.takeCount(),
      getPendingHint: () => controllerRef.current?.getPendingHint(),
    },
  })

  const enterCardVim = useCallback(
    (entryMode: CardVimEntryMode, explicitKey?: string): boolean => {
      const container = containerRef.current
      const controller = controllerRef.current
      if (!container || !controller) return false

      const key =
        explicitKey ?? optionsRef.current.getFocusedKey() ?? optionsRef.current.ensureFocusedKey()
      if (key === null) return false

      if (optionsRef.current.isSlotCollapsed(key)) {
        pendingExpandEnterRef.current = { key, entryMode }
        optionsRef.current.expandSlot(key)
        // Check synchronously in case `expandSlot` flushed or the body is already mounted.
        const immediateRoot = !optionsRef.current.isSlotCollapsed(key)
          ? resolveCardTargetRoot(container, key)
          : null
        if (immediateRoot !== null) {
          pendingExpandEnterRef.current = null
          return controller.enter(key, immediateRoot, entryMode)
        }
        return true
      }

      const root = resolveCardTargetRoot(container, key)
      if (root === null) return false
      const entered = controller.enter(key, root, entryMode)
      if (!entered) {
        vimModeServiceRef.current?.reportUnsupportedKey(ENTRY_MODE_KEY[entryMode])
      }
      return entered
    },
    [containerRef],
  )

  const exitCardVim = useCallback((exitOpts?: CardVimExitOptions): void => {
    pendingExpandEnterRef.current = null
    controllerRef.current?.exit(exitOpts)
  }, [])

  const getSelectedText = useCallback((): string => {
    return controllerRef.current?.getSelectedText() ?? ''
  }, [])

  const notifyContextMenuOpened = useCallback((): void => {
    controllerRef.current?.notifyContextMenuOpened()
  }, [])

  const notifyContextMenuClosed = useCallback((restoreFocus: boolean): void => {
    controllerRef.current?.notifyContextMenuClosed(restoreFocus)
  }, [])

  const syncViewport = useCallback((): void => {
    controllerRef.current?.syncViewport()
  }, [])

  return {
    active: activeState.active,
    activeCardKey: activeState.cardKey,
    enterCardVim,
    exitCardVim,
    getSelectedText,
    notifyContextMenuOpened,
    notifyContextMenuClosed,
    syncViewport,
  }
}
