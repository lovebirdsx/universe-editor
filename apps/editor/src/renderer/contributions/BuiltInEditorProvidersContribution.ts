/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  BuiltInEditorProvidersContribution — BlockStartup phase.
 *
 *  Registers all built-in editors (provider descriptor + React component) with a
 *  single `registerEditorWithComponent` call each, synchronously, before
 *  WorkspaceRestoreContribution (BlockRestore) calls _restore().
 *
 *  Why BlockStartup: the storage.get() IPC in WorkspaceRestoreContribution
 *  ._restore() resolves faster than a lazily-imported chunk would load, so a
 *  provider registered later arrives too late for deserialisation. BlockStartup
 *  contributions run synchronously as part of setPhase(Ready). React components
 *  are imported eagerly here (as BuiltInViewsContribution already does for
 *  views) — they land in the same bundle chunk, so there is no timing gap.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, type IWorkbenchContribution } from '@universe-editor/platform'
import { registerEditorWithComponent } from '../services/editor/EditorComponentRegistry.js'
import { DiffEditorInput } from '../services/editor/DiffEditorInput.js'
import { MergeEditorInput } from '../services/editor/MergeEditorInput.js'
import { DocEditorInput } from '../services/editor/DocEditorInput.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { KeybindingsEditorInput } from '../services/editor/KeybindingsEditorInput.js'
import { MarkdownPreviewInput } from '../services/editor/MarkdownPreviewInput.js'
import { HtmlPreviewInput } from '../services/editor/HtmlPreviewInput.js'
import { ImageEditorInput } from '../services/editor/ImageEditorInput.js'
import { ReleaseNotesInput } from '../services/editor/ReleaseNotesInput.js'
import { TriggerReportEditorInput } from '../services/triggers/triggerReportEditorInput.js'
import { TriggerManagerEditorInput } from '../services/triggers/triggerManagerEditorInput.js'
import { SettingsEditorInput } from '../services/editor/SettingsEditorInput.js'
import { AiSettingsEditorInput } from '../services/editor/AiSettingsEditorInput.js'
import { MobileDevicesEditorInput } from '../services/editor/MobileDevicesEditorInput.js'
import { ExtensionEditorInput } from '../services/editor/ExtensionEditorInput.js'
import { CustomEditorInput } from '../services/editor/CustomEditorInput.js'
import { WebviewPanelInput } from '../services/editor/WebviewPanelInput.js'
import { WebviewDiffInput } from '../services/editor/WebviewDiffInput.js'
import { SchemaViewerInput } from '../services/editor/SchemaViewerInput.js'
import { TextSnapshotInput } from '../services/editor/TextSnapshotInput.js'
import { StartupPerformanceInput } from '../services/editor/StartupPerformanceInput.js'
import { InteractionPerformanceInput } from '../services/editor/InteractionPerformanceInput.js'
import { ProcessExplorerInput } from '../services/editor/ProcessExplorerInput.js'
import { TerminalEditorInput } from '../services/editor/TerminalEditorInput.js'
import { UntitledEditorInput } from '../services/editor/UntitledEditorInput.js'
import { WelcomeEditorInput } from '../services/editor/WelcomeEditorInput.js'
import { GitGraphEditorInput } from '../services/editor/GitGraphEditorInput.js'
import { PerforceGraphEditorInput } from '../services/editor/PerforceGraphEditorInput.js'
import { PerforceSyncHistoryEditorInput } from '../services/editor/PerforceSyncHistoryEditorInput.js'
import { SwarmReviewEditorInput } from '../services/editor/SwarmReviewEditorInput.js'
import { SwarmDiffEditorInput } from '../services/editor/SwarmDiffEditorInput.js'
import { ChangesReviewEditorInput } from '../services/editor/ChangesReviewEditorInput.js'
import { type EditorComponent } from '../services/editor/EditorComponentRegistry.js'
import { SettingsEditor } from '../workbench/preferences/SettingsEditor.js'
import { AiSettingsEditor } from '../workbench/ai/AiSettingsEditor.js'
import { MobileDevicesEditor } from '../workbench/mobile/MobileDevicesEditor.js'
import { KeybindingsEditor } from '../workbench/keybindings/KeybindingsEditor.js'
import { WelcomeEditor } from '../workbench/editor/WelcomeEditor.js'
import { FileEditor } from '../workbench/editor/FileEditor.js'
import { DiffEditor } from '../workbench/editor/DiffEditor.js'
import { MergeEditor } from '../workbench/editor/MergeEditor.js'
import { MarkdownPreviewEditor } from '../workbench/editor/MarkdownPreviewEditor.js'
import { HtmlPreviewEditor } from '../workbench/editor/HtmlPreviewEditor.js'
import { ImageEditor } from '../workbench/editor/ImageEditor.js'
import { ReleaseNotesEditor } from '../workbench/editor/ReleaseNotesEditor.js'
import { TriggerReportEditor } from '../workbench/triggers/TriggerReportEditor.js'
import { TriggerManagerEditor } from '../workbench/triggers/TriggerManagerEditor.js'
import { StartupPerformanceEditor } from '../workbench/editor/StartupPerformanceEditor.js'
import { InteractionPerformanceEditor } from '../workbench/editor/InteractionPerformanceEditor.js'
import { ProcessExplorerEditor } from '../workbench/editor/ProcessExplorerEditor.js'
import { DocEditor } from '../workbench/editor/DocEditor.js'
import { TerminalEditorView } from '../workbench/editor/TerminalEditorView.js'
import { GitGraphEditor } from '../workbench/gitGraph/GitGraphEditor.js'
import { PerforceGraphEditor } from '../workbench/perforceGraph/PerforceGraphEditor.js'
import { PerforceSyncHistoryEditor } from '../workbench/perforceSyncHistory/PerforceSyncHistoryEditor.js'
import { SwarmReviewEditor } from '../workbench/swarm/SwarmReviewEditor.js'
import { SwarmDiffEditor } from '../workbench/swarm/SwarmDiffEditor.js'
import { ChangesReviewEditor } from '../workbench/changesReview/ChangesReviewEditor.js'
import { ExtensionEditor } from '../workbench/extensions/ExtensionEditor.js'
import { CustomEditorHost } from '../workbench/editor/CustomEditorHost.js'
import { WebviewPanelHost } from '../workbench/editor/WebviewPanelHost.js'

/** Some editors typed with their own input carry a stricter prop than the
 * registry's `{ input: IEditorInput }`; cast at the binding site. */
const asEditor = (c: unknown): EditorComponent => c as EditorComponent

export class BuiltInEditorProvidersContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor() {
    super()
    this._register(
      registerEditorWithComponent(
        { typeId: WelcomeEditorInput.TYPE_ID, deserialize: () => WelcomeEditorInput.deserialize() },
        WelcomeEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: SettingsEditorInput.TYPE_ID,
          deserialize: () => SettingsEditorInput.deserialize(),
        },
        asEditor(SettingsEditor),
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: AiSettingsEditorInput.TYPE_ID,
          deserialize: () => AiSettingsEditorInput.deserialize(),
        },
        asEditor(AiSettingsEditor),
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: MobileDevicesEditorInput.TYPE_ID,
          deserialize: () => MobileDevicesEditorInput.deserialize(),
        },
        asEditor(MobileDevicesEditor),
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: ExtensionEditorInput.TYPE_ID,
          deserialize: (data) => ExtensionEditorInput.deserialize(data as string),
        },
        ExtensionEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: CustomEditorInput.TYPE_ID,
          deserialize: (data) => CustomEditorInput.deserialize(data),
        },
        CustomEditorHost,
      ),
    )
    // Both sides' bytes are persisted (base64), so a closed webview diff can be
    // rebuilt from history / Ctrl+Shift+T / workspace restore. CustomEditorHost
    // re-activates the owning extension on mount. Shares the CustomEditorHost
    // component with customEditor.
    this._register(
      registerEditorWithComponent(
        {
          typeId: WebviewDiffInput.TYPE_ID,
          componentKey: 'customEditor',
          deserialize: (data) => WebviewDiffInput.deserialize(data),
        },
        CustomEditorHost,
      ),
    )
    // Transient like WebviewDiffInput — an extension-owned webview panel
    // (`window.createWebviewPanel`) carries no file and there is no
    // WebviewPanelSerializer in this first cut, so a restored window drops the
    // tab (the extension can recreate it on next activation). Rendered by the
    // dedicated WebviewPanelHost (no open/resolve — the model already exists).
    this._register(
      registerEditorWithComponent({ typeId: WebviewPanelInput.TYPE_ID }, WebviewPanelHost),
    )
    // Transient read-only schema viewer — no deserialize: it carries in-memory
    // schema text that isn't persisted, so a restored window simply drops it.
    // Rendered by the file editor.
    this._register(
      registerEditorWithComponent(
        { typeId: SchemaViewerInput.TYPE_ID, componentKey: 'file' },
        FileEditor,
      ),
    )
    // Transient read-only text snapshot — history/Swarm contents that have no
    // working-tree file. No deserialize: a restored window drops the tab.
    this._register(
      registerEditorWithComponent(
        { typeId: TextSnapshotInput.TYPE_ID, componentKey: 'file' },
        FileEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: KeybindingsEditorInput.TYPE_ID,
          deserialize: () => KeybindingsEditorInput.deserialize(),
        },
        asEditor(KeybindingsEditor),
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: FileEditorInput.TYPE_ID,
          deserialize: (data, accessor) => FileEditorInput.deserialize(data, accessor),
        },
        FileEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: UntitledEditorInput.TYPE_ID,
          componentKey: 'file',
          deserialize: (data) => UntitledEditorInput.deserialize(data),
        },
        FileEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: DiffEditorInput.TYPE_ID,
          deserialize: (data, accessor) => DiffEditorInput.deserialize(data, accessor),
        },
        DiffEditor,
      ),
    )
    // Deliberately not restorable: replaying a stale merge's save could re-stage
    // an already-resolved file. The history guard treats a provider without
    // deserialize as stale, so it never degrades into a blank FileEditorInput.
    this._register(registerEditorWithComponent({ typeId: MergeEditorInput.TYPE_ID }, MergeEditor))
    this._register(
      registerEditorWithComponent(
        {
          typeId: MarkdownPreviewInput.TYPE_ID,
          deserialize: (data) => MarkdownPreviewInput.deserialize(data),
        },
        MarkdownPreviewEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: HtmlPreviewInput.TYPE_ID,
          deserialize: (data) => HtmlPreviewInput.deserialize(data),
        },
        HtmlPreviewEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: ImageEditorInput.TYPE_ID,
          deserialize: (data) => ImageEditorInput.deserialize(data),
        },
        ImageEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: ReleaseNotesInput.TYPE_ID,
          deserialize: (data) => ReleaseNotesInput.deserialize(data),
        },
        ReleaseNotesEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: TriggerReportEditorInput.TYPE_ID,
          deserialize: (data) => TriggerReportEditorInput.deserialize(data),
        },
        TriggerReportEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: TriggerManagerEditorInput.TYPE_ID,
          deserialize: (data) => TriggerManagerEditorInput.deserialize(data),
        },
        TriggerManagerEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        { typeId: DocEditorInput.TYPE_ID, deserialize: (data) => DocEditorInput.deserialize(data) },
        DocEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: StartupPerformanceInput.TYPE_ID,
          deserialize: () => StartupPerformanceInput.deserialize(),
        },
        StartupPerformanceEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: InteractionPerformanceInput.TYPE_ID,
          deserialize: () => InteractionPerformanceInput.deserialize(),
        },
        InteractionPerformanceEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: ProcessExplorerInput.TYPE_ID,
          deserialize: () => ProcessExplorerInput.deserialize(),
        },
        ProcessExplorerEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: TerminalEditorInput.TYPE_ID,
          deserialize: (data, accessor) => TerminalEditorInput.deserialize(data, accessor),
        },
        asEditor(TerminalEditorView),
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: GitGraphEditorInput.TYPE_ID,
          deserialize: () => GitGraphEditorInput.deserialize(),
        },
        GitGraphEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: PerforceGraphEditorInput.TYPE_ID,
          deserialize: (data) => PerforceGraphEditorInput.deserialize(data),
        },
        PerforceGraphEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: PerforceSyncHistoryEditorInput.TYPE_ID,
          deserialize: (data) => PerforceSyncHistoryEditorInput.deserialize(data),
        },
        PerforceSyncHistoryEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: SwarmReviewEditorInput.TYPE_ID,
          deserialize: (data) => SwarmReviewEditorInput.deserialize(data),
        },
        SwarmReviewEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: SwarmDiffEditorInput.TYPE_ID,
          deserialize: (data, accessor) => SwarmDiffEditorInput.deserialize(data, accessor),
        },
        SwarmDiffEditor,
      ),
    )
    this._register(
      registerEditorWithComponent(
        {
          typeId: ChangesReviewEditorInput.TYPE_ID,
          deserialize: (data) => ChangesReviewEditorInput.deserialize(data),
        },
        ChangesReviewEditor,
      ),
    )
  }
}
