/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Expanded Mermaid viewer. Reuses the already-rendered SVG string and shows it
 *  fit-to-screen (identity transform) with the same zoom/pan controller as the
 *  inline diagram. Rendered into the owning window's document so auxiliary
 *  windows keep their own focus trap, listeners and stacking context.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import { localize } from '@universe-editor/platform'
import type { MermaidSubgraphInfo, MermaidSubgraphView } from '@universe-editor/mermaid-runtime'
import {
  FocusScopeOverlay,
  useBackdropDismiss,
  useOwnerDocument,
  useVimSurface,
  useZoomPan,
  useZoomViewKeyboard,
  type ZoomTransform,
} from '@universe-editor/workbench-ui'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import { useEditorSlotVisible } from '../editor/EditorGroupContext.js'
import { createFallbackSurfaceRegistration } from '../vim/useWorkbenchVimFallback.js'
import { LinkHintsOverlay } from './linkHints/LinkHintsOverlay.js'
import { useMarkdownLinkHints } from './linkHints/useMarkdownLinkHints.js'
import { MermaidControls } from './MermaidControls.js'
import { useMermaidDocLinks, type MermaidLinkActions } from './useMermaidDocLinks.js'
import { useMermaidSubgraphToggles } from './useMermaidSubgraphToggles.js'
import { useMermaidSvgContent } from './useMermaidSvgContent.js'
import { useMarkdownLinkDetailsNestedSurface } from './useMarkdownLinkDetails.js'
import styles from './markdown.module.css'

export function MermaidOverlay({
  svg,
  symbolLabels,
  links,
  subgraphs,
  onSubgraphToggle,
  onClose,
  initialTransform,
  onTransformChange,
  autoFocus = true,
  returnFocusRef,
  fallbackFocusRef,
}: {
  readonly svg: string
  readonly symbolLabels: ReadonlySet<string>
  readonly links: MermaidLinkActions | undefined
  readonly subgraphs: readonly MermaidSubgraphInfo[]
  readonly onSubgraphToggle: (id: string, view: MermaidSubgraphView) => void
  readonly onClose: () => void
  readonly initialTransform?: ZoomTransform | undefined
  readonly onTransformChange?: ((transform: ZoomTransform) => void) | undefined
  readonly autoFocus?: boolean | undefined
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined
  readonly fallbackFocusRef?: RefObject<HTMLElement | null> | undefined
}) {
  const ownerDocument = useOwnerDocument()
  const visible = useEditorSlotVisible()
  const hiddenRef = useRef(!visible)
  hiddenRef.current = !visible
  const hiddenBeforeVisibleRef = useRef(false)
  if (!visible) hiddenBeforeVisibleRef.current = true
  const restoredAfterHide = hiddenBeforeVisibleRef.current
  // A keep-alive slot unmounts the portal while hidden; keep the live zoom/pan
  // here so remounting resumes where it left off instead of jumping to identity.
  const lastTransformRef = useRef(initialTransform)
  useEffect(() => {
    if (initialTransform !== undefined) lastTransformRef.current = initialTransform
  }, [initialTransform])
  if (!ownerDocument || !visible) return null
  return createPortal(
    <MermaidOverlayBody
      svg={svg}
      symbolLabels={symbolLabels}
      links={links}
      subgraphs={subgraphs}
      onSubgraphToggle={onSubgraphToggle}
      onClose={onClose}
      initialTransform={lastTransformRef.current}
      onTransformChange={(transform) => {
        lastTransformRef.current = transform
        onTransformChange?.(transform)
      }}
      autoFocus={autoFocus}
      returnFocusRef={returnFocusRef}
      fallbackFocusRef={fallbackFocusRef}
      skipFocusRestore={restoredAfterHide}
      hiddenRef={hiddenRef}
      targetDocument={ownerDocument}
    />,
    ownerDocument.body,
  )
}

function MermaidOverlayBody({
  svg,
  symbolLabels,
  links,
  subgraphs,
  onSubgraphToggle,
  onClose,
  initialTransform,
  onTransformChange,
  autoFocus,
  returnFocusRef,
  fallbackFocusRef,
  skipFocusRestore,
  hiddenRef,
  targetDocument,
}: {
  readonly svg: string
  readonly symbolLabels: ReadonlySet<string>
  readonly links: MermaidLinkActions | undefined
  readonly subgraphs: readonly MermaidSubgraphInfo[]
  readonly onSubgraphToggle: (id: string, view: MermaidSubgraphView) => void
  readonly onClose: () => void
  readonly initialTransform?: ZoomTransform | undefined
  readonly onTransformChange?: ((transform: ZoomTransform) => void) | undefined
  readonly autoFocus?: boolean | undefined
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined
  readonly fallbackFocusRef?: RefObject<HTMLElement | null> | undefined
  readonly skipFocusRestore: boolean
  readonly hiddenRef: RefObject<boolean>
  readonly targetDocument: Document
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const zoom = useZoomPan({
    viewportRef: stageRef,
    contentRef,
    wheelZoom: 'always',
    initialTransform,
    onTransformChange,
  })
  const autoFocusEnabled = autoFocus !== false
  useEffect(() => {
    if (!autoFocusEnabled) return
    panelRef.current?.focus({ preventScroll: true })
  }, [autoFocusEnabled])
  const closingViaCommandRef = useRef(false)
  const requestClose = useCallback((): void => {
    const fallback =
      returnFocusRef?.current ?? (skipFocusRestore ? (fallbackFocusRef?.current ?? null) : null)
    onClose()
    if (fallback === null) return
    queueMicrotask(() => {
      if (closingViaCommandRef.current) return
      const active = targetDocument.activeElement
      const lost =
        active === null ||
        active === targetDocument.body ||
        active === targetDocument.documentElement ||
        active.isConnected === false
      if (lost && fallback.isConnected) fallback.focus({ preventScroll: true })
    })
  }, [fallbackFocusRef, onClose, returnFocusRef, skipFocusRestore, targetDocument])
  useMermaidSvgContent(contentRef, svg)
  useMarkdownLinkDetailsNestedSurface(contentRef)
  const docLinks = useMermaidDocLinks({
    contentRef,
    svg,
    symbolLabels,
    linkClass: styles['mermaidRef'] ?? '',
    actions: links,
    onSubgraphToggle,
    // Following a link into this window replaces/obscures the preview, so the
    // viewer gets out of the way; a new auxiliary window leaves this one
    // untouched, so the reader keeps its pan/zoom and stays fullscreen.
    onActivated: (target) => {
      if (target !== 'newWindow') requestClose()
    },
  })
  // Declared after useMermaidDocLinks so the SVG entry pass has run first.
  useMermaidSubgraphToggles(contentRef, svg, subgraphs)
  const linkHints = useMarkdownLinkHints(stageRef, svg)
  const linkHintsActiveRef = useRef(false)
  linkHintsActiveRef.current = linkHints.active
  // Leader chords and Ctrl+O/I come from the shared fallback surface while the
  // zoom/pan keys stay local: fallback passes unmapped keys and digits through,
  // so the panel's own keydown still sees them. A matched command must close
  // the modal first — its focus scope would otherwise pull focus back from a
  // command that focuses the workbench.
  useVimSurface(
    createFallbackSurfaceRegistration(targetDocument, {
      id: 'vim-mermaid-fallback',
      surfaceKey: 'fallback:mermaid',
      getElement: () => panelRef.current,
      isInactive: () => linkHintsActiveRef.current,
      actions: {
        beforeCommand: () => {
          closingViaCommandRef.current = true
          flushSync(() => onClose())
        },
      },
    }),
    targetDocument,
  )
  const onLinkHintKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key.toLowerCase() !== 'f') return
    if (event.repeat || event.nativeEvent.isComposing || linkHints.active) return
    if (event.ctrlKey || event.metaKey || (event.altKey && event.shiftKey)) return
    const target: OpenTarget = event.altKey ? 'newWindow' : event.shiftKey ? 'side' : 'default'
    event.preventDefault()
    event.stopPropagation()
    linkHints.show(target)
  }
  useZoomViewKeyboard({
    targetRef: panelRef,
    viewportRef: stageRef,
    zoom,
    onClose: requestClose,
    enableClose: true,
  })
  const backdropHandlers = useBackdropDismiss(requestClose)
  const closeOnContextMenu = (event: ReactMouseEvent<HTMLElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    requestClose()
  }
  return (
    <FocusScopeOverlay
      visible
      onEscape={requestClose}
      targetDocument={targetDocument}
      initialFocusRef={panelRef}
      autoFocus={autoFocusEnabled}
      shouldRestoreFocus={() =>
        !closingViaCommandRef.current &&
        !hiddenRef.current &&
        !skipFocusRestore &&
        returnFocusRef === undefined
      }
    >
      <div
        className={styles['mermaidOverlayBackdrop']}
        data-testid="mermaid-overlay-backdrop"
        onContextMenu={closeOnContextMenu}
        {...backdropHandlers}
      />
      <div
        ref={panelRef}
        className={styles['mermaidOverlayPanel']}
        role="dialog"
        aria-modal="true"
        aria-label={localize('markdown.mermaid.diagram', 'Mermaid diagram')}
        data-renderer-dialog=""
        data-testid="mermaid-overlay"
        tabIndex={-1}
        onKeyDown={onLinkHintKey}
        onPointerDownCapture={() => panelRef.current?.focus({ preventScroll: true })}
        onContextMenu={closeOnContextMenu}
      >
        <div
          ref={stageRef}
          className={styles['mermaidOverlayStage']}
          data-testid="mermaid-overlay-stage"
        >
          <div
            ref={contentRef}
            className={styles['mermaidOverlayContent']}
            data-testid="mermaid-overlay-content"
            onClick={docLinks.onClick}
            onKeyDown={docLinks.onKeyDown}
            onPointerDown={docLinks.onPointerDown}
            style={{
              transform: `translate(${zoom.transform.x}px, ${zoom.transform.y}px) scale(${zoom.transform.scale})`,
            }}
          />
        </div>
        <LinkHintsOverlay linkHints={linkHints} />
        <MermaidControls variant="overlay" zoom={zoom} onClose={requestClose} />
      </div>
    </FocusScopeOverlay>
  )
}
