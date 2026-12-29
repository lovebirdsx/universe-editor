/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  MarkdownPreviewEditor — renders a MarkdownPreviewInput's source file as
 *  formatted markdown. Tracks the live Monaco model when the source is open
 *  (so edits show immediately) and falls back to reading disk otherwise.
 *
 *  The vimium-style keyboard navigation (link hints / scroll / find / help) is
 *  shared with the doc center via useMarkdownReaderNav; this component keeps only
 *  what's preview-specific: Monaco model binding, scroll persistence and the
 *  source↔preview sync scroll.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useContext, useEffect, useRef, useState, type CSSProperties } from 'react'
import {
  IConfigurationService,
  IEditorGroupsService,
  IEditorInput,
  IFileService,
  IUriIdentityService,
  localize,
  markAsSingleton,
  URI,
} from '@universe-editor/platform'
import { ErrorPlaceholder, LoadingPlaceholder } from '@universe-editor/workbench-ui'
import { EditorGroupContext } from './EditorGroupContext.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { MarkdownPreviewInput } from '../../services/editor/MarkdownPreviewInput.js'
import { applyMermaidSubgraphSourceToggle } from '../../services/editor/mermaidFenceEdit.js'
import { MonacoModelRegistry } from './monaco/MonacoModelRegistry.js'
import { MonacoLoader } from './monaco/MonacoLoader.js'
import { MarkdownView } from '../markdown/MarkdownView.js'
import type { MermaidSubgraphSourceToggleRequest } from '../markdown/mermaidSubgraphSource.js'
import { useMarkdownLinkContextMenu } from '../markdown/linkContextMenu/useMarkdownLinkContextMenu.js'
import { useMarkdownSyncScroll } from './useMarkdownSyncScroll.js'
import { useMarkdownSourceBlockHighlight } from './useMarkdownSourceBlockHighlight.js'
import { useMarkdownPreviewClickToSource } from './useMarkdownPreviewClickToSource.js'
import { useMarkdownReaderNav } from './useMarkdownReaderNav.js'
import { useMarkdownPreviewScrollRestore } from './useMarkdownPreviewScrollRestore.js'
import { MarkdownPreviewHelp } from './MarkdownPreviewHelp.js'
import { MarkdownReaderOverlays } from './MarkdownReaderOverlays.js'
import { useMarkdownPreviewFont } from './useMarkdownPreviewFont.js'
import { useOptionalService, useService } from '../useService.js'
import {
  IPendingActivityService,
  isPendingActivityCancelled,
  pendingPaneSurface,
  pendingTabSurface,
} from '../../services/pending/pendingActivityService.js'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import styles from './MarkdownPreviewEditor.module.css'
import './markdownFindHighlight.css'

export function MarkdownPreviewEditor({ input }: { input: IEditorInput }) {
  const fileService = useService(IFileService)
  const groupsService = useService(IEditorGroupsService)
  const uriIdentity = useService(IUriIdentityService)
  const configService = useService(IConfigurationService)
  const pendingActivity = useOptionalService(IPendingActivityService)
  const group = useContext(EditorGroupContext)
  const previewInput = input as MarkdownPreviewInput
  const heldSourceInput = previewInput.sourceInput
  const sourceUri = previewInput.sourceUri
  const baseUri = URI.joinPath(sourceUri, '..')
  const linkMenu = useMarkdownLinkContextMenu({ baseUri })
  const stateKey = sourceUri.toString()
  const [content, setContent] = useState('')
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [retryNonce, setRetryNonce] = useState(0)
  const panePending = usePendingActivity(pendingPaneSurface(input.id))
  const [renderFrontmatter, setRenderFrontmatter] = useState(
    () => configService.get<boolean>('markdown.preview.renderYamlFrontmatter') ?? true,
  )
  const [mathEnabled, setMathEnabled] = useState(
    () => configService.get<boolean>('markdown.math.enabled') ?? true,
  )
  const rootRef = useRef<HTMLDivElement>(null)
  const previewFont = useMarkdownPreviewFont()
  const activeGroup = groupsService.activeGroup
  const isActiveEditor = activeGroup === group && activeGroup.activeEditor === input
  // Two-way scroll sync only makes sense for preview-to-the-side, where the source
  // editor is mounted next to the preview. The in-place toggle (Ctrl+Shift+V) holds
  // the source input and detaches its tab, so there's no co-mounted editor to pair
  // with; syncing would instead grab an unrelated split of the same file in another
  // group and scroll it. Gate it off in toggle mode.
  const syncEnabled = (input as MarkdownPreviewInput).sourceInput === undefined
  const previewGroup = group ?? undefined
  useMarkdownSyncScroll(rootRef, sourceUri, syncEnabled, previewGroup)
  useMarkdownSourceBlockHighlight(rootRef, sourceUri, syncEnabled, previewGroup)
  useMarkdownPreviewClickToSource({
    rootRef,
    input: input as MarkdownPreviewInput,
    group: previewGroup,
  })
  useMarkdownPreviewScrollRestore(rootRef, stateKey)
  const onMermaidSubgraphToggle = useCallback(
    (request: MermaidSubgraphSourceToggleRequest): boolean => {
      const sourceInput =
        previewInput.sourceInput ?? findOpenSourceInput(groupsService, uriIdentity, sourceUri)
      if (sourceInput === undefined || sourceInput.isReadonly) return false
      const model = sourceInput.peekModel() ?? MonacoModelRegistry.peek(sourceUri)
      if (model === undefined || model.isDisposed()) return false
      if (applyMermaidSubgraphSourceToggle(model, request) !== 'applied') return false
      // The source editor may be unmounted (in-place toggle) or a background tab,
      // so its content listener cannot be relied on to refresh the dirty flag.
      sourceInput.updateDirtyFromModel(model)
      return true
    },
    [previewInput, groupsService, uriIdentity, sourceUri],
  )

  useEffect(() => {
    const d = markAsSingleton(
      configService.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('markdown.preview.renderYamlFrontmatter')) {
          setRenderFrontmatter(
            configService.get<boolean>('markdown.preview.renderYamlFrontmatter') ?? true,
          )
        }
        if (e.affectsConfiguration('markdown.math.enabled')) {
          setMathEnabled(configService.get<boolean>('markdown.math.enabled') ?? true)
        }
      }),
    )
    return () => d.dispose()
  }, [configService])

  const { find, linkHints, helpVisible, closeHelp } = useMarkdownReaderNav({
    rootRef,
    registryUri: sourceUri,
    contentSignature: content,
    isActiveEditor,
  })

  // Bind to the source's shared Monaco model so edits show live. When the source
  // file isn't open in any editor (e.g. a preview reached by clicking a link),
  // there is no shared model — so the Outline view and the markdown language
  // service, which both read symbols from that model, would find nothing. Create
  // (acquire) the model from disk for the preview's lifetime and release it on
  // unmount, so those consumers see the document just like an open source file.
  useEffect(() => {
    let released = false
    let acquired = false
    let sub: { dispose(): void } | undefined

    const bind = (model: ReturnType<typeof MonacoModelRegistry.peek>): void => {
      if (!model || released) return
      setContent(model.getValue())
      sub = model.onDidChangeContent(() => setContent(model.getValue()))
    }

    setLoadError(undefined)
    const label = localize('markdown.preview.opening', 'Opening preview of {0}…', {
      0: input.label,
    })
    const run = <T,>(task: () => Promise<T>): Promise<T> =>
      pendingActivity
        ? pendingActivity.run(
            {
              key: `markdown-preview-open:${input.id}`,
              surfaces: [pendingTabSurface(input.id), pendingPaneSurface(input.id)],
              label,
              delayMs: 0,
              escalateAfterMs: 1000,
            },
            task,
          )
        : task()

    const existing = MonacoModelRegistry.peek(sourceUri)
    if (existing) {
      bind(existing)
    } else if (heldSourceInput !== undefined) {
      // The in-place toggle can detach the source before its FileEditor ever
      // acquired a model. Let the held source own the model so edits written
      // from the preview survive toggling back (its dispose releases it).
      void run(() => MonacoLoader.ensureInitialized().then(() => heldSourceInput.resolveModel()))
        .then((model) => {
          if (!released && model !== undefined && !model.isDisposed()) bind(model)
        })
        .catch((error) => {
          if (released || isPendingActivityCancelled(error)) return
          setContent('')
          setLoadError(error instanceof Error ? error.message : String(error))
        })
    } else {
      // Read the file and acquire a shared Monaco model for the preview's
      // lifetime. `acquire` needs Monaco loaded (it calls MonacoLoader.get()),
      // which no longer holds by mount time: the workbench now mounts before
      // Monaco finishes loading (workspace-storage hydration was moved off the
      // first-paint path), so gate on ensureInitialized() first — mirroring
      // FileEditor — instead of assuming an earlier editor already forced it.
      void run(() =>
        Promise.all([MonacoLoader.ensureInitialized(), fileService.readFileText(sourceUri)]),
      )
        .then(([, text]) => {
          if (released) return
          // Another consumer may have opened the source meanwhile; acquire dedups.
          acquired = true
          bind(MonacoModelRegistry.acquire(sourceUri, text))
        })
        .catch((error) => {
          if (released || isPendingActivityCancelled(error)) return
          setContent('')
          setLoadError(error instanceof Error ? error.message : String(error))
        })
    }

    return () => {
      released = true
      sub?.dispose()
      if (acquired) MonacoModelRegistry.release(sourceUri)
    }
  }, [fileService, heldSourceInput, sourceUri, pendingActivity, retryNonce, input.id, input.label])

  const previewFontStyle = {
    '--md-preview-font-family': previewFont.fontFamily,
    '--md-preview-font-size': `${previewFont.fontSize}px`,
    '--md-preview-line-height': String(previewFont.lineHeight),
    '--md-code-font': previewFont.codeFontFamily,
  } as CSSProperties

  return (
    <div
      ref={rootRef}
      className={styles['previewRoot']}
      style={previewFontStyle}
      data-testid="markdown-preview"
      tabIndex={0}
    >
      <MarkdownReaderOverlays find={find} linkHints={linkHints} rootRef={rootRef} />
      {panePending ? (
        <LoadingPlaceholder label={panePending.label} />
      ) : loadError ? (
        <ErrorPlaceholder
          title={localize('markdown.preview.openFailed', 'Unable to open preview')}
          detail={loadError}
          onRetry={() => setRetryNonce((n) => n + 1)}
        />
      ) : (
        <MarkdownView
          text={content}
          className={styles['previewBody'] ?? ''}
          baseUri={baseUri}
          previewLinks
          symbolLinks
          commitLinks
          frontmatter={renderFrontmatter ? 'table' : 'hidden'}
          math={mathEnabled}
          onContextMenu={linkMenu.onContextMenu}
          onMermaidSubgraphToggle={onMermaidSubgraphToggle}
        />
      )}
      {linkMenu.menu}
      {helpVisible && <MarkdownPreviewHelp onClose={closeHelp} />}
    </div>
  )
}

function findOpenSourceInput(
  groupsService: IEditorGroupsService,
  uriIdentity: IUriIdentityService,
  sourceUri: URI,
): FileEditorInput | undefined {
  let readonlyFallback: FileEditorInput | undefined
  for (const group of groupsService.groups) {
    for (const editor of group.editors) {
      if (!(editor instanceof FileEditorInput)) continue
      if (!uriIdentity.isEqual(editor.resource, sourceUri)) continue
      if (!editor.isReadonly) return editor
      readonlyFallback ??= editor
    }
  }
  return readonlyFallback
}
