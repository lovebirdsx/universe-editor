/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Host wrapper: subscribes to IQuickInputService, traps focus and portals the
 *  presentational QuickInputPanel (from workbench-ui), injecting the workbench's
 *  icon resolvers.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IQuickInputService, localize, markAsSingleton } from '@universe-editor/platform'
import {
  FocusScopeOverlay,
  OwnerDocumentProvider,
  QuickInputPanel,
  useBackdropDismiss,
  type QuickInputNavigationHandle,
  type QuickInputNavigationOptions,
} from '@universe-editor/workbench-ui'
import { useOptionalService, useService } from '../useService.js'
import { getActiveWorkbenchDocument } from '../../services/windows/workbenchDocuments.js'
import { resolveAgentIcon, resolveKnownAgentIcon } from '../agents/agentIcon.js'
import { resolveSessionStatusIcon } from '../agents/sessionStatusIcon.js'
import { resolveIcon } from '../icons/icon-map.js'
import { FileIcon } from '../files/fileIconTheme.js'
import { parseResourceIconId } from '../../services/quickInput/quickPickResourceIcon.js'
import { renderSymbolIconById } from '../symbols/symbolIcon.js'
import {
  QuickInputService,
  type QuickPickState,
} from '../../services/quickInput/QuickInputService.js'
import { IQuickPickVimService } from '../../services/quickInput/quickPickVimService.js'
import styles from './QuickInput.module.css'

function resolveFallbackIcon(iconId: string) {
  // Agent marks win over codicon: `claude` / `openai` are real codicon ids too.
  return resolveKnownAgentIcon(iconId) ?? resolveIcon(iconId) ?? resolveAgentIcon(iconId)
}

/** Portal that renders Quick Pick / Input Box over the entire workbench. */
export function QuickInputPortal() {
  const quickInputService = useService(IQuickInputService)
  const quickPickVim = useOptionalService(IQuickPickVimService)
  const svc = quickInputService as QuickInputService
  const [panelState, setPanelState] = useState<QuickPickState | null>(svc.currentState)
  const [, setVimRevision] = useState(0)
  const activeSessionId = panelState === null ? undefined : svc.currentSessionId
  const handleRef = useRef<{ sessionId: number; handle: QuickInputNavigationHandle } | null>(null)

  useEffect(() => {
    const d = markAsSingleton(svc.onDidChangeState((s) => setPanelState(s)))
    setPanelState(svc.currentState)
    return () => d.dispose()
  }, [svc])

  // Config changes (vim.enabled / vim.surfaces.lists) can add or drop the
  // navigation chrome without a new picker state; re-render when that flips.
  useEffect(() => {
    if (quickPickVim === undefined) return undefined
    const d = markAsSingleton(quickPickVim.onDidChangeActive(() => setVimRevision((n) => n + 1)))
    return () => d.dispose()
  }, [quickPickVim])

  const managed =
    quickPickVim !== undefined && panelState !== null && quickPickVim.isEnabledFor(panelState)

  const onNavigationHandle = useCallback(
    (handle: QuickInputNavigationHandle | null) => {
      if (quickPickVim === undefined || activeSessionId === undefined) return
      if (handle === null) {
        if (handleRef.current?.sessionId === activeSessionId) handleRef.current = null
        quickPickVim.attachPanel(activeSessionId, null)
        return
      }
      if (!managed) return
      handleRef.current = { sessionId: activeSessionId, handle }
      quickPickVim.attachPanel(activeSessionId, handle)
    },
    [quickPickVim, activeSessionId, managed],
  )

  // Re-attach when the session changes while the portal stays mounted; cleanup
  // uses the captured session so an old panel cannot clear the new one.
  useEffect(() => {
    if (quickPickVim === undefined || activeSessionId === undefined) return undefined
    const attached = handleRef.current
    if (attached?.sessionId === activeSessionId) {
      quickPickVim.attachPanel(activeSessionId, attached.handle)
    }
    return () => {
      quickPickVim.attachPanel(activeSessionId, null)
      if (handleRef.current?.sessionId === activeSessionId) handleRef.current = null
    }
  }, [quickPickVim, activeSessionId])

  const initialNavigating = managed && quickPickVim !== undefined && quickPickVim.isBrowsing()
  const navigation = useMemo<QuickInputNavigationOptions>(
    () => ({
      filterLabel: localize('quickInput.vim.filterLabel', 'FILTER'),
      browseLabel: localize('quickInput.vim.browseLabel', 'BROWSE'),
      filterHint: localize(
        'quickInput.vim.filterHint',
        'Esc browse · Enter accept · Ctrl+J/K select',
      ),
      browseHint: localize(
        'quickInput.vim.browseHint',
        'j/k select · i filter · Enter accept · Esc close',
      ),
      initialNavigating,
    }),
    [initialNavigating],
  )

  const close = () => {
    // A renderer dialog stacks above the picker (e.g. a delete confirmation
    // raised from one of its rows). Both overlays listen for Escape on the same
    // document, and the picker's listener runs first, so without this guard the
    // dialog's Escape would also close the list the dialog is asking about.
    const ownerDocument = svc.currentDocument ?? document
    if (ownerDocument.querySelector('[data-renderer-dialog]')) return
    svc.hide()
  }

  // Dismiss on backdrop click, but survive a drag whose press starts inside the
  // panel (e.g. selecting text in the path input) and releases over the backdrop.
  // A plain onClick would close in that case since the click's target is the
  // common ancestor of press/release — the backdrop.
  const backdropHandlers = useBackdropDismiss(close)

  if (!panelState) return null

  const targetDocument = svc.currentDocument ?? document
  return createPortal(
    <OwnerDocumentProvider targetDocument={targetDocument}>
      <FocusScopeOverlay
        visible
        onEscape={close}
        targetDocument={targetDocument}
        // An accepted item may reveal an editor in another workbench window and
        // move activation there before React unmounts this overlay; restoring
        // focus into this (now inactive) document would activate it right back.
        shouldRestoreFocus={() => getActiveWorkbenchDocument() === targetDocument}
      >
        <div className={styles['overlay']} data-testid="quick-input-overlay" {...backdropHandlers}>
          <QuickInputPanel
            key={activeSessionId}
            state={panelState}
            navigation={managed ? navigation : undefined}
            onNavigationHandle={onNavigationHandle}
            onClose={close}
            targetDocument={targetDocument}
            renderIcon={(id, size, className) => {
              const parsed = parseResourceIconId(id)
              if (parsed) {
                return (
                  <FileIcon
                    resource={parsed.resource}
                    isDirectory={parsed.isDirectory}
                    size={size}
                    className={className}
                  />
                )
              }
              const symbolIcon = renderSymbolIconById(id, size)
              if (symbolIcon) return symbolIcon
              const Icon = resolveFallbackIcon(id)
              return <Icon size={size} className={className} />
            }}
            renderStatusIcon={(id, size, className) => {
              const Icon = resolveSessionStatusIcon(id)
              return <Icon size={size} className={className} />
            }}
            renderTitleButton={(id, size, className) => {
              const Icon = resolveFallbackIcon(id)
              return <Icon size={size} className={className} />
            }}
          />
        </div>
      </FocusScopeOverlay>
    </OwnerDocumentProvider>,
    targetDocument.body,
  )
}
