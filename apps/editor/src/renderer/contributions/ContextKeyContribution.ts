/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Sets up the standard ContextKeys consumed by built-in commands and menus:
 *   - isWindows / isMac / isLinux  (platform identity)
 *   - activityBarVisible / sideBarVisible / secondarySideBarVisible / panelVisible  (Part visibility)
 *   - activeEditorId / hasActiveEditor                          (editor state)
 *   - activeEditorLanguageId / activeEditorTypeId                (active editor attributes)
 *   - inKeybindings                                              (active editor is Keyboard Shortcuts)
 *   - isInDiffEditor                                              (active editor is a diff)
 *   - textCompareEditorVisible                                   (view-target editor is a diff)
 *   - acpSessionHasAutomation                                    (active session was trigger-started)
 *   - editorFocus                                                (Monaco widget DOM focus)
 *   - editorTextFocus                                            (Monaco text input focus)
 *   - acpPromptInputFocused                                      (ACP session prompt input focus)
 *   - findWidgetVisible                                          (Monaco find widget revealed)
 *   - editorColumnSelection                                      (Monaco column-selection mode)
 *   - editorLangId / editorReadonly                              (active editor attributes, monaco parity)
 *   - editorHasDefinitionProvider                               (definition provider for active lang)
 *   - editorHasImplementationProvider                           (impl provider for active lang)
 *   - editorHasReferenceProvider                                (reference provider for active lang)
 *   - editorHasCodeActionsProvider / isInEmbeddedEditor / inReferenceSearchEditor (seeded false)
 *   - editorPartMultipleEditorGroups / editorIsOpen
 *   - groupEditorsCount / activeEditorGroupIndex / activeEditorGroupEmpty
 *   - activeEditorIsFirstInGroup / activeEditorIsLastInGroup / activeEditorIsDirty
 *   - isAuxiliaryEditorWindow                                    (focused part is an auxiliary window)
 *   - hasOtherEditorWindows                                      (a second workbench window exists)
 *   - workbenchReady / workbenchRestored                        (lifecycle gates)
 *
 *  The per-view key (`view`) is NOT set here — it lives on per-view scoped
 *  ContextKeyServices owned by `ViewPane` / `ViewContainerHeader` / `SideBar`,
 *  so `MenuId.ViewTitle` actions resolve independently for each view.
 *--------------------------------------------------------------------------------------------*/

import {
  autorun,
  Disposable,
  DisposableStore,
  EditorInput,
  IContextKeyService,
  IEditorGroupsService,
  IEditorService,
  IHostService,
  ILayoutService,
  ILifecycleService,
  IWorkspaceService,
  IWorkbenchContribution,
  LifecyclePhase,
  PartId,
  REMOTE_SCHEME,
  isWslAuthority,
} from '@universe-editor/platform'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { UntitledEditorInput } from '../services/editor/UntitledEditorInput.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { KeybindingsEditorInput } from '../services/editor/KeybindingsEditorInput.js'
import { DiffEditorInput } from '../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../services/editor/DiffEditorRegistry.js'
import { MergeEditorInput } from '../services/editor/MergeEditorInput.js'
import { AcpSessionEditorInput } from '../services/acp/session/acpSessionEditorInput.js'
import { ILanguageFeaturesService } from '../services/languageFeatures/LanguageFeaturesService.js'
import { IWorkbenchWindowService } from '../services/windows/workbenchWindowService.js'
import { IEditorViewTargetService } from '../services/editor/EditorViewTargetService.js'
import {
  getPaneContext,
  symbolProviderKeys,
} from '../workbench/editor/monaco/editorKeybindingContext.js'

export class ContextKeyContribution extends Disposable implements IWorkbenchContribution {
  constructor(
    @IContextKeyService contextKeyService: IContextKeyService,
    @IHostService hostService: IHostService,
    @ILayoutService layoutService: ILayoutService,
    @IEditorService editorService: IEditorService,
    @IEditorGroupsService editorGroupsService: IEditorGroupsService,
    @ILifecycleService lifecycleService: ILifecycleService,
    @ILanguageFeaturesService languageFeaturesService: ILanguageFeaturesService,
    @IWorkspaceService workspaceService: IWorkspaceService,
    @IWorkbenchWindowService workbenchWindowService: IWorkbenchWindowService,
    @IEditorViewTargetService viewTargetService?: IEditorViewTargetService,
  ) {
    super()

    // -- platform keys (constant for the session)
    const platform = hostService.platform
    contextKeyService.createKey<boolean>('isWindows', platform === 'win32')
    contextKeyService.createKey<boolean>('isMac', platform === 'darwin')
    contextKeyService.createKey<boolean>('isLinux', platform === 'linux')

    // -- remote workspace keys
    const isRemoteWorkspace = contextKeyService.createKey<boolean>('isRemoteWorkspace', false)
    const remoteRevealInOsSupported = contextKeyService.createKey<boolean>(
      'remoteRevealInOsSupported',
      false,
    )
    const syncRemoteKeys = () => {
      const folder = workspaceService.current?.folder
      const remote = folder !== undefined && folder.scheme === REMOTE_SCHEME
      isRemoteWorkspace.set(remote)
      remoteRevealInOsSupported.set(
        remote && folder !== undefined && platform === 'win32' && isWslAuthority(folder.authority),
      )
    }
    this._register(workspaceService.onDidChangeWorkspace(syncRemoteKeys))
    syncRemoteKeys()

    // -- Part visibility keys
    const activityBarVisible = contextKeyService.createKey<boolean>('activityBarVisible', false)
    const sideBarVisible = contextKeyService.createKey<boolean>('sideBarVisible', false)
    const secondarySideBarVisible = contextKeyService.createKey<boolean>(
      'secondarySideBarVisible',
      false,
    )
    const panelVisible = contextKeyService.createKey<boolean>('panelVisible', false)
    this._register(
      autorun((reader) => {
        const visible = layoutService.visible.read(reader)
        activityBarVisible.set(visible[PartId.ActivityBar])
        sideBarVisible.set(visible[PartId.SideBar])
        secondarySideBarVisible.set(visible[PartId.SecondarySideBar])
        panelVisible.set(visible[PartId.Panel])
      }),
    )

    // -- editor state keys
    const activeEditorId = contextKeyService.createKey<string>('activeEditorId', undefined)
    const hasActiveEditor = contextKeyService.createKey<boolean>('hasActiveEditor', false)
    const activeEditorLanguageId = contextKeyService.createKey<string>('activeEditorLanguageId', '')
    const activeEditorTypeId = contextKeyService.createKey<string>('activeEditorTypeId', '')
    const isInDiffEditor = contextKeyService.createKey<boolean>('isInDiffEditor', false)
    // Mirrors the per-group scoped key of the same name (useEditorGroupScopedContextKey).
    // Menu `when` resolves against that scoped service, but keybindings and
    // preconditions resolve against this root one — a scoped-only key reads as
    // unset there, which silently kills the shortcut while the title-bar button
    // keeps working.
    const diffEditorHasOpenableFile = contextKeyService.createKey<boolean>(
      'diffEditorHasOpenableFile',
      false,
    )
    // Mirrors the per-group scoped key of the same name (editorScopedContextValues).
    // The command palette resolves `when` against this root one, so "View Trigger
    // Run Report" stays listed only while a trigger-started session is in front.
    const acpSessionHasAutomation = contextKeyService.createKey<boolean>(
      'acpSessionHasAutomation',
      false,
    )
    const isInMergeEditor = contextKeyService.createKey<boolean>('isInMergeEditor', false)
    // True while the Keyboard Shortcuts editor is the active editor.
    const inKeybindings = contextKeyService.createKey<boolean>('inKeybindings', false)
    const textCompareEditorVisible = contextKeyService.createKey<boolean>(
      'textCompareEditorVisible',
      false,
    )
    this._register(
      autorun((reader) => {
        const editor = editorService.activeEditor.read(reader)
        // A diff previewed from a list lands in the open-target editor surface
        // (often an auxiliary window) while focus stays in the list. Hunk
        // navigation must still target it, so "compare editor visible" follows
        // the view target too — unlike `isInDiffEditor`, which stays focused-only.
        const viewTargetEditor = viewTargetService?.targetEditor.read(reader)
        if (editor) {
          activeEditorId.set(editor.id)
          hasActiveEditor.set(true)
        } else {
          activeEditorId.reset()
          hasActiveEditor.set(false)
        }
        activeEditorTypeId.set(editor instanceof EditorInput ? editor.typeId : '')
        inKeybindings.set(
          editor instanceof EditorInput && editor.typeId === KeybindingsEditorInput.TYPE_ID,
        )
        const isDiff = editor instanceof DiffEditorInput
        isInDiffEditor.set(isDiff)
        diffEditorHasOpenableFile.set(isDiff && editor.openableResource !== undefined)
        isInMergeEditor.set(editor instanceof MergeEditorInput)
        textCompareEditorVisible.set(isDiff || viewTargetEditor instanceof DiffEditorInput)
        acpSessionHasAutomation.set(
          editor instanceof AcpSessionEditorInput ? editor.hasAutomation.read(reader) : false,
        )
      }),
    )

    // Mirror the active pane's Monaco context. Before it mounts, the file input
    // and the project language registry already know its language and providers.
    //   editorLangId      — active editor language (monaco: editorLangId)
    //   editorReadonly    — active editor is read-only (monaco: editorReadonly)
    //   editorHasDefinitionProvider — a definition provider is registered for the lang
    //   editorHasImplementationProvider — a provider is registered for the lang
    //   editorHasReferenceProvider — a reference provider is registered for the lang
    //   editorHasCodeActionsProvider    — seeded false; the project has no code-
    //     action provider layer yet, so no data source exists to flip it on.
    //   isInEmbeddedEditor / inReferenceSearchEditor — always false in the main
    //     editor; both are only true inside monaco's embedded/peek widgets, which
    //     maintain their own scoped context-key service.
    const editorLangId = contextKeyService.createKey<string>('editorLangId', '')
    const editorReadonly = contextKeyService.createKey<boolean>('editorReadonly', false)
    const editorTextFocus = contextKeyService.createKey<boolean>('editorTextFocus', false)
    const fileEditorTextFocus = contextKeyService.createKey<boolean>('fileEditorTextFocus', false)
    const extensionTextEditorFocus = contextKeyService.createKey<boolean>(
      'extensionTextEditorFocus',
      false,
    )
    const diffEditorTextFocus = contextKeyService.createKey<boolean>('diffEditorTextFocus', false)
    const diffNavigation = contextKeyService.createKey<boolean>(
      'diffEditorHasSymbolNavigation',
      false,
    )
    const editorHasDeclarationProvider = contextKeyService.createKey<boolean>(
      'editorHasDeclarationProvider',
      false,
    )
    const editorHasTypeDefinitionProvider = contextKeyService.createKey<boolean>(
      'editorHasTypeDefinitionProvider',
      false,
    )
    const editorHasDefinitionProvider = contextKeyService.createKey<boolean>(
      'editorHasDefinitionProvider',
      false,
    )
    const editorHasImplementationProvider = contextKeyService.createKey<boolean>(
      'editorHasImplementationProvider',
      false,
    )
    const editorHasReferenceProvider = contextKeyService.createKey<boolean>(
      'editorHasReferenceProvider',
      false,
    )
    const editorHasRenameProvider = contextKeyService.createKey<boolean>(
      'editorHasRenameProvider',
      false,
    )
    const editorHasDocumentFormattingProvider = contextKeyService.createKey<boolean>(
      'editorHasDocumentFormattingProvider',
      false,
    )
    const editorHasDocumentSelectionFormattingProvider = contextKeyService.createKey<boolean>(
      'editorHasDocumentSelectionFormattingProvider',
      false,
    )
    contextKeyService.createKey<boolean>('editorHasCodeActionsProvider', false)
    contextKeyService.createKey<boolean>('isInEmbeddedEditor', false)
    contextKeyService.createKey<boolean>('inReferenceSearchEditor', false)

    let paneContext: ReturnType<typeof getPaneContext>
    let hadDiffFocus = false
    const syncLanguageFeatureKeys = () => {
      const editor = editorService.activeEditor.get()
      const groupId = editorGroupsService.activeGroup.id
      const file =
        editor instanceof EditorInput ? FileEditorRegistry.get(editor, groupId) : undefined
      const fileFocused = file?.hasTextFocus() === true
      fileEditorTextFocus.set(fileFocused)
      extensionTextEditorFocus.set(
        fileFocused && (editor instanceof FileEditorInput || editor instanceof UntitledEditorInput),
      )
      const diff = editor instanceof DiffEditorInput
      const pane = diff ? DiffEditorRegistry.getSymbolNavigationEditor(editor, groupId) : undefined
      // Claim symbol defaults on a snapshot before Monaco's local dispatcher can re-run them.
      const widget = diff ? DiffEditorRegistry.get(editor, groupId) : undefined
      diffEditorTextFocus.set(
        !!(
          widget?.getOriginalEditor().hasTextFocus() || widget?.getModifiedEditor().hasTextFocus()
        ),
      )
      diffNavigation.set(pane !== undefined)
      if (diff || hadDiffFocus) {
        hadDiffFocus = !!pane?.hasTextFocus()
        editorTextFocus.set(hadDiffFocus || fileFocused)
      }
      const lang =
        editor instanceof FileEditorInput
          ? editor.language
          : (pane?.getModel()?.getLanguageId() ?? '')
      editorLangId.set(lang)
      activeEditorLanguageId.set(lang)
      editorReadonly.set(editor instanceof FileEditorInput ? editor.isReadonly : diff && !pane)
      const context = !diff || pane ? paneContext : undefined
      editorHasDeclarationProvider.set(
        context?.getContextKeyValue('editorHasDeclarationProvider') === true,
      )
      editorHasTypeDefinitionProvider.set(
        context?.getContextKeyValue('editorHasTypeDefinitionProvider') === true,
      )
      editorHasDefinitionProvider.set(
        context?.getContextKeyValue('editorHasDefinitionProvider') ??
          (lang !== '' && languageFeaturesService.hasDefinitionProvider(lang)),
      )
      editorHasImplementationProvider.set(
        context?.getContextKeyValue('editorHasImplementationProvider') ??
          (lang !== '' && languageFeaturesService.hasImplementationProvider(lang)),
      )
      editorHasReferenceProvider.set(
        context?.getContextKeyValue('editorHasReferenceProvider') ??
          (lang !== '' && languageFeaturesService.hasReferenceProvider(lang)),
      )
      editorHasRenameProvider.set(
        context?.getContextKeyValue('editorHasRenameProvider') ??
          (lang !== '' && languageFeaturesService.hasRenameProvider(lang)),
      )
      editorHasDocumentFormattingProvider.set(
        context?.getContextKeyValue('editorHasDocumentFormattingProvider') ??
          (lang !== '' && languageFeaturesService.hasDocumentFormattingProvider(lang)),
      )
      editorHasDocumentSelectionFormattingProvider.set(
        context?.getContextKeyValue('editorHasDocumentSelectionFormattingProvider') ??
          (lang !== '' && languageFeaturesService.hasDocumentRangeFormattingProvider(lang)),
      )
    }
    const languageStore = this._register(new DisposableStore())
    const bindLanguageKeys = () => {
      languageStore.clear()
      paneContext = undefined
      const editor = editorService.activeEditor.get()
      const groupId = editorGroupsService.activeGroup.id
      const diff =
        editor instanceof DiffEditorInput ? DiffEditorRegistry.get(editor, groupId) : undefined
      const pane =
        diff?.getModifiedEditor() ??
        (editor instanceof EditorInput ? FileEditorRegistry.get(editor, groupId) : undefined)
      for (const child of diff
        ? [diff.getOriginalEditor(), diff.getModifiedEditor()]
        : pane
          ? [pane]
          : []) {
        languageStore.add(child.onDidFocusEditorText(syncLanguageFeatureKeys))
        languageStore.add(child.onDidBlurEditorText(syncLanguageFeatureKeys))
      }
      if (pane) {
        languageStore.add(pane.onDidChangeModelLanguage(syncLanguageFeatureKeys))
        languageStore.add(pane.onDidChangeModel(syncLanguageFeatureKeys))
      }
      if (editor instanceof FileEditorInput) {
        languageStore.add(editor.onDidChangeLanguage(syncLanguageFeatureKeys))
      }
      paneContext = pane && getPaneContext(pane)
      if (paneContext) {
        languageStore.add(
          paneContext.onDidChangeContext((event) => {
            if (event.affectsSome(symbolProviderKeys)) syncLanguageFeatureKeys()
          }),
        )
      }
      syncLanguageFeatureKeys()
    }
    this._register(
      autorun((reader) => {
        editorService.activeEditor.read(reader)
        bindLanguageKeys()
      }),
    )
    this._register(editorGroupsService.onDidActiveGroupChange(bindLanguageKeys))
    for (const registry of [FileEditorRegistry, DiffEditorRegistry]) {
      this._register(
        registry.onDidChange((input) => {
          if (input === editorService.activeEditor.get()) bindLanguageKeys()
        }),
      )
    }
    // Provider registrations land asynchronously (LSP spin-up); re-evaluate when
    // the set of providers changes even if the active editor did not.
    this._register(languageFeaturesService.onDidChangeProviders(syncLanguageFeatureKeys))

    // True when a Monaco widget (textarea / find widget / IntelliSense / snippet input)
    // holds DOM focus. Drives ESC routing: when true the global ESC binding bows out
    // so Monaco's own ESC handling (cancel multi-cursor, close find widget, etc.) can
    // fire via natural event bubbling. Seeded here; reconciled from the DOM by
    // services/editor/editorFocus.ts, which FocusContextKeyContribution installs —
    // FileEditor / LogOutputView also write it synchronously from their own widget
    // focus events, and focusEditorInput re-reads it in the same task it moves focus.
    contextKeyService.createKey<boolean>('editorFocus', false)

    // The `vim*` mode/surface keys (vimEnabled, vimMode, vimNormalMode, vimVisualMode, vimSurface,
    // vimSurfaceId, vimTerminalNormalMode) are created by IVimModeService, their
    // only writer, when the service is constructed. Only the search-prompt flag has
    // a different writer (the editor's search controller), so it is seeded here.
    contextKeyService.createKey<boolean>('vimSearchFocused', false)

    // True while the ACP session prompt input (an embedded Monaco editor) holds
    // text focus. Written by PromptMonacoEditor. Deliberately separate from
    // editorTextFocus: commands gated on editorTextFocus assume a real file editor
    // is actionable, so the prompt must not impersonate it.
    contextKeyService.createKey<boolean>('acpPromptInputFocused', false)

    // True when the active Monaco editor has editor.columnSelection enabled.
    // Written by FileEditor from Monaco's live editor option.
    contextKeyService.createKey<boolean>('editorColumnSelection', false)

    // True while Monaco's completion (suggest) widget is open. Monaco keeps this
    // on its own scoped context-key service; FileEditor mirrors it here so global
    // and extension keybindings (e.g. smart Enter/Tab) can yield to accept.
    contextKeyService.createKey<boolean>('suggestWidgetVisible', false)

    // True while Monaco's find widget is revealed. Same scoped-key situation as
    // suggestWidgetVisible; FileEditor mirrors it so keybindings can yield to the
    // widget (e.g. findWordAtCursor's Alt+Down/Alt+Up use `!findWidgetVisible`).
    contextKeyService.createKey<boolean>('findWidgetVisible', false)

    // True while an inline suggestion (ghost text) is visible. Monaco keeps this
    // on the editor's scoped context-key service; FileEditor mirrors it here so
    // our Tab binding (ai.inlineCompletion.commit) can outrank the editor's
    // indent and accept the suggestion.
    contextKeyService.createKey<boolean>('inlineSuggestionVisible', false)

    // Inline-edit (Next Edit Suggestion) keys, mirrored from Monaco's scoped
    // context-key service by FileEditor's bridgeInlineEditState. They drive the
    // Tab arbitration between jumping to and accepting an inline edit (raw key
    // for visibility is `inlineEditIsVisible`, matching Monaco).
    contextKeyService.createKey<boolean>('inlineEditIsVisible', false)
    contextKeyService.createKey<boolean>('cursorAtInlineEdit', false)
    contextKeyService.createKey<boolean>('tabShouldJumpToInlineEdit', false)
    contextKeyService.createKey<boolean>('tabShouldAcceptInlineEdit', false)

    // True when an xterm.js terminal instance holds DOM focus (panel or editor tab).
    // Derived by FocusContextKeyContribution from the document's focused element
    // (a hidden panel terminal never counts).
    contextKeyService.createKey<boolean>('terminalFocus', false)

    // -- group-level editor keys
    const editorPartMultipleEditorGroups = contextKeyService.createKey<boolean>(
      'editorPartMultipleEditorGroups',
      false,
    )
    const editorIsOpen = contextKeyService.createKey<boolean>('editorIsOpen', false)
    const groupEditorsCount = contextKeyService.createKey<number>('groupEditorsCount', 0)
    const activeEditorGroupIndex = contextKeyService.createKey<number>('activeEditorGroupIndex', 0)
    const activeEditorGroupEmpty = contextKeyService.createKey<boolean>(
      'activeEditorGroupEmpty',
      true,
    )
    const activeEditorIsFirstInGroup = contextKeyService.createKey<boolean>(
      'activeEditorIsFirstInGroup',
      false,
    )
    const activeEditorIsLastInGroup = contextKeyService.createKey<boolean>(
      'activeEditorIsLastInGroup',
      false,
    )
    const activeEditorIsDirty = contextKeyService.createKey<boolean>('activeEditorIsDirty', false)
    // VSCode-compatible name: means "the active editor is sticky-pinned"
    // (sticky tabs), not the preview-slot sense of `pinned`.
    const activeEditorIsPinned = contextKeyService.createKey<boolean>('activeEditorIsPinned', false)
    const activeEditorGroupLocked = contextKeyService.createKey<boolean>(
      'activeEditorGroupLocked',
      false,
    )
    // The per-group scoped key of the same name (editorScopedContextValues)
    // gates tab/tab-bar menus against the clicked group; the command palette
    // resolves `when` against this root one, which follows the focused part.
    const isAuxiliaryEditorWindow = contextKeyService.createKey<boolean>(
      'isAuxiliaryEditorWindow',
      false,
    )
    const syncWindowKind = (): void => {
      isAuxiliaryEditorWindow.set(!editorGroupsService.activePart.isMain)
    }
    this._register(editorGroupsService.onDidActivePartChange(syncWindowKind))
    syncWindowKind()

    // Global fact (not a per-tab one): another window exists, so "move/copy
    // into window…" has a destination besides the source window.
    const hasOtherEditorWindows = contextKeyService.createKey<boolean>(
      'hasOtherEditorWindows',
      false,
    )
    const syncWindowCount = (): void => {
      hasOtherEditorWindows.set(workbenchWindowService.windows.length > 1)
    }
    this._register(workbenchWindowService.onDidAddWindow(syncWindowCount))
    this._register(workbenchWindowService.onDidRemoveWindow(syncWindowCount))
    syncWindowCount()

    const syncGroupKeys = () => {
      const active = editorGroupsService.activeGroup
      const allGroups = editorGroupsService.groups
      editorPartMultipleEditorGroups.set(allGroups.length > 1)
      const anyOpen = allGroups.some((g) => g.count > 0)
      editorIsOpen.set(anyOpen)
      groupEditorsCount.set(active.count)
      activeEditorGroupIndex.set(active.index)
      activeEditorGroupEmpty.set(active.count === 0)
      activeEditorGroupLocked.set(active.isLocked)
      const activeEditor = active.activeEditor
      activeEditorIsFirstInGroup.set(activeEditor !== undefined && active.isFirst(activeEditor))
      activeEditorIsLastInGroup.set(activeEditor !== undefined && active.isLast(activeEditor))
      activeEditorIsDirty.set(activeEditor?.isDirty === true)
      activeEditorIsPinned.set(activeEditor !== undefined && active.isSticky(activeEditor))
    }

    // Subscribe to all group / editor mutations.
    const subscribeActiveGroup = () => {
      const group = editorGroupsService.activeGroup
      const a = this._register(group.onDidChangeModel(syncGroupKeys))
      const b = this._register(group.onDidActiveEditorChange(syncGroupKeys))
      return () => {
        a.dispose()
        b.dispose()
      }
    }
    let unsubscribeActive = subscribeActiveGroup()
    this._register({
      dispose: () => unsubscribeActive(),
    })
    this._register(
      editorGroupsService.onDidActiveGroupChange(() => {
        unsubscribeActive()
        unsubscribeActive = subscribeActiveGroup()
        syncGroupKeys()
      }),
    )
    this._register(editorGroupsService.onDidAddGroup(syncGroupKeys))
    this._register(editorGroupsService.onDidRemoveGroup(syncGroupKeys))
    this._register(editorGroupsService.onDidMoveGroup(syncGroupKeys))
    syncGroupKeys()

    // -- lifecycle phase keys
    const workbenchReady = contextKeyService.createKey<boolean>('workbenchReady', false)
    const workbenchRestored = contextKeyService.createKey<boolean>('workbenchRestored', false)
    if (lifecycleService.phase >= LifecyclePhase.Ready) {
      workbenchReady.set(true)
    } else {
      void lifecycleService.when(LifecyclePhase.Ready).then(() => workbenchReady.set(true))
    }
    if (lifecycleService.phase >= LifecyclePhase.Restored) {
      workbenchRestored.set(true)
    } else {
      void lifecycleService.when(LifecyclePhase.Restored).then(() => workbenchRestored.set(true))
    }
  }
}
