/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  DiffEditor — React wrapper around Monaco's built-in diff editor widget.
 *
 *  Driven by DiffEditorInput. When the input's modified side is editable (a live
 *  working-tree diff), the right pane shares the file's MonacoModelRegistry model
 *  and is writable; otherwise it stays read-only over snapshot models that on
 *  unmount go to the diffModelCache LRU (services/editor/diffModelCache) so a
 *  reopen skips the createModel + tokenization + diff-compute trio and the
 *  unmount commit never pays a synchronous multi-MB model teardown. Both modes
 *  attach Vim on the modified side; the read-only snapshot path refuses write
 *  commands through `isReadOnly`.
 *--------------------------------------------------------------------------------------------*/

import { useContext, useEffect, useRef, useState } from 'react'
import {
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  type IEditorInput,
  localize,
} from '@universe-editor/platform'
import { useOptionalService, useService } from '../useService.js'
import { LoadingPlaceholder, ListMenu } from '@universe-editor/workbench-ui'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import { pendingPaneSurface } from '../../services/pending/pendingActivityService.js'
import { renderMenuIcon } from '../icons/menuIcon.js'
import type { monaco } from './monaco/MonacoLoader.js'
import { MonacoLoader } from './monaco/MonacoLoader.js'
import { attachDiffContextMenu } from './monaco/attachDiffContextMenu.js'
import { attachEditorMouseNavigation } from './editorMouseNavigation.js'
import type { EditorContextMenuState } from './monaco/attachEditorContextMenu.js'
import { attachVim, type VimAttachment } from './vim/attachVim.js'
import { openNativeEditorContextMenu } from './vim/nativeContextMenu.js'
import { editorVimSurfaceKey } from './vim/vimSurfaceKeys.js'
import { IVimInputMethodService } from '../../../shared/ipc/vimInputMethodService.js'
import { IVimModeService } from '../../services/vim/vimModeService.js'
import {
  affectsBridgedEditorOption,
  buildBridgedEditorOptions,
} from './monaco/editorOptionsFromConfig.js'
import { languageForResource } from '../files/resourceLanguage.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import {
  DIFF_EDITOR_LAYOUT_KEY,
  diffEditorLayoutOptions,
} from '../../services/editor/diffEditorLayout.js'
import {
  acquireDiffModels,
  discardDiffModels,
  storeDiffModels,
} from '../../services/editor/diffModelCache.js'
import { applyMinimalTextEdit } from '../../services/editor/minimalModelEdit.js'
import { wireDiffEditorViewState, type DiffEditorViewStateWiring } from './diffEditorViewState.js'
import { syncEditorFocusContext } from '../../services/editor/editorFocus.js'
import { EditorGroupContext } from './EditorGroupContext.js'
import { diffModelUri } from './diffModelUri.js'
import {
  EDITOR_FONT_FAMILY_DEFAULT,
  type LanguageFontsMap,
  normalizeFontFamily,
  resolveLanguageFonts,
} from '../../services/configuration/fontDefaults.js'
import styles from './DiffEditor.module.css'

// Monotonically increasing id allocated for every NEWLY CREATED diff model pair,
// used to qualify its two model URIs. Allocate per creation, not per mount: this
// component is reused across input swaps (EditorGroupView has no key for `diff`),
// and the outgoing pair stays alive in diffModelCache. Two cross-file diffs of the
// same left resource (A↔B then A↔C) have different input ids but the same
// originalUri, so a per-mount qualifier would recreate a live URI and throw
// "Cannot add model because it already exists!". Per-creation also keeps two live
// mounts in different groups distinct, and costs nothing on cache hits.
let nextDiffEditorModelQualifier = 0

function getEditorFontOptions(
  configService: IConfigurationService,
  languageId: string,
): { fontFamily: string; fontSize: number } {
  const raw = configService.get<number>('editor.fontSize')
  const globalSize = typeof raw === 'number' ? raw : 14
  const globalFamily = normalizeFontFamily(
    configService.get('editor.fontFamily'),
    EDITOR_FONT_FAMILY_DEFAULT,
  )
  const map = configService.getMerged<LanguageFontsMap>('editor.languageFonts') ?? {}
  return resolveLanguageFonts(globalFamily, globalSize, map, languageId)
}

export function DiffEditor({ input }: { input: IEditorInput }) {
  const diffInput = input as DiffEditorInput
  const configService = useService(IConfigurationService)
  const contextKeyService = useService(IContextKeyService)
  const groupsService = useService(IEditorGroupsService)
  // Optional so the diff-editor unit tests (which build a minimal service
  // container) keep running without the Vim kernel; the real workbench always
  // provides both.
  const vimModeService = useOptionalService(IVimModeService)
  const vimInputMethodService = useOptionalService(IVimInputMethodService)
  const commandService = useOptionalService(ICommandService)
  const group = useContext(EditorGroupContext)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const originalModelRef = useRef<monaco.editor.ITextModel | null>(null)
  const modifiedModelRef = useRef<monaco.editor.ITextModel | null>(null)
  const diffLanguageRef = useRef<string>('plaintext')
  // Whether the currently-mounted modified model is the editable shared model
  // (true) or a read-only snapshot (false). Lets the content-refresh handler skip
  // the modified side when a liveModified flip rebuilds the models.
  const modifiedModelEditableRef = useRef(false)
  const [modifiedEditable, setModifiedEditable] = useState(diffInput.modifiedEditable)
  // Holds the current view-state wiring so the create-effect cleanup can flush it
  // (persist scroll/cursor) *before* it disposes the Monaco instance — otherwise,
  // on unmount, React runs the create-effect cleanup first and disposes the editor,
  // leaving the set-model effect's later flush reading a dead editor (empty state →
  // scroll reset when switching diff↔file and back).
  const viewStateRef = useRef<DiffEditorViewStateWiring | null>(null)
  // The Vim attachment must go before the editor it observes: React runs the
  // create-effect cleanup (which disposes the editor) ahead of the set-model one.
  const vimRef = useRef<VimAttachment | null>(null)
  const [monacoNs, setMonacoNs] = useState<typeof monaco | null>(null)
  const [contextMenuState, setContextMenuState] = useState<EditorContextMenuState | null>(null)
  const panePending = usePendingActivity(pendingPaneSurface(diffInput.id))

  // Load Monaco on demand.
  useEffect(() => {
    let cancelled = false
    void MonacoLoader.ensureInitialized().then((m) => {
      if (!cancelled) setMonacoNs(m)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Create the diff editor instance once Monaco is ready.
  useEffect(() => {
    if (!monacoNs || !containerRef.current) return
    const detachMouseNavigation = attachEditorMouseNavigation(
      containerRef.current,
      (direction) => {
        diffEditorRef.current?.goToDiff(direction)
      },
      () => {
        const editor = diffEditorRef.current
        return editor
          ? [editor.getOriginalEditor().getDomNode(), editor.getModifiedEditor().getDomNode()]
          : []
      },
    )
    const ed = monacoNs.editor.createDiffEditor(containerRef.current, {
      automaticLayout: true,
      editContext: true,
      // All user-configured editor.* options (incl. wordWrap). Spread first so
      // the bespoke font options below win.
      ...buildBridgedEditorOptions(configService),
      ...getEditorFontOptions(configService, diffLanguageRef.current),
      readOnly: true,
      originalEditable: false,
      ...diffEditorLayoutOptions(configService),
      scrollBeyondLastLine: false,
      unicodeHighlight: {
        nonBasicASCII: false,
        allowedLocales: { _os: true, _vscode: true, 'zh-hans': true, 'zh-hant': true },
      },
    })
    diffEditorRef.current = ed
    const hoverGuard = MonacoLoader.trackEditorDispose(ed)
    return () => {
      detachMouseNavigation.dispose()
      // Flush the current view state while the editor is still live (persist
      // scroll/cursor), then dispose. The set-model effect's cleanup runs after
      // this one on unmount and would otherwise flush against a dead editor.
      viewStateRef.current?.dispose()
      viewStateRef.current = null
      vimRef.current?.dispose()
      vimRef.current = null
      hoverGuard.dispose()
      ed.dispose()
      diffEditorRef.current = null
    }
  }, [monacoNs, configService])

  // Apply config changes to the live diff editor.
  useEffect(() => {
    const disposable = configService.onDidChangeConfiguration((e) => {
      const options: monaco.editor.IDiffEditorOptions = {}
      if (
        e.affectsConfiguration('editor.fontSize') ||
        e.affectsConfiguration('editor.fontFamily') ||
        e.affectsConfiguration('editor.languageFonts')
      ) {
        const { fontFamily, fontSize } = getEditorFontOptions(
          configService,
          diffLanguageRef.current,
        )
        options.fontFamily = fontFamily
        options.fontSize = fontSize
      }
      if (affectsBridgedEditorOption(e)) {
        Object.assign(options, buildBridgedEditorOptions(configService))
      }
      if (e.affectsConfiguration(DIFF_EDITOR_LAYOUT_KEY)) {
        Object.assign(options, diffEditorLayoutOptions(configService))
      }
      if (Object.keys(options).length > 0) diffEditorRef.current?.updateOptions(options)
    })
    return () => disposable.dispose()
  }, [configService])

  // Closing a diff drops its remembered Vim mode, like a file editor tab.
  useEffect(() => {
    if (group === null) return undefined
    const subscription = group.onDidChangeModel?.((event) => {
      const closed =
        event.kind === 'close'
          ? event.editor
          : event.kind === 'replace' || event.kind === 'previewReplace'
            ? event.replacedEditor
            : undefined
      if (closed !== undefined) {
        vimModeService?.forgetSurface(editorVimSurfaceKey(group.id, closed.id))
      }
    })
    return () => subscription?.dispose()
  }, [group, vimModeService])

  // Set the diff model when the input changes, and wire viewState save/restore.
  useEffect(() => {
    if (!monacoNs || !diffEditorRef.current) return
    const ed = diffEditorRef.current

    const language = languageForResource(diffInput.originalUri)
    const modifiedLanguage = languageForResource(diffInput.modifiedUri)
    diffLanguageRef.current = modifiedLanguage

    let originalModel: monaco.editor.ITextModel
    let modifiedModel: monaco.editor.ITextModel
    if (modifiedEditable) {
      // Editable: the modified side IS the file's shared model. Drop any cached
      // snapshot pair so a flip back to read-only rebuilds fresh snapshot models.
      discardDiffModels(diffInput.id)
      const qualifier = `d${nextDiffEditorModelQualifier++}`
      originalModel = monacoNs.editor.createModel(
        diffInput.originalContent,
        language,
        monacoNs.Uri.parse(diffModelUri(diffInput.originalUri, 'original', qualifier).toString()),
      )
      modifiedModel = diffInput.acquireModifiedModel()
    } else {
      // Reopening a diff (Ctrl+Shift+T, or switching back to an unmounted tab)
      // reuses the cached live model pair — skipping two createModel + full
      // tokenization passes plus a fresh diff computation, and sparing the
      // unmount path a synchronous multi-MB model teardown.
      const cached = acquireDiffModels(diffInput.id, {
        originalText: diffInput.originalContent,
        modifiedText: diffInput.modifiedContent,
      })
      // Fresh qualifier per build: the outgoing input's pair may still be live in
      // diffModelCache under a different id but the same originalUri.
      const qualifier = `d${nextDiffEditorModelQualifier++}`
      originalModel =
        cached?.original ??
        monacoNs.editor.createModel(
          diffInput.originalContent,
          language,
          monacoNs.Uri.parse(diffModelUri(diffInput.originalUri, 'original', qualifier).toString()),
        )
      modifiedModel =
        cached?.modified ??
        monacoNs.editor.createModel(
          diffInput.modifiedContent,
          modifiedLanguage,
          monacoNs.Uri.parse(diffModelUri(diffInput.modifiedUri, 'modified', qualifier).toString()),
        )
    }
    ed.setModel({ original: originalModel, modified: modifiedModel })
    ed.updateOptions({
      readOnly: !modifiedEditable,
      ...getEditorFontOptions(configService, modifiedLanguage),
    })
    originalModelRef.current = originalModel
    modifiedModelRef.current = modifiedModel
    modifiedModelEditableRef.current = modifiedEditable
    const viewState = wireDiffEditorViewState(ed, {
      groupId: group?.id,
      resourceKey: diffInput.resource.toString(),
      sharedCursorUri: diffInput.originalUri.toString(),
      awaitingContent: diffInput.awaitingContent,
    })
    viewStateRef.current = viewState
    const contentReadySub = diffInput.onDidContentReady((contentChanged) => {
      viewState.contentReady(contentChanged)
    })
    DiffEditorRegistry.register(
      diffInput,
      ed,
      group?.id,
      modifiedEditable ? viewState.revealModifiedSelection : undefined,
    )
    const contextMenu =
      group && commandService && containerRef.current
        ? attachDiffContextMenu(
            containerRef.current,
            ed,
            diffInput,
            group.id,
            monacoNs,
            commandService,
            contextKeyService,
            setContextMenuState,
          )
        : undefined

    // Vim on the modified side, whether the right pane is the live working-tree
    // buffer or a read-only snapshot (commit changes, timeline revisions, depot
    // blobs, Explorer compare). The controller refuses write commands through
    // `isReadOnly` while motions / search / yank / ]c / [c keep working; the
    // original side stays a plain viewer.
    const vimSurfaceKey = (): string => editorVimSurfaceKey(group?.id, diffInput.id)
    let vim: VimAttachment | undefined
    if (vimModeService !== undefined && vimInputMethodService !== undefined) {
      const modifiedEditor = ed.getModifiedEditor()
      vim = attachVim({
        editor: modifiedEditor,
        surfaceKey: vimSurfaceKey,
        configService,
        contextKeyService,
        vimModeService,
        inputMethodService: vimInputMethodService,
        getLineHeight: () =>
          modifiedEditor.getOption(MonacoLoader.get().editor.EditorOption.lineHeight),
        showContextMenu: (anchor) =>
          contextMenu?.openAtCursor(modifiedEditor, {
            lineNumber: anchor.line,
            column: anchor.column,
          }) ??
          openNativeEditorContextMenu(modifiedEditor, monacoNs.editor.EditorOption.contextmenu),
        isReadOnly: () =>
          modifiedEditor.getOption(MonacoLoader.get().editor.EditorOption.readOnly) === true,
        ...(commandService !== undefined
          ? {
              executeCommand: (id: string, args?: unknown) =>
                commandService.executeCommand(id, args),
              executeSymbolNavigation: (id: string) => {
                const model = modifiedEditor.getModel()
                if (group && model)
                  return commandService.executeCommand(id, {
                    input: diffInput,
                    groupId: group.id,
                    editor: modifiedEditor,
                    model,
                  })
              },
            }
          : {}),
      })
      vimRef.current = vim
    }
    // Focus does not move on an in-place model swap, so republish the surface
    // while the modified side owns the keyboard (mode memory is per input).
    if (
      vim !== undefined &&
      vimModeService !== undefined &&
      ed.getModifiedEditor().hasTextFocus()
    ) {
      const key = vimSurfaceKey()
      vimModeService.activateSurface({
        surfaceKey: key,
        kind: 'editor',
        id: key,
        defaultMode: 'normal',
      })
    }

    // Monaco loads asynchronously, so the group's synchronous focus attempt (in
    // EditorGroupView) ran before this instance existed. Mirror the file editor:
    // once registered, pull focus to the modified side if we're the active editor
    // and the open didn't ask to preserve focus (Space-preview from the SCM list).
    const activeGroup = groupsService.activeGroup
    if (activeGroup.activeEditor === diffInput && !activeGroup.lastActivationPreservedFocus) {
      ed.focus()
      syncEditorFocusContext(contextKeyService)
      queueMicrotask(() => syncEditorFocusContext(contextKeyService))
    }

    return () => {
      contentReadySub.dispose()
      // On an input swap (editor stays live) this flushes the outgoing diff's
      // state. On unmount the create-effect cleanup already ran first, flushing
      // and nulling the ref; guard so we don't flush a second time against the
      // now-disposed editor (which would overwrite the good state with an empty one).
      if (viewStateRef.current === viewState) {
        viewState.dispose()
        viewStateRef.current = null
      }
      DiffEditorRegistry.unregister(diffInput, ed)
      contextMenu?.dispose()
      vim?.dispose()
      if (vimRef.current === vim) vimRef.current = null
      if (group !== null && groupsService.groups?.includes?.(group) === false) {
        // The whole group is going away (its closeAll event carries no editor).
        vimModeService?.forgetSurface(vimSurfaceKey())
      }
      // create-effect cleanup may have already disposed the instance (React runs
      // effect cleanups in declaration order), so guard against a disposed editor.
      diffEditorRef.current?.setModel(null)
      originalModelRef.current = null
      modifiedModelRef.current = null
      if (modifiedEditable) {
        // The shared model is owned (refcounted) by this component, not the input —
        // never dispose or cache it. Only the original snapshot dies here. Release
        // our ref AFTER setModel(null) detaches the widget: the input's release is
        // what drops the refcount to zero and disposes the model, and a
        // DiffEditorWidget asserts if its model is disposed while still attached.
        originalModel.dispose()
        diffInput.releaseModifiedModel()
      } else {
        // Hand the pair to the LRU instead of disposing: reopening this diff is
        // then model-free, and the synchronous teardown of two potentially huge
        // TextModels leaves the unmount commit (the cache disposes on eviction).
        storeDiffModels(diffInput.id, originalModel, modifiedModel)
      }
    }
  }, [
    monacoNs,
    diffInput,
    modifiedEditable,
    group,
    configService,
    groupsService,
    contextKeyService,
    vimModeService,
    vimInputMethodService,
    commandService,
  ])

  // Refresh both sides in place when the input's content changes (e.g. the file
  // is reverted via SCM discard). The diffInput instance is mutated, so the
  // set-model effect above won't re-run — update the live models directly. A
  // liveModified flip rebuilds the models via that effect instead, so the
  // modified side is skipped here (its ref still points at the old model).
  useEffect(() => {
    setModifiedEditable(diffInput.modifiedEditable)
    const disposable = diffInput.onDidChangeContent(() => {
      setModifiedEditable(diffInput.modifiedEditable)
      const originalModel = originalModelRef.current
      if (originalModel && originalModel.getValue() !== diffInput.originalContent) {
        originalModel.setValue(diffInput.originalContent)
      }
      const modifiedModel = modifiedModelRef.current
      if (!modifiedModel || modifiedModel.isDisposed()) return
      if (diffInput.modifiedEditable !== modifiedModelEditableRef.current) return
      if (diffInput.modifiedEditable) {
        // The shared model holds the user's live edits; only push a clean
        // in-place refresh (e.g. an SCM discard). A minimal edit preserves
        // undo/redo, folding and the cursor — setValue would wipe them.
        if (!diffInput.isDirty && modifiedModel.getValue() !== diffInput.modifiedContent) {
          applyMinimalTextEdit(modifiedModel, diffInput.modifiedContent)
        }
      } else if (modifiedModel.getValue() !== diffInput.modifiedContent) {
        modifiedModel.setValue(diffInput.modifiedContent)
      }
    })
    return () => disposable.dispose()
  }, [diffInput])

  if (!monacoNs) {
    return (
      <div className={styles['diffEditor']} data-testid="diff-editor">
        <div className={styles['diffEditorLoading']}>
          {localize('editor.loading', 'Loading editor…')}
        </div>
      </div>
    )
  }

  return (
    <div className={styles['diffEditor']} data-testid="diff-editor">
      <div ref={containerRef} className={styles['monacoContainer']} />
      {panePending ? (
        <div className={styles['pendingOverlay']} data-testid="diff-pending">
          <LoadingPlaceholder label={panePending.label} />
        </div>
      ) : null}
      {contextMenuState && (
        <ListMenu
          items={contextMenuState.entries}
          anchor={contextMenuState.anchor}
          autoFocusFirst={contextMenuState.keyboard}
          renderIcon={renderMenuIcon}
          targetDocument={contextMenuState.targetDocument}
          onClose={() => setContextMenuState(null)}
        />
      )}
    </div>
  )
}
