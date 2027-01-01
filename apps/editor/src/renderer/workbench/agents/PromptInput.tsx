/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  PromptInput — the textarea plus two inline popovers (slash-command +
 *  @-mention) for the agent chat. Owns local state (text, caret-tracked
 *  popover index/dismissal, recorded mentions); writes go to the session
 *  via `sendPrompt` / `cancelTurn`. Kept out of ChatBody so the keyboard
 *  wiring can be exercised in unit tests without standing up the DI graph.
 *
 *  Mentions strategy: when the user picks a file we record the entry's
 *  display name → URI in local state. On submit we hand the text + the
 *  mention list to `sendPrompt`; the service serializes any `@<name>` that
 *  matches a recorded mention into a `resource_link` AcpContentBlock and
 *  leaves the rest as text. If the user edits/deletes the literal `@<name>`
 *  before sending, the link silently disappears — by design. Both the text
 *  and the recorded mentions are persisted per session via AcpPromptDraftCache,
 *  so switching tabs / sessions and coming back restores the draft with its
 *  mentions intact.
 *--------------------------------------------------------------------------------------------*/

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react'
import {
  CancellationTokenSource,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IFileDialogService,
  IFileSearchService,
  IFileService,
  IHostService,
  IWorkspaceService,
  IDialogService,
  IEditorGroupsService,
  IEditorService,
  IInstantiationService,
  INotificationService,
  IUriIdentityService,
  MenuId,
  Severity,
  generateUuid,
  localize,
} from '@universe-editor/platform'
import {
  dragContainsResources,
  isKeyboardContextMenu,
  isKeyupContextMenuSupplement,
  requestOwnerFrame,
  useCtrlNavigationLayer,
} from '@universe-editor/workbench-ui'
import { MAX_IMAGE_ORIGINAL_BYTES } from '@universe-editor/mobile-protocol'
import { readDroppedResources, toMentionName } from '../../services/dnd/resourceDropTransfer.js'
import { IExcludeService } from '../../services/exclude/ExcludeService.js'
import { IFocusScopeService } from '../../services/focus/FocusScopeService.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import { ensureSideGroup } from '../../services/editor/openToSide.js'
import { openFreshInputWithTarget } from '../../services/editor/openWithTarget.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { useEventValue, useObservable, useOptionalService, useService } from '../useService.js'
import type { IAcpSession, SelectionContext } from '../../services/acp/session/acpSessionService.js'
import {
  blobToPromptImage,
  mimeTypeForFileName,
  prepareImageBlob,
  validateImageSource,
  type ImageLimits,
  type ImageRejectReason,
  type PromptImage,
} from '../../services/acp/promptImage.js'
import type { PromptFileAttachment } from '../../services/acp/promptAttachment.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import {
  openEditorAndReveal,
  revealSelectionInInput,
} from '../../services/editor/revealEditorPosition.js'
import { URI } from '@universe-editor/platform'
import type { WidgetHandle } from './ChatBody.js'
import { useTurnInFlight } from './useSessionStatus.js'
import type { AvailableCommand } from '@agentclientprotocol/sdk'
import {
  detectFilePickerTrigger,
  extractMentionQuery,
  type ActiveMentionQuery,
  type FilePickerTriggerKind,
} from '../../services/acp/promptMentions.js'
import { extractHashQuery, type ActiveHashQuery } from '../../services/acp/promptContextRef.js'
import {
  CommitContextProvider,
  ExtensionContextProvider,
  ScmChangeContextProvider,
  WorkspaceSymbolContextProvider,
  OpenEditorContextProvider,
  DocsContextProvider,
  type ContextSuggestionItem,
} from '../../services/acp/contextSuggestions.js'
import { CommitRefPicker } from '../../services/acp/commitRefPicker.js'
import {
  chatContextItemToRef,
  mentionEntryToRef,
  refCopyText,
  suggestionItemToRef,
  type PlacedRef,
} from '../../services/acp/promptRef.js'
import type { AcpContextMenuTarget } from '../../services/acp/chatContextTarget.js'
import { IAcpChatWidgetService } from '../../services/acp/session/acpChatWidgetService.js'
import { PromptImageUndo } from '../../services/acp/promptImageUndo.js'
import {
  collectActiveSelectionContexts,
  formatSelectionLabel,
} from '../../services/acp/promptContext.js'
import {
  filterMentionFiles,
  focusScopeForMention,
  loadWorkspaceFiles,
  type MentionFileEntry,
} from '../../services/acp/mentionFileSearch.js'
import { resolveSessionScopeRoot } from '../../services/acp/sessionScope.js'
import { MentionPopover } from './MentionPopover.js'
import { ContextPopover, type ContextPopoverEntry } from './ContextPopover.js'
import { SelectionContextChips } from './SelectionContextChips.js'
import { PromptImageChips } from './PromptImageChips.js'
import { PromptFileChips } from './PromptFileChips.js'
import { AgentChatContextMenu, type AgentChatContextMenuState } from './AgentChatContextMenu.js'
import {
  PromptMonacoEditor,
  type PromptEditorHandle,
  type PromptChangeSource,
  type PromptChangeKind,
} from './PromptMonacoEditor.js'
import { useAcpRichMarkdownEnabled } from './richPrompt/useAcpRichMarkdownEnabled.js'
import { promptVimSurfaceKey } from '../editor/vim/vimSurfaceKeys.js'
import { IVimModeService } from '../../services/vim/vimModeService.js'
import { IVimInputMethodService } from '../../../shared/ipc/vimInputMethodService.js'
import { SlashCommandPopover, filterCommands } from './SlashCommandPopover.js'
import {
  buildLocalSlashCommands,
  matchLocalSlashCommand,
  mergeSlashCommands,
} from './localSlashCommands.js'
import { PromptHistoryPopover } from './PromptHistoryPopover.js'
import { ConfigOptionsBar, type ConfigOptionsBarHandle } from './ConfigOptionsBar.js'
import { CollapseModePicker } from './CollapseModePicker.js'
import { SendButton } from './SendButton.js'
import { StopButton } from './StopButton.js'
import {
  AcpPromptDraftCache,
  type AcpPromptDraft,
} from '../../services/acp/session/acpPromptDraftCache.js'
import { AcpPromptCancelledDraftStash } from '../../services/acp/session/acpPromptCancelledDraftStash.js'
import { AcpPromptContextInbox } from '../../services/acp/session/acpPromptContextInbox.js'
import { AcpPromptTextInbox } from '../../services/acp/session/acpPromptTextInbox.js'
import { AcpPromptRefInbox } from '../../services/acp/session/acpPromptRefInbox.js'
import { AcpPromptReplaceInbox } from '../../services/acp/session/acpPromptReplaceInbox.js'
import { IAcpPromptHistoryService } from '../../services/acp/session/acpPromptHistoryService.js'
import { IAcpSlashCommandUsageService } from '../../services/acp/session/acpSlashCommandUsageService.js'
import {
  matchSentSlashCommand,
  orderSlashCommandsByUsage,
} from '../../services/acp/session/slashCommandUsage.js'
import { useSessionTimer, formatRunningTime } from './useSessionTimer.js'
import { UsageIndicator } from './UsageIndicator.js'
import { CompactionThresholdChip } from './CompactionThresholdChip.js'
import { GenerationSpeedIndicator } from './GenerationSpeedIndicator.js'
import { SessionCostIndicator } from './SessionCostIndicator.js'
import styles from './agents.module.css'

// The CM6 composer is opt-in; keeping it behind a lazy import means the default
// Monaco prompt never pays for the CodeMirror chunk.
const PromptRichEditor = lazy(async () => {
  const module = await import('./richPrompt/PromptRichEditor.js')
  return { default: module.PromptRichEditor }
})

// Snapshot of the live popover state + accept callbacks, kept in a ref so the
// WidgetHandle popover methods (bound once) act on current data when a
// suggestion command fires.
interface PopoverHandleState {
  slashOpen: boolean
  mentionOpen: boolean
  hashOpen: boolean
  historyOpen: boolean
  slashMatches: readonly AvailableCommand[]
  mentionMatches: readonly MentionFileEntry[]
  hashMatches: readonly ContextPopoverEntry[]
  slashIndex: number
  mentionIndex: number
  hashIndex: number
  historyIndex: number
  historyEntries: readonly string[]
  mentionQuery: ActiveMentionQuery | null
  hashQuery: ActiveHashQuery | null
  acceptSlash: (cmd: AvailableCommand) => void
  acceptMention: (entry: MentionFileEntry, q: ActiveMentionQuery) => void
  acceptContextRef: (entry: ContextPopoverEntry, q: ActiveHashQuery) => void
  acceptHistory: (entry: string) => void
  restoreHistoryDraft: () => void
}

export function PromptInput({
  session,
  isSideTask = false,
  autoFocus = false,
  handleRef,
  onPopoverOpenChange,
  onImageUndoStateChange,
  topAccessory,
}: {
  session: IAcpSession
  isSideTask?: boolean
  autoFocus?: boolean
  handleRef?: MutableRefObject<WidgetHandle>
  onPopoverOpenChange?: (open: boolean) => void
  /** Image undo/redo availability, pushed up so commands can gate their keys. */
  onImageUndoStateChange?: (state: { canUndo: boolean; canRedo: boolean }) => void
  /** Optional element rendered above the composer (sibling of the selection /
   *  image chips) — the empty-session cwd pill lives here. */
  topAccessory?: ReactNode
}) {
  const [text, setText] = useState(() => AcpPromptDraftCache.load(session.id)?.text ?? '')
  const [caret, setCaret] = useState(() => AcpPromptDraftCache.load(session.id)?.caret ?? 0)
  // Seed the (uncontrolled) Monaco editor with the restored draft on mount.
  // Captured once so a remount of the same session restores its draft text +
  // reference pills.
  const initialDraftRef = useRef({
    text,
    caret,
    refs: AcpPromptDraftCache.load(session.id)?.refs ?? [],
  })
  const [dropActive, setDropActive] = useState(false)
  // Prompt-area context menu (Copy Image on attachment chips, Copy Reference
  // on @/# pills) — separate MenuId from the timeline's menu.
  const [ctxMenu, setCtxMenu] = useState<AgentChatContextMenuState | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [hashIndex, setHashIndex] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyIndex, setHistoryIndex] = useState(0)
  // User-driven dismissal of the popover for the current token. Reset
  // every time the token disappears so the popover comes back when the
  // user starts a fresh command/mention.
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const [hashDismissed, setHashDismissed] = useState(false)
  const [contexts, setContexts] = useState<readonly SelectionContext[]>(
    () => AcpPromptDraftCache.load(session.id)?.contexts ?? [],
  )
  const [images, setImages] = useState<readonly PromptImage[]>(
    () => AcpPromptDraftCache.load(session.id)?.images ?? [],
  )
  const [promptFiles, setPromptFiles] = useState<readonly PromptFileAttachment[]>(
    () => AcpPromptDraftCache.load(session.id)?.files ?? [],
  )
  // Live mirror of `images`: an attach reads the file for tens of milliseconds,
  // and a callback that closed over the state value would append to a stale
  // list when two attaches overlap. Every writer goes through commitImages.
  const imagesRef = useRef<readonly PromptImage[]>(images)
  const commitImages = useCallback(
    (updater: (prev: readonly PromptImage[]) => readonly PromptImage[]) => {
      const next = updater(imagesRef.current)
      imagesRef.current = next
      setImages(next)
      return next
    },
    [],
  )
  const imageUndoRef = useRef<PromptImageUndo | null>(null)
  if (imageUndoRef.current === null) imageUndoRef.current = new PromptImageUndo()
  const imageUndo = imageUndoRef.current
  const onImageUndoStateChangeRef = useRef(onImageUndoStateChange)
  onImageUndoStateChangeRef.current = onImageUndoStateChange
  const [files, setFiles] = useState<readonly MentionFileEntry[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  // False when the warm-up walk was truncated (listing is a subset of the
  // workspace) — mentions then also run a per-keystroke fallback search.
  const [filesComplete, setFilesComplete] = useState(true)
  /** (root, focus fingerprint) of the last settled scan; see `scanKey`. */
  const [scannedKey, setScannedKey] = useState<string | null>(null)
  const [mentionFallback, setMentionFallback] = useState<readonly MentionFileEntry[]>([])
  const [hashSuggestions, setHashSuggestions] = useState<{
    readonly symbol: readonly ContextSuggestionItem[]
    readonly scmChange: readonly ContextSuggestionItem[]
    readonly openEditor: readonly ContextSuggestionItem[]
    readonly docs: readonly ContextSuggestionItem[]
    readonly commit: readonly ContextSuggestionItem[]
    readonly chatContext: readonly ContextSuggestionItem[]
  }>({ symbol: [], scmChange: [], openEditor: [], docs: [], commit: [], chatContext: [] })
  const [hashLoading, setHashLoading] = useState(false)
  const editorHandleRef = useRef<PromptEditorHandle | null>(null)
  // Images are React state, so their history is separate from Monaco's. The
  // stack gates on the model's alternative version: an entry is only consumable
  // while the text is still at the version it was attached at — otherwise
  // Monaco's own undo runs first and our entry waits for the text to come back.
  const syncImageUndoState = useCallback((): void => {
    const state = imageUndo.state(
      imagesRef.current,
      editorHandleRef.current?.getAlternativeVersionId(),
    )
    onImageUndoStateChangeRef.current?.(state)
  }, [imageUndo])
  const undoPromptImage = useCallback((): boolean => {
    const next = imageUndo.undo(
      imagesRef.current,
      editorHandleRef.current?.getAlternativeVersionId(),
    )
    if (next === null) return false
    commitImages(() => next)
    syncImageUndoState()
    return true
  }, [commitImages, imageUndo, syncImageUndoState])
  const redoPromptImage = useCallback((): boolean => {
    const next = imageUndo.redo(
      imagesRef.current,
      editorHandleRef.current?.getAlternativeVersionId(),
    )
    if (next === null) return false
    commitImages(() => next)
    syncImageUndoState()
    return true
  }, [commitImages, imageUndo, syncImageUndoState])
  // The config bar's imperative handle: Alt+<n> arrives as a command, not as a
  // DOM event, so it has to reach the bar by ref rather than by bubbling.
  const configBarRef = useRef<ConfigOptionsBarHandle | null>(null)
  // The React-owned host div wrapping the Monaco editor. Paste listens here
  // (outside Monaco's editContext DOM — see onPromptPaste).
  const dropHostRef = useRef<HTMLDivElement | null>(null)
  // Focus/caret restores must land on the frame loop of the window this input
  // lives in — it may have been moved to an auxiliary window.
  const requestFrame = useCallback(
    (callback: FrameRequestCallback) => requestOwnerFrame(dropHostRef.current, callback),
    [],
  )
  // Saves the in-progress draft text when the user enters history navigation mode,
  // so Escape / Down-past-end restores it.
  const historyDraftRef = useRef('')
  /**
   * Marks the UI write of a remote draft. `pending` stays true until local
   * content actually differs, because Monaco emits a deferred cursor event
   * after a programmatic setText; clearing it on the first save would let that
   * second event re-publish the remote draft as a local edit.
   */
  const remoteApplyRef = useRef<{ pending: boolean; draft?: AcpPromptDraft }>({ pending: false })
  /** Remote draft buffered while the editor is not ready or an IME is composing. */
  const pendingRemoteDraftRef = useRef<
    { draft: AcpPromptDraft | undefined; textAtReceipt?: string } | undefined
  >(undefined)
  const composingRef = useRef(false)
  // Latest popover state + accept callbacks, read by the WidgetHandle methods
  // (bound once) when a suggestion command fires. Refreshed every render.
  const popoverStateRef = useRef<PopoverHandleState | null>(null)
  // Guards the hash-suggestions fetch effect against out-of-order async
  // resolution (a slow symbol query landing after a newer one started).
  const hashSeqRef = useRef(0)
  // Same guard for the truncated-listing mention fallback search.
  const mentionFallbackSeqRef = useRef(0)
  // And for the workspace file listing itself, which a focus-scope change
  // invalidates mid-flight.
  const mentionScanSeqRef = useRef(0)
  const contextProvidersRef = useRef<{
    readonly symbol: WorkspaceSymbolContextProvider
    readonly scmChange: ScmChangeContextProvider
    readonly openEditor: OpenEditorContextProvider
    readonly docs: DocsContextProvider
    readonly commit: CommitContextProvider
    readonly chatContext: ExtensionContextProvider
  } | null>(null)

  const fileSearch = useService(IFileSearchService)
  const workspace = useService(IWorkspaceService)
  const exclude = useService(IExcludeService)
  const focusScope = useService(IFocusScopeService)
  const config = useService(IConfigurationService)
  const dialogService = useService(IDialogService)
  const fileDialog = useService(IFileDialogService)
  const editorService = useService(IEditorService)
  const instantiation = useService(IInstantiationService)
  const historyService = useService(IAcpPromptHistoryService)
  const slashCommandUsageService = useService(IAcpSlashCommandUsageService)
  const notification = useService(INotificationService)
  const fileService = useService(IFileService)
  const contextKeyService = useService(IContextKeyService)
  const hostService = useService(IHostService)
  const commandService = useService(ICommandService)
  const widgetService = useService(IAcpChatWidgetService)
  const uriIdentity = useService(IUriIdentityService)
  const editorGroups = useOptionalService(IEditorGroupsService)
  const auxiliaryWindows = useOptionalService(IAuxiliaryEditorWindowService)
  const vimModeService = useOptionalService(IVimModeService)
  const vimInputMethodService = useOptionalService(IVimInputMethodService)
  // Optional services: unit tests render PromptInput without a workbench, and
  // then the prompt simply stays a plain editor.
  const promptVim =
    vimModeService !== undefined && vimInputMethodService !== undefined
      ? {
          surfaceKey: promptVimSurfaceKey(session.id),
          vimModeService,
          inputMethodService: vimInputMethodService,
          executeCommand: (id: string, args?: unknown) => commandService.executeCommand(id, args),
        }
      : undefined
  const richMarkdownEnabled = useAcpRichMarkdownEnabled(config)
  const editorKind = richMarkdownEnabled ? 'rich' : 'monaco'
  // Switching engines mid-session remounts the editor. Snapshot the live handle
  // during the render that flips the engine so the new one seeds text, caret and
  // reference pills instead of the mount-time draft.
  const lastEditorKindRef = useRef<'rich' | 'monaco'>(editorKind)
  const switchSeedRef = useRef<{
    readonly text: string
    readonly caret: number
    readonly refs: readonly PlacedRef[]
  } | null>(null)
  if (lastEditorKindRef.current !== editorKind) {
    const handle = editorHandleRef.current
    switchSeedRef.current =
      handle === null
        ? null
        : { text: handle.getText(), caret: handle.getCaret(), refs: handle.listRefs() }
    lastEditorKindRef.current = editorKind
  }
  const editorSeed = switchSeedRef.current ?? initialDraftRef.current
  const workspaceRoot = workspace.current?.folder
  // A session rooted at a subdirectory suggests only that directory's files and
  // context entries, starts the `@@`/`@#` pickers there, and labels every
  // mention from it — the agent process runs with the session cwd, so its
  // relative paths must be resolved against that directory. A root-scoped
  // session keeps the workspace as before.
  const sessionScope = useMemo(
    () => resolveSessionScopeRoot(workspaceRoot, session.cwd, uriIdentity),
    [workspaceRoot, session.cwd, uriIdentity],
  )
  const mentionRoot = sessionScope?.root
  const sessionScoped = sessionScope?.narrowed === true
  // Focus-scope changes partition the mention cache, so the scans below must
  // re-run when the fingerprint moves.
  const focusFingerprint = useEventValue(
    focusScope.onDidChange,
    useCallback(() => focusScope.fingerprint, [focusScope]),
  )

  // "Working" spans the whole out-of-band story, not just an in-flight prompt
  // RPC: a `run_in_background` task keeps the spinner and the Stop button up
  // after the turn's prompt has settled. The handshake is excluded — there is
  // no turn to stop yet, and `cancelTurn()` is a no-op until it attaches.
  const running = useTurnInFlight(session)
  const commands = useObservable(session.availableCommands)
  const slashUsage = useObservable(slashCommandUsageService.entries)
  const forkSupported = useObservable(session.forkSupported)
  const rewindSupported = useObservable(session.rewindSupported)
  const localSlashCommands = useMemo(
    () =>
      buildLocalSlashCommands({
        forkSupported,
        rewindSupported,
        readOnly: session.readOnly,
      }),
    [forkSupported, rewindSupported, session.readOnly],
  )
  const orderedCommands = useMemo(
    () => orderSlashCommandsByUsage(commands, slashUsage),
    [commands, slashUsage],
  )
  const slashCommands = useMemo(
    () => mergeSlashCommands(orderedCommands, localSlashCommands),
    [orderedCommands, localSlashCommands],
  )
  const timeline = useObservable(session.timeline)
  const historyEntries = useObservable(historyService.entries)
  const imageSupported = useObservable(session.imageSupported)
  const hasUserMessages = timeline.some(
    (item) => item.kind === 'message' && item.message.role === 'user',
  )
  const collapseMode = useObservable(session.collapseMode)
  const totalRunningMs = useSessionTimer(session)

  // Lazily instantiate the `#`-context data sources on first use so sessions
  // that never type `#` pay no DI/construction cost.
  const ensureContextProviders = useCallback(() => {
    contextProvidersRef.current ??= {
      symbol: instantiation.createInstance(WorkspaceSymbolContextProvider),
      scmChange: instantiation.createInstance(ScmChangeContextProvider),
      openEditor: instantiation.createInstance(OpenEditorContextProvider),
      docs: instantiation.createInstance(DocsContextProvider),
      commit: instantiation.createInstance(CommitContextProvider),
      chatContext: instantiation.createInstance(ExtensionContextProvider),
    }
    return contextProvidersRef.current
  }, [instantiation])

  // Expose `focus()` plus the popover navigation methods to the AcpChatWidget
  // handle. The widget service routes the suggestion commands (Select Next/Prev,
  // Accept, Hide — gated on `acpPromptPopupVisible`) and Ctrl+Alt+I here without
  // a global event bus. The methods read `popoverStateRef` so they always act on
  // the live state without re-binding every render.
  useEffect(() => {
    if (!handleRef) return
    const ref = handleRef
    ref.current.focus = () => {
      const el = editorHandleRef.current
      if (!el) return false
      return el.focus()
    }
    ref.current.popoverSelectNext = () => {
      const s = popoverStateRef.current
      if (!s) return
      if (s.historyOpen) {
        // Down = newer entry. History is newest-first (index 0 = newest), so
        // "newer" decrements; stepping below the newest restores the draft the
        // user was typing before they opened history (shell/terminal convention).
        if (s.historyIndex > 0) {
          setHistoryIndex((i) => i - 1)
        } else {
          s.restoreHistoryDraft()
        }
        return
      }
      if (s.hashOpen && s.hashMatches.length > 0) {
        setHashIndex((i) => (i + 1) % s.hashMatches.length)
      } else if (s.mentionOpen && s.mentionMatches.length > 0) {
        setMentionIndex((i) => (i + 1) % s.mentionMatches.length)
      } else if (s.slashOpen && s.slashMatches.length > 0) {
        setSlashIndex((i) => (i + 1) % s.slashMatches.length)
      }
    }
    ref.current.popoverSelectPrev = () => {
      const s = popoverStateRef.current
      if (!s) return
      if (s.historyOpen) {
        // Up = older entry. Newest-first list, so "older" increments; clamp at
        // the oldest so repeated Up doesn't wrap back around to the newest.
        if (s.historyIndex < s.historyEntries.length - 1) {
          setHistoryIndex((i) => i + 1)
        }
        return
      }
      if (s.hashOpen && s.hashMatches.length > 0) {
        setHashIndex((i) => (i - 1 + s.hashMatches.length) % s.hashMatches.length)
      } else if (s.mentionOpen && s.mentionMatches.length > 0) {
        setMentionIndex((i) => (i - 1 + s.mentionMatches.length) % s.mentionMatches.length)
      } else if (s.slashOpen && s.slashMatches.length > 0) {
        setSlashIndex((i) => (i - 1 + s.slashMatches.length) % s.slashMatches.length)
      }
    }
    ref.current.popoverAccept = () => {
      const s = popoverStateRef.current
      if (!s) return
      if (s.historyOpen) {
        // Match the popover's own clamp (PromptHistoryPopover rendering) so the
        // accepted entry is exactly the highlighted one.
        const index = Math.min(s.historyIndex, Math.max(s.historyEntries.length - 1, 0))
        s.acceptHistory(s.historyEntries[index] ?? '')
        return
      }
      if (s.hashOpen && s.hashQuery !== null && s.hashMatches.length > 0) {
        const target = s.hashMatches[s.hashIndex] ?? s.hashMatches[0]
        if (target) s.acceptContextRef(target, s.hashQuery)
      } else if (s.mentionOpen && s.mentionQuery !== null && s.mentionMatches.length > 0) {
        const target = s.mentionMatches[s.mentionIndex] ?? s.mentionMatches[0]
        if (target) s.acceptMention(target, s.mentionQuery)
      } else if (s.slashOpen && s.slashMatches.length > 0) {
        const target = s.slashMatches[s.slashIndex] ?? s.slashMatches[0]
        if (target) s.acceptSlash(target)
      }
    }
    ref.current.popoverHide = () => {
      const s = popoverStateRef.current
      if (!s) return
      if (s.historyOpen) {
        s.restoreHistoryDraft()
        return
      }
      if (s.hashOpen) setHashDismissed(true)
      else if (s.mentionOpen) setMentionDismissed(true)
      else if (s.slashOpen) setSlashDismissed(true)
    }
    ref.current.activateConfigEntry = (index) => configBarRef.current?.activateEntry(index) ?? false
    ref.current.undoPromptImage = undoPromptImage
    ref.current.redoPromptImage = redoPromptImage
    return () => {
      ref.current.focus = () => false
      ref.current.popoverSelectNext = () => {}
      ref.current.popoverSelectPrev = () => {}
      ref.current.popoverAccept = () => {}
      ref.current.popoverHide = () => {}
      ref.current.activateConfigEntry = () => false
      ref.current.undoPromptImage = () => false
      ref.current.redoPromptImage = () => false
    }
  }, [handleRef, undoPromptImage, redoPromptImage])

  // Auto-focus on session swap so the user can keep typing without clicking
  // the textarea. Skip the initial mount so we don't steal focus from a
  // button click that opened the panel.
  const prevSessionIdRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const prev = prevSessionIdRef.current
    prevSessionIdRef.current = session.id
    if (prev !== undefined && prev !== session.id) {
      editorHandleRef.current?.focus()
    }
  }, [session.id])

  // Close the history popover when switching sessions.
  useEffect(() => {
    setHistoryOpen(false)
  }, [session.id])

  // Initial-mount focus for callers that opt in (the session editor).
  useEffect(() => {
    if (autoFocus) editorHandleRef.current?.focus()
  }, [autoFocus])

  // Set once Monaco is actually up (see onEditorReady). Gates the inbox drains
  // below: on a cold mount Monaco loads asynchronously, and an imperative
  // setText/insertRef before the model exists is silently dropped while the
  // inbox is already consumed — losing the deposit (deep link / "Send to Agent
  // Chat" into a session whose input never mounted).
  const [editorReady, setEditorReady] = useState(false)

  // Drain any SelectionContexts the "Add Selection to Agent Chat" command
  // deposited for this session before its ChatBody mounted, and keep draining
  // while mounted (the command deposits then fires onDidDeposit). Keyed on the
  // local session id — same key the command deposits under.
  useEffect(() => {
    if (!editorReady) return
    const pull = (): void => {
      const incoming = AcpPromptContextInbox.drain(session.id)
      if (incoming.length === 0) return
      setContexts((prev) => mergeContexts(prev, incoming))
      editorHandleRef.current?.focus()
    }
    pull()
    const sub = AcpPromptContextInbox.onDidDeposit((id) => {
      if (id === session.id) pull()
    })
    return () => sub.dispose()
  }, [session.id, editorReady, requestFrame])

  // Drain any plain-text snippets a command (e.g. Git Graph's "Send to Agent
  // Chat") deposited for this session, appending them to the textarea and moving
  // the caret to the end. Mirrors the SelectionContext drain above.
  useEffect(() => {
    if (!editorReady) return
    const pull = (): void => {
      const incoming = AcpPromptTextInbox.drain(session.id)
      if (incoming.length === 0) return
      const el = editorHandleRef.current
      const prev = el?.getText() ?? ''
      const joined = incoming.join('\n')
      const next = prev ? `${prev}\n${joined}` : joined
      el?.setText(next, next.length)
      requestFrame(() => el?.focus())
    }
    pull()
    const sub = AcpPromptTextInbox.onDidDeposit((id) => {
      if (id === session.id) pull()
    })
    return () => sub.dispose()
  }, [session.id, editorReady, requestFrame])

  // Drain refs a command (Explorer / SCM "Send to Agent Chat") deposited for
  // this session, inserting each as a range-tracked pill at the caret — the
  // same end state as dropping files onto the input. Gated on `editorReady`
  // for the same cold-mount reason as the drains above.
  useEffect(() => {
    if (!editorReady) return
    const pull = (): void => {
      const incoming = AcpPromptRefInbox.drain(session.id)
      if (incoming.length === 0) return
      const el = editorHandleRef.current
      if (!el) return
      el.insertRefs(incoming, el.getCaret())
      setMentionDismissed(true)
      requestFrame(() => el.focus())
    }
    pull()
    const sub = AcpPromptRefInbox.onDidDeposit((id) => {
      if (id === session.id) pull()
    })
    return () => sub.dispose()
  }, [session.id, editorReady, requestFrame])

  // Drain any replacement text the Rewind command deposited (edit-and-retry):
  // unlike the append inbox above this OVERWRITES the draft, since the turn it
  // came from — and everything after it — has been rewound out of the timeline.
  // Restores the rewound turn's selection contexts while clearing unrelated
  // refs/images. Mirrors the drain-on-mount + onDidDeposit pattern.
  useEffect(() => {
    if (!editorReady) return
    const pull = (): void => {
      const replacement = AcpPromptReplaceInbox.drain(session.id)
      if (replacement === undefined) return
      const el = editorHandleRef.current
      el?.setText(replacement.text, replacement.text.length)
      el?.clearRefs()
      setContexts(replacement.contexts)
      commitImages(() => [])
      imageUndo.reset()
      syncImageUndoState()
      requestFrame(() => el?.focus())
    }
    pull()
    const sub = AcpPromptReplaceInbox.onDidDeposit((id) => {
      if (id === session.id) pull()
    })
    return () => sub.dispose()
  }, [session.id, editorReady, requestFrame, commitImages, imageUndo, syncImageUndoState])

  // Cancel restore (Claude Code CLI parity): a user-initiated cancel with an
  // in-flight turn fires session.onDidCancelForRestore — restore the stashed
  // submitted draft (text + ref pills + contexts + images) so the user can edit
  // and resend instead of losing the input. Skipped when the input already has
  // new content, so a cancel never clobbers fresh typing.
  useEffect(() => {
    if (!editorReady) return
    const sub = session.onDidCancelForRestore(() => {
      const draft = AcpPromptCancelledDraftStash.drain(session.id)
      if (draft === undefined) return
      const el = editorHandleRef.current
      if (!el) return
      if (el.getText().length > 0 || contexts.length > 0 || images.length > 0) return
      el.setText(draft.text, draft.text.length)
      el.restoreRefs(draft.refs ?? [])
      setContexts(draft.contexts ?? [])
      commitImages(() => draft.images ?? [])
      setPromptFiles(draft.files ?? [])
      imageUndo.reset()
      syncImageUndoState()
      requestFrame(() => el.focus())
    })
    return () => sub.dispose()
  }, [
    session,
    session.id,
    editorReady,
    contexts,
    images,
    promptFiles.length,
    requestFrame,
    commitImages,
    imageUndo,
    syncImageUndoState,
  ])

  // On mount, restore the saved caret position into the textarea DOM so the
  // cursor lands at the right spot when the user refocuses after switching
  // editor tabs.
  useEffect(() => {
    const savedCaret = AcpPromptDraftCache.load(session.id)?.caret
    if (savedCaret != null && savedCaret > 0) {
      editorHandleRef.current?.setSelectionRange(savedCaret, savedCaret)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // mount only — session.id is stable for this component instance

  // Pin this session's draft while its input is on screen, so the memory watermark
  // cannot evict the draft the user is about to come back to just because they typed
  // in another session more recently.
  useEffect(() => {
    AcpPromptDraftCache.pin(session.id)
    return () => AcpPromptDraftCache.unpin(session.id)
  }, [session.id])

  // Apply a draft authored by the phone. Text replaces the whole buffer (as one
  // undoable edit) which also invalidates the old ref pills; contexts survive
  // because they are independent of the text range. The caret never comes from
  // the phone: keep this window's cursor (clamped), or start typing at the end
  // when the local buffer was empty.
  const applyRemoteDraft = useCallback(
    (draft: AcpPromptDraft | undefined): void => {
      const handle = editorHandleRef.current
      if (handle === null) {
        pendingRemoteDraftRef.current = { draft }
        return
      }
      remoteApplyRef.current = { pending: true, ...(draft !== undefined ? { draft } : {}) }
      if (draft === undefined) {
        handle.setText('', 0)
        handle.clearHistory()
        setText('')
        setCaret(0)
        setContexts([])
        commitImages(() => [])
        setPromptFiles([])
        imageUndo.reset()
        syncImageUndoState()
        return
      }
      const currentText = handle.getText()
      if (currentText !== draft.text) {
        const localCaret = handle.getCaret()
        const nextCaret =
          currentText === '' ? draft.text.length : Math.min(localCaret, draft.text.length)
        handle.setTextUndoable(draft.text, nextCaret)
        setText(draft.text)
        setCaret(nextCaret)
        imageUndo.reset()
        syncImageUndoState()
      }
      if (draft.contexts !== undefined) setContexts(draft.contexts)
      commitImages(() => draft.images ?? [])
      setPromptFiles(draft.files ?? [])
    },
    [commitImages, imageUndo, syncImageUndoState],
  )

  useEffect(() => {
    const subscription = AcpPromptDraftCache.onDidChange((event) => {
      if (event.sessionId !== session.id) return
      if (event.source !== 'remote') return
      if (composingRef.current && editorHandleRef.current !== null) {
        pendingRemoteDraftRef.current = {
          draft: event.draft,
          textAtReceipt: editorHandleRef.current.getText(),
        }
        return
      }
      applyRemoteDraft(event.draft)
    })
    return () => subscription.dispose()
  }, [session.id, applyRemoteDraft])

  const onCompositionChange = useCallback(
    (composing: boolean): void => {
      composingRef.current = composing
      if (composing) return
      const pending = pendingRemoteDraftRef.current
      pendingRemoteDraftRef.current = undefined
      if (pending === undefined) return
      const handle = editorHandleRef.current
      // The user typed during composition, so the buffered remote draft is
      // older than the local buffer and must not overwrite it.
      if (
        pending.textAtReceipt !== undefined &&
        handle !== null &&
        handle.getText() !== pending.textAtReceipt
      ) {
        return
      }
      applyRemoteDraft(pending.draft)
    },
    [applyRemoteDraft],
  )

  // Persist the unsent draft (text + range-tracked refs + attached contexts +
  // attached images/files) per session so switching tabs / sessions and coming
  // back restores it (see AcpPromptDraftCache). The `echo` source keeps a
  // remote apply from being published straight back to the phone.
  useEffect(() => {
    const refs = editorHandleRef.current?.listRefs() ?? []
    const draft: AcpPromptDraft | undefined =
      text || contexts.length > 0 || images.length > 0 || promptFiles.length > 0 || refs.length > 0
        ? { text, refs, contexts, images, files: promptFiles, caret }
        : undefined
    // An explicit pending marker, not a value comparison alone: a local clear
    // (delete the last character) also produces `undefined` and must publish.
    const applied = remoteApplyRef.current
    const echo = applied.pending && sameDraft(applied.draft, draft)
    if (draft === undefined) {
      AcpPromptDraftCache.clear(session.id, { source: echo ? 'echo' : 'local' })
    } else {
      AcpPromptDraftCache.save(session.id, draft, { source: echo ? 'echo' : 'local' })
    }
    if (!echo) remoteApplyRef.current = { pending: false }
  }, [text, contexts, images, promptFiles, caret, session.id])

  const slashQuery = useMemo(() => extractSlashQuery(text, caret), [text, caret])
  const slashMatches = useMemo<readonly AvailableCommand[]>(
    () => (slashQuery === null ? [] : filterCommands(slashCommands, slashQuery)),
    [slashCommands, slashQuery],
  )
  const imageLimits = useMemo<ImageLimits>(
    () => ({
      maxBytes: (config.get<number>('acp.prompt.image.maxSizeMB') ?? 5) * 1024 * 1024,
      maxCount: config.get<number>('acp.prompt.image.maxCount') ?? 20,
    }),
    [config],
  )

  // Ingest images from paste / drop. Gates on the agent capability,
  // validates each file, then reads it to base64 and appends. Warns once per
  // batch on the first rejection so a bad paste isn't silent.
  const acceptImageFiles = useCallback(
    async (fileList: readonly File[]): Promise<void> => {
      if (fileList.length === 0) return
      if (!imageSupported) {
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'acp.image.unsupported',
            'The current agent does not support image input.',
          ),
        })
        return
      }
      let rejection: ImageRejectReason | null = null
      const accepted: PromptImage[] = []
      // Capture the text version before the async reads: the attach belongs
      // chronologically to this moment, so text typed while the file is being
      // read must be undone first (see promptImageUndo). The generation lets a
      // landing attach detect that the history was wiped meanwhile.
      const altVersion = editorHandleRef.current?.getAlternativeVersionId()
      const undoGeneration = imageUndo.generation
      // Snapshot the count up front and grow it as we accept, so a single batch
      // that exceeds maxCount is capped correctly.
      let count = images.length
      for (const file of fileList) {
        const prepared = await prepareImageBlob(
          { mimeType: file.type, byteSize: file.size, toBlob: () => file },
          count,
          imageLimits,
        )
        if (!prepared.ok) {
          rejection ??= prepared.reason
          continue
        }
        try {
          accepted.push(
            await blobToPromptImage(prepared.blob, generateUuid(), file.name || undefined),
          )
          count++
        } catch {
          rejection ??= 'unsupported-type'
        }
      }
      if (accepted.length > 0) {
        commitImages((prev) => [...prev, ...accepted])
        imageUndo.recordAttach(accepted, altVersion, undoGeneration)
        syncImageUndoState()
        editorHandleRef.current?.focus()
      }
      if (rejection !== null) {
        notification.notify({
          severity: Severity.Warning,
          message: imageRejectMessage(rejection, imageLimits),
        })
      }
    },
    [
      imageSupported,
      images.length,
      imageLimits,
      notification,
      commitImages,
      imageUndo,
      syncImageUndoState,
    ],
  )

  // Attach images dragged from inside the app (Explorer): an internal drag
  // carries only a URI, so the bytes are read via IFileService. Mirrors
  // acceptImageFiles' gating + validation + one-shot rejection warning.
  const acceptImageUris = useCallback(
    async (uris: readonly URI[]): Promise<void> => {
      if (uris.length === 0) return
      if (!imageSupported) {
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'acp.image.unsupported',
            'The current agent does not support image input.',
          ),
        })
        return
      }
      let rejection: ImageRejectReason | null = null
      const accepted: PromptImage[] = []
      const altVersion = editorHandleRef.current?.getAlternativeVersionId()
      const undoGeneration = imageUndo.generation
      let count = images.length
      for (const uri of uris) {
        const fileName = uri.path.slice(uri.path.lastIndexOf('/') + 1)
        try {
          const mimeType = mimeTypeForFileName(fileName)
          if (mimeType === '') {
            rejection ??= 'unsupported-type'
            continue
          }
          const stat = await fileService.stat(uri)
          const sourceReason = validateImageSource(
            { mimeType, byteSize: stat.size },
            count,
            imageLimits,
          )
          if (sourceReason !== null) {
            rejection ??= sourceReason
            continue
          }
          const bytes = await fileService.readFile(uri)
          const prepared = await prepareImageBlob(
            {
              mimeType,
              byteSize: bytes.byteLength,
              toBlob: () => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }),
            },
            count,
            imageLimits,
          )
          if (!prepared.ok) {
            rejection ??= prepared.reason
            continue
          }
          // Compression may change the MIME (PNG → WebP), so derive it from the
          // resulting blob rather than the file name.
          const image = await blobToPromptImage(
            prepared.blob,
            generateUuid(),
            fileName || undefined,
          )
          accepted.push(image)
          count++
        } catch {
          rejection ??= 'unsupported-type'
        }
      }
      if (accepted.length > 0) {
        commitImages((prev) => [...prev, ...accepted])
        imageUndo.recordAttach(accepted, altVersion, undoGeneration)
        syncImageUndoState()
        editorHandleRef.current?.focus()
      }
      if (rejection !== null) {
        notification.notify({
          severity: Severity.Warning,
          message: imageRejectMessage(rejection, imageLimits),
        })
      }
    },
    [
      imageSupported,
      images.length,
      imageLimits,
      notification,
      fileService,
      commitImages,
      imageUndo,
      syncImageUndoState,
    ],
  )

  // Slash popover takes precedence: a buffer that starts with `/` is a
  // slash command, even if it also contains `@`. The mention parser is
  // caret-aware so it only fires when the user is actively typing `@…`.
  const slashOpen = slashQuery !== null && !slashDismissed && slashCommands.length > 0

  // `#` context popover: same slash-precedence rule, checked ahead of `@`
  // mentions (a `#`/`@` token in the same buffer can't both be active, but
  // the guard keeps the priority chain slash > hash > mention explicit).
  const hashQuery: ActiveHashQuery | null = useMemo(
    () => (slashOpen ? null : extractHashQuery(text, caret)),
    [text, caret, slashOpen],
  )
  const hashOpen = hashQuery !== null && !hashDismissed && workspaceRoot !== undefined

  const mentionQuery: ActiveMentionQuery | null = useMemo(
    () => (slashOpen || hashOpen ? null : extractMentionQuery(text, caret)),
    [text, caret, slashOpen, hashOpen],
  )

  // 扫描结果按 (root, 焦点指纹) 记账：一次已完成的扫描（哪怕结果是空的）不再重跑。
  // 不能用「列表非空」当判据——截断的巨型工作区会刻意返回空清单，效果循环会空转。
  const scanKey = mentionRoot ? `${mentionRoot.toString()}|${focusFingerprint}` : null

  // A focus-scope or scan-root change partitions the mention cache; drop the
  // stale listing so the scan effect re-runs under the new scope. `scannedKey`
  // must be cleared too: switching back to an already-scanned scope would
  // otherwise look "settled" and the cleared list would never be refilled.
  useEffect(() => {
    mentionScanSeqRef.current++
    setFiles([])
    setFilesComplete(false)
    setScannedKey(null)
  }, [scanKey])

  // Lazily kick off the workspace file scan the first time `@` is typed.
  useEffect(() => {
    if (
      mentionQuery === null ||
      mentionRoot === undefined ||
      scannedKey === scanKey ||
      filesLoading
    ) {
      return
    }
    // A scan started under the previous focus scope must not land: its entries
    // would overwrite the cleared list AND restore its own `complete` flag, and
    // since a settled scan stops this effect from re-running, the stale scope
    // would stick for the rest of the session.
    const seq = mentionScanSeqRef.current
    setFilesLoading(true)
    loadWorkspaceFiles(
      mentionRoot,
      fileSearch,
      {
        dirNames: exclude.getDirNameIgnores(),
        excludeGlobs: exclude.getSearchExcludeGlobs(),
        useIgnoreFiles: exclude.getUseIgnoreFiles(),
      },
      undefined,
      // Focus entries are workspace-relative paths, so they only narrow a
      // workspace-root scan: a session-scoped root is always walked in full.
      sessionScoped ? undefined : focusScopeForMention(focusScope),
    )
      .then((listing) => {
        if (seq !== mentionScanSeqRef.current) return
        setFiles(listing.entries)
        setFilesComplete(listing.complete)
        setScannedKey(scanKey)
      })
      .catch(() => {
        if (seq !== mentionScanSeqRef.current) return
        setFiles([])
        // 结算这次失败：不记账的话守卫永远不成立，IPC 持续拒绝会变成紧循环重试。
        // 下一次 scope/工作区变化会给出新的 scanKey，届时自然重扫。
        setScannedKey(scanKey)
      })
      .finally(() => {
        // 即使被新 scope 取代也必须释放：否则下面的守卫永远挡住接替的那次扫描。
        setFilesLoading(false)
      })
  }, [
    mentionQuery,
    scanKey,
    scannedKey,
    filesLoading,
    mentionRoot,
    sessionScoped,
    fileSearch,
    exclude,
    focusScope,
  ])

  // Truncated-listing fallback (mirrors quick open's): the cached listing is an
  // arbitrary subset of the workspace, so relying on it alone would make every
  // file outside it un-mentionable. Debounced per keystroke like the symbol
  // search; a superseding query cancels the in-flight walk.
  useEffect(() => {
    if (filesComplete || mentionQuery === null || mentionQuery.query.length === 0) {
      setMentionFallback((prev) => (prev.length === 0 ? prev : []))
      return
    }
    if (!mentionRoot) return
    const seq = ++mentionFallbackSeqRef.current
    const focus = sessionScoped ? undefined : focusScopeForMention(focusScope)
    const cts = new CancellationTokenSource()
    const timer = setTimeout(() => {
      fileSearch
        .search(
          {
            root: mentionRoot,
            pattern: mentionQuery.query,
            maxResults: 30,
            ignore: exclude.getDirNameIgnores(),
            excludes: exclude.getSearchExcludeGlobs(),
            // 与清单扫描同源：否则两者算出不同的磁盘清单缓存键，兜底搜索要再建
            // 一份全量清单，且会列出被 .gitignore 忽略的文件。
            useIgnoreFiles: exclude.getUseIgnoreFiles(),
            // An explicitly empty scanPaths is "focused on nothing yet" —
            // forward it as [] rather than dropping it into a full-tree scan.
            ...(focus?.scanPaths !== undefined ? { scanPaths: focus.scanPaths } : {}),
            ...(focus ? { rootFilesInScope: focus.rootFilesInScope } : {}),
          },
          cts.token,
        )
        .then((complete) => {
          if (seq !== mentionFallbackSeqRef.current) return
          const hits = 'results' in complete ? complete.results : []
          setMentionFallback(
            hits.map((m) => ({
              uri: m.resource.toString(),
              relPath: m.relativePath,
              name: m.basename,
            })),
          )
        })
        .catch(() => undefined)
    }, 150)
    return () => {
      clearTimeout(timer)
      cts.dispose(true)
    }
  }, [
    filesComplete,
    mentionQuery,
    mentionRoot,
    sessionScoped,
    fileSearch,
    exclude,
    focusScope,
    focusFingerprint,
  ])

  const mentionMatches = useMemo<readonly MentionFileEntry[]>(() => {
    if (mentionQuery === null) return []
    const local = filterMentionFiles(files, mentionQuery.query)
    if (mentionFallback.length === 0) return local
    // Re-rank the union so fallback hits interleave by the same scoring
    // instead of dangling at the tail (both sets are ≤30 entries — cheap).
    const seen = new Set(local.map((e) => e.uri))
    return filterMentionFiles(
      [...local, ...mentionFallback.filter((e) => !seen.has(e.uri))],
      mentionQuery.query,
    )
  }, [files, mentionQuery, mentionFallback])
  // Only open when there's actually a workspace to search — without one we
  // have nothing to suggest, so the popover (including its "Scanning files…"
  // and "No matching files" states) would be pure noise.
  const mentionOpen = mentionQuery !== null && !mentionDismissed && mentionRoot !== undefined

  // Fetch the three cheap `#` sources (Git changes / open editors / docs)
  // immediately; the symbol search is comparatively expensive (may hit
  // tsserver) so it gets its own 150ms debounce. hashSeqRef discards a slow
  // response that's since been superseded by a newer query.
  useEffect(() => {
    if (hashQuery === null) return
    const seq = ++hashSeqRef.current
    const providers = ensureContextProviders()
    const query = hashQuery.query
    setHashLoading(true)
    void Promise.all([
      providers.scmChange.query(query),
      providers.openEditor.query(query),
      providers.docs.query(query),
      providers.commit.query(query),
      providers.chatContext.query(query),
    ]).then(([scmChange, openEditor, docs, commit, chatContext]) => {
      if (seq !== hashSeqRef.current) return
      setHashSuggestions((prev) => ({ ...prev, scmChange, openEditor, docs, commit, chatContext }))
      setHashLoading(false)
    })
    const timer = setTimeout(() => {
      void providers.symbol.query(query).then((symbol) => {
        if (seq !== hashSeqRef.current) return
        setHashSuggestions((prev) => ({ ...prev, symbol }))
      })
    }, 150)
    return () => clearTimeout(timer)
  }, [hashQuery, ensureContextProviders])

  // Selections are computed live (not queried) — same source used by "Add
  // Selection to Agent Chat" — and filtered client-side against the query.
  const hashSelectionEntries = useMemo<readonly SelectionContext[]>(() => {
    if (hashQuery === null) return []
    const all = collectActiveSelectionContexts(editorService, workspace)
    const q = hashQuery.query.trim().toLowerCase()
    if (!q) return all
    return all.filter((ctx) => formatSelectionLabel(ctx).toLowerCase().includes(q))
  }, [hashQuery, editorService, workspace])

  // A session-scoped input only offers context entries that resolve inside its
  // own directory.
  const inSessionScope = useCallback(
    (uri: string): boolean => {
      if (!sessionScoped || mentionRoot === undefined) return true
      return uriIdentity.isEqualOrParent(URI.parse(uri), mentionRoot)
    },
    [sessionScoped, mentionRoot, uriIdentity],
  )

  // One flat suggestion list (no group headers). Each context source is a group;
  // groups are ordered by how many items they contribute, fewest first — so a
  // narrow, high-signal source (e.g. the single "docs" entry) surfaces at the
  // top and a large source (e.g. workspace symbols) sinks to the bottom. Ties
  // keep the source-priority order below (stable sort). Selection and open-editor
  // entries share one group — both answer "what am I looking at right now".
  const hashEntries = useMemo<readonly ContextPopoverEntry[]>(() => {
    // Docs sit in the app resources and the commit picker carries no path at
    // all, so neither is directory-scoped.
    const scoped = <T extends { readonly uri: string }>(items: readonly T[]): readonly T[] =>
      sessionScoped ? items.filter((item) => inSessionScope(item.uri)) : items
    const groups: readonly ContextPopoverEntry[][] = [
      scoped(hashSuggestions.symbol).map((item) => ({ kind: 'suggestion', item }) as const),
      scoped(hashSuggestions.scmChange).map((item) => ({ kind: 'suggestion', item }) as const),
      [
        ...scoped(hashSelectionEntries).map(
          (selection) => ({ kind: 'selection', selection }) as const,
        ),
        ...scoped(hashSuggestions.openEditor).map(
          (item) => ({ kind: 'suggestion', item }) as const,
        ),
      ],
      hashSuggestions.docs.map((item) => ({ kind: 'suggestion', item }) as const),
      hashSuggestions.commit.map((item) => ({ kind: 'suggestion', item }) as const),
      // Extension entry points, like docs/commit, name no path of their own —
      // never directory-scoped.
      hashSuggestions.chatContext.map((item) => ({ kind: 'suggestion', item }) as const),
    ]
    return groups
      .filter((g) => g.length > 0)
      .sort((a, b) => a.length - b.length)
      .flat()
  }, [hashSuggestions, hashSelectionEntries, sessionScoped, inSessionScope])

  // Report popover open/closed up to the widget service, which flips
  // `acpPromptPopupVisible` for the focused widget. The suggestion commands
  // (Select Next/Prev, Accept, Hide) gate their keybindings on that contextKey.
  const popoverOpen = slashOpen || hashOpen || mentionOpen || historyOpen
  useEffect(() => {
    onPopoverOpenChange?.(popoverOpen)
  }, [onPopoverOpenChange, popoverOpen])

  // Ctrl+J/K step the suggestion list. Window capture is the only way to
  // claim Ctrl+K (chord-first resolution would otherwise start a chord), and
  // scoping to the form keeps an unfocused session's stale popover from eating
  // keystrokes in the focused one. The Monaco textarea is editable, hence
  // `allowEditableFocus`; the popovers themselves never take DOM focus.
  const promptFormRef = useRef<HTMLFormElement | null>(null)
  useCtrlNavigationLayer({
    kind: 'overlay',
    focus: 'within',
    allowEditableFocus: true,
    enabled: popoverOpen && handleRef !== undefined,
    directions: ['up', 'down'],
    getElement: () => promptFormRef.current,
    onMove: (direction) => {
      if (direction === 'down') handleRef?.current.popoverSelectNext()
      else handleRef?.current.popoverSelectPrev()
    },
  })

  const acceptSlash = (cmd: AvailableCommand): void => {
    // ACP schema 规定 name 不带 `/`（例如 `create_plan`），但部分实现会带上 —
    // 两种形态都要还原成 `/<name>`，否则提交给 agent 时丢掉 `/`，被当作普通文本。
    const name = cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`
    // 只替换开头的命令名 token，保留其后已写的正文（用户可能先写内容再补 `/cmd`）。
    let end = 1
    while (end < text.length && !/\s/.test(text[end]!)) end++
    const after = text.slice(end)
    const needsSpace = after.length === 0 || !/\s/.test(after[0]!)
    const insert = `${name}${needsSpace ? ' ' : ''}`
    editorHandleRef.current?.setText(insert + after, insert.length)
    setSlashDismissed(true)
    setSlashIndex(0)
    requestFrame(() => editorHandleRef.current?.focus())
  }

  const acceptMention = (entry: MentionFileEntry, q: ActiveMentionQuery): void => {
    editorHandleRef.current?.insertRef(mentionEntryToRef(entry, 'file'), q.startIndex, q.endIndex)
    setMentionDismissed(true)
    setMentionIndex(0)
    requestFrame(() => editorHandleRef.current?.focus())
  }

  // `selection` entries route to the existing chip mechanism (setContexts) —
  // the `#<query>` token is simply removed from the text, no inline pill is
  // recorded for it. `suggestion` entries insert an inline reference pill
  // tracked by range, mirroring acceptMention's `@` flow.
  const acceptContextRef = (entry: ContextPopoverEntry, q: ActiveHashQuery): void => {
    if (entry.kind === 'selection') {
      const before = text.slice(0, q.startIndex)
      const after = text.slice(q.endIndex)
      const needsTrailingSpace = after.length === 0 || !/\s/.test(after[0]!)
      const insert = needsTrailingSpace ? ' ' : ''
      const nextText = before + insert + after
      const nextCaret = before.length + insert.length
      editorHandleRef.current?.setText(nextText, nextCaret)
      setContexts((prev) => mergeContexts(prev, [entry.selection]))
      setHashDismissed(true)
      setHashIndex(0)
      requestFrame(() => editorHandleRef.current?.focus())
      return
    }
    if (entry.item.kind === 'commit') {
      const before = text.slice(0, q.startIndex)
      const after = text.slice(q.endIndex)
      const caret = before.length
      editorHandleRef.current?.setText(before + after, caret)
      setHashDismissed(true)
      setHashIndex(0)
      const picker = instantiation.createInstance(CommitRefPicker)
      void picker.pick().then((ref) => {
        if (ref) editorHandleRef.current?.insertRef(ref, caret, caret)
        requestFrame(() => editorHandleRef.current?.focus())
      })
      return
    }
    if (entry.item.kind === 'chatContext') {
      // Same two-step shape as `commit`, except the follow-up picker runs inside
      // the extension (over its own candidate space), so the renderer only ever
      // sees the accepted item.
      const handle = entry.item.meta?.chatContextHandle
      const before = text.slice(0, q.startIndex)
      const after = text.slice(q.endIndex)
      const caret = before.length
      editorHandleRef.current?.setText(before + after, caret)
      setHashDismissed(true)
      setHashIndex(0)
      if (handle === undefined) return
      // The session's own directory scopes the provider's candidate space — the
      // same root the mention listing and the `#` entries are filtered by.
      void ensureContextProviders()
        .chatContext.resolve(handle, q.query, mentionRoot?.fsPath)
        .then((item) => {
          if (item) editorHandleRef.current?.insertRef(chatContextItemToRef(item), caret, caret)
          requestFrame(() => editorHandleRef.current?.focus())
        })
      return
    }
    editorHandleRef.current?.insertRef(suggestionItemToRef(entry.item), q.startIndex, q.endIndex)
    setHashDismissed(true)
    setHashIndex(0)
    requestFrame(() => editorHandleRef.current?.focus())
  }

  // `@@` opens a file picker, `@#` a folder picker. Strip the two-char trigger
  // out of `buffer` (the just-typed textarea value, not the committed `text`
  // state), run the SimpleFileDialog from `mentionRoot`, and on pick splice an
  // `@<name>` mention in at the trigger position — reusing the same
  // recorded-mention pipeline as the popover so it serializes to a resource_link
  // on send. The name is relative to `mentionRoot`, matching both the popover
  // entries and the directory the agent is rooted at.
  const openFilePicker = useCallback(
    async (buffer: string, kind: FilePickerTriggerKind, start: number): Promise<void> => {
      // Remove the trigger chars immediately so the textarea doesn't keep `@@`/`@#`
      // while the dialog is open, and remember where to splice the pick.
      const before = buffer.slice(0, start)
      const after = buffer.slice(start + 2)
      const withoutTrigger = before + after
      editorHandleRef.current?.setText(withoutTrigger, start)

      const picked = (
        await fileDialog.showOpenDialog(
          kind === 'file'
            ? {
                title: localize('acp.mention.pickFile.title', 'Select File to Mention'),
                canSelectFiles: true,
                canSelectFolders: false,
                openLabel: localize('acp.mention.pickFile.open', 'Mention'),
                ...(mentionRoot ? { defaultUri: mentionRoot } : {}),
              }
            : {
                title: localize('acp.mention.pickFolder.title', 'Select Folder to Mention'),
                canSelectFiles: false,
                canSelectFolders: true,
                openLabel: localize('acp.mention.pickFolder.open', 'Mention'),
                ...(mentionRoot ? { defaultUri: mentionRoot } : {}),
              },
        )
      )?.[0]
      if (!picked) {
        // Cancelled: leave the trigger-stripped buffer, restore focus/caret.
        requestFrame(() => {
          const el = editorHandleRef.current
          if (el) {
            el.focus()
            el.setSelectionRange(start, start)
          }
        })
        return
      }

      const mention = toMentionName(picked, mentionRoot)
      // Space the pill off the preceding text so `@<name>` keeps its boundary.
      const needsLeadingSpace = before.length > 0 && !/\s/.test(before[before.length - 1]!)
      const lead = needsLeadingSpace ? ' ' : ''
      const insertStart = before.length + lead.length
      // Rebuild the buffer with the (optional) leading space, then drop the pill
      // in at the trigger position via the range-tracked insert.
      editorHandleRef.current?.setText(before + lead + after, insertStart)
      editorHandleRef.current?.insertRef(
        mentionEntryToRef({ uri: mention.uri, relPath: mention.name }, kind),
        insertStart,
        insertStart,
      )
      setMentionDismissed(true)
      requestFrame(() => editorHandleRef.current?.focus())
    },
    [fileDialog, mentionRoot, requestFrame],
  )

  const acceptHistory = useCallback(
    (entry: string): void => {
      const draft = historyDraftRef.current
      const el = editorHandleRef.current
      if (el) {
        // Previewing history is transient (hover/↑↓ rewrite the buffer with
        // setText, which clears Monaco's undo stack). Commit the accepted entry
        // as the ONE undoable step draft → entry, so a single Ctrl+Z restores
        // the draft no matter how many previews happened.
        el.setText(draft, draft.length)
        el.setTextUndoable(entry, entry.length)
      }
      setHistoryOpen(false)
      requestFrame(() => {
        const handle = editorHandleRef.current
        if (handle) handle.setSelectionRange(handle.getText().length, handle.getText().length)
      })
    },
    [requestFrame],
  )

  const restoreHistoryDraft = useCallback((): void => {
    const draft = historyDraftRef.current
    setHistoryOpen(false)
    editorHandleRef.current?.setText(draft, draft.length)
  }, [])

  // Push the selected history entry into the editor as the user navigates.
  // Deliberately NOT undoable: hover/↑↓ previews must not leave undo steps.
  // The dependencies intentionally exclude `text`, so the synchronous double
  // write in acceptHistory cannot re-run this and wipe the committed history.
  useEffect(() => {
    if (!historyOpen) return
    const entry = historyEntries[historyIndex] ?? ''
    editorHandleRef.current?.setText(entry, entry.length)
  }, [historyOpen, historyIndex, historyEntries])

  popoverStateRef.current = {
    slashOpen,
    mentionOpen,
    hashOpen,
    historyOpen,
    slashMatches,
    mentionMatches,
    hashMatches: hashEntries,
    slashIndex,
    mentionIndex,
    hashIndex,
    historyIndex,
    historyEntries,
    mentionQuery,
    hashQuery,
    acceptSlash,
    acceptMention,
    acceptContextRef,
    acceptHistory,
    restoreHistoryDraft,
  }

  const submit = async (e?: FormEvent | KeyboardEvent): Promise<void> => {
    e?.preventDefault()
    // Allow an image-only prompt (no text) as long as something is attached.
    if (!text.trim() && images.length === 0) return

    // Local slash commands are editor actions, not prompts. Intercept only an
    // exact single-token command and only when no refs/context/images would be
    // silently dropped. Clear FIRST: Rewind deposits its backfill while the
    // command runs, and a later clear would erase it.
    const commandRefs = editorHandleRef.current?.listRefs() ?? []
    if (commandRefs.length === 0 && contexts.length === 0 && images.length === 0) {
      const local = matchLocalSlashCommand(text, localSlashCommands)
      if (local !== undefined) {
        const commandText = text
        setSlashDismissed(true)
        setSlashIndex(0)
        editorHandleRef.current?.setText('', 0)
        editorHandleRef.current?.clearHistory()
        setText('')
        AcpPromptDraftCache.clear(session.id)
        let handled = false
        try {
          handled = (await commandService.executeCommand<boolean>(local.actionId)) === true
        } catch {
          handled = false
        }
        if (!handled) {
          // Cancelled picker / unsupported target: restore what the user typed.
          editorHandleRef.current?.setText(commandText, commandText.length)
          setText(commandText)
          editorHandleRef.current?.clearHistory()
          requestFrame(() => editorHandleRef.current?.focus())
        }
        return
      }
    }

    const minLen = config.get<number>('acp.prompt.confirmShortFirstMessageLength') ?? 0
    if (
      minLen > 0 &&
      !isSideTask &&
      !hasUserMessages &&
      text.trim().length < minLen &&
      images.length === 0
    ) {
      const { confirmed } = await dialogService.confirm({
        message: localize('acp.prompt.confirmShort.message', 'Send this short message?'),
        detail: localize(
          'acp.prompt.confirmShort.detail',
          'Your first message is quite short. Are you sure you want to send it?',
        ),
        primaryButton: localize('acp.prompt.confirmShort.send', 'Send'),
        cancelButton: localize('acp.prompt.confirmShort.cancel', 'Keep Editing'),
        type: 'info',
      })
      if (!confirmed) return
    }

    const value = text
    const refs = editorHandleRef.current?.listRefs() ?? []
    const attached = contexts
    const attachedImages = images
    const attachedFiles = promptFiles
    // Stash the full submitted draft so cancelling the turn before any response
    // arrives can restore it verbatim (onDidCancelForRestore → drain below).
    // Cleared by the session once the turn settles without a cancel.
    AcpPromptCancelledDraftStash.save(session.id, {
      text: value,
      refs,
      contexts: attached,
      images: attachedImages,
      files: attachedFiles,
    })
    editorHandleRef.current?.clearRefs()
    editorHandleRef.current?.setText('', 0)
    // setText is a no-op when the buffer is already empty (image-only send), but
    // submit must still discard the previous turn's undo history.
    editorHandleRef.current?.clearHistory()
    setText('')
    AcpPromptDraftCache.clear(session.id)
    setContexts([])
    commitImages(() => [])
    setPromptFiles([])
    imageUndo.reset()
    syncImageUndoState()
    setHistoryOpen(false)
    setSlashDismissed(false)
    setMentionDismissed(false)
    setHashDismissed(false)
    setSlashIndex(0)
    setMentionIndex(0)
    setHashIndex(0)
    historyService.push(value)
    // sendPrompt is fire-and-forget and optimistic, so the submit point is the
    // only reliable place to record the command the user actually sent.
    if (!session.readOnly) {
      const sentCommand = matchSentSlashCommand(value, commands)
      if (sentCommand !== undefined) slashCommandUsageService.record(sentCommand.name)
    }
    if (attachedFiles.length > 0) {
      void session.sendPrompt(value, refs, attached, attachedImages, attachedFiles)
    } else {
      void session.sendPrompt(value, refs, attached, attachedImages)
    }
  }

  const revealContext = (ctx: SelectionContext, target: OpenTarget = 'default'): void => {
    let resource: URI
    try {
      resource = URI.parse(ctx.uri)
    } catch {
      return
    }
    const selection = {
      startLineNumber: ctx.startLine,
      startColumn: 1,
      endLineNumber: ctx.endLine,
      endColumn: 1,
    }
    const createInput = (): FileEditorInput =>
      instantiation.createInstance(FileEditorInput, resource)
    const openDefault = (input: FileEditorInput): void => {
      // openEditor can dedupe to an existing tab (possibly in another window)
      // and dispose `input`; reveal against the instance it returns.
      openEditorAndReveal(editorService, input, selection, {
        pinned: false,
        focus: false,
        ...(target === 'side' ? { revealIfOpened: false } : {}),
      })
    }
    if (target === 'newWindow' && editorGroups && auxiliaryWindows) {
      const input = createInput()
      void openFreshInputWithTarget(
        {
          groups: editorGroups,
          aux: auxiliaryWindows,
          inst: instantiation,
          uriIdentity,
        },
        input,
        target,
        { pinned: false },
      ).then((result) => {
        if (result.handled) {
          if (result.editor instanceof FileEditorInput) {
            void revealSelectionInInput(result.editor, selection, undefined, { focus: false })
          }
          return
        }
        openDefault(input.isDisposed ? createInput() : input)
      })
      return
    }
    if (target === 'side' && editorGroups) ensureSideGroup(editorGroups)
    openDefault(createInput())
  }

  // Editor content/caret changed. For programmatic writes (history nav, accept-
  // pick, draft restore) we only mirror text/caret into state; the "user typing"
  // side effects — history close, `@@`/`@#` picker, popover dismissal resets —
  // must run only for real keystrokes, matching the old controlled textarea.
  //
  // `kind` separates a genuine text edit from a bare cursor move. Real Monaco
  // fires a deferred cursor event after a programmatic setText settles, arriving
  // as source:'user' (it lands outside the runProgrammatic window); treating that
  // as typing would close a just-opened history popover (see onEditorArrowUp).
  // So the content-dependent side effects run only on kind==='content'.
  const onEditorChange = (
    v: string,
    c: number,
    source: PromptChangeSource,
    kind: PromptChangeKind,
  ): void => {
    if (source === 'program') {
      setText(v)
      setCaret(c)
      // A programmatic insert (accept-pick, drop) is a real edit: it bumps the
      // model version and closes the redo branch, so the image gate must be
      // re-evaluated or a stale-true availability key would swallow Ctrl+Z.
      if (kind === 'content') {
        imageUndo.invalidateRedo()
        syncImageUndoState()
      }
      return
    }
    if (source === 'undo' || source === 'redo') {
      // Monaco's own history moved the text (and may have restored/retired
      // pills). Mirror it and re-evaluate the image gate — the alternative
      // version now sits where the image stack expects it — but never run
      // typing side effects (history close, `@@` picker, dismissal resets).
      setText(v)
      setCaret(c)
      syncImageUndoState()
      return
    }
    if (kind === 'cursor') {
      // Bare caret move (no text edit): only mirror the caret so popover
      // gating that keys off `caret` stays accurate; never close history or
      // re-trigger pickers/dismissals.
      setCaret(c)
      return
    }
    if (historyOpen) setHistoryOpen(false)
    const trigger = detectFilePickerTrigger(v, c)
    if (trigger) {
      void openFilePicker(v, trigger.kind, trigger.start)
      return
    }
    setText(v)
    setCaret(c)
    // A fresh edit discards the image redo branch (standard undo semantics);
    // already-attached images stay undoable while the text version matches.
    imageUndo.invalidateRedo()
    syncImageUndoState()
    if (extractSlashQuery(v, c) === null) setSlashDismissed(false)
    if (extractHashQuery(v, c) === null) setHashDismissed(false)
    if (extractMentionQuery(v, c) === null) setMentionDismissed(false)
    setSlashIndex(0)
    setHashIndex(0)
    setMentionIndex(0)
  }

  // Enter with no open popover submits (popover Enter is claimed by the global
  // command gated on `acpPromptPopupVisible`, which fires before the editor's
  // command). Returns true when consumed so the editor doesn't insert a newline.
  const onEditorEnter = (): boolean => {
    if (popoverOpen) return false
    void submit()
    return true
  }

  // The editor mounted: rebuild any restored draft's reference pills over the
  // already-seeded display text (initialText carried the raw text; the pills need
  // the tracker, which only exists once Monaco is up). Also flips `editorReady`
  // so the inbox drains above can finally consume deposits queued while Monaco
  // was still loading.
  const onEditorReady = (): void => {
    setEditorReady(true)
    const seed = switchSeedRef.current
    const refs = seed !== null ? seed.refs : initialDraftRef.current.refs
    if (seed !== null) {
      // Undo versions are engine-local; entries recorded against the previous
      // engine can never line up with the new one's history.
      imageUndo.reset()
      syncImageUndoState()
    }
    // Restore on every ready call: StrictMode mounts the editor twice in dev,
    // and the first (discarded) instance must not consume the seed.
    if (refs.length > 0) editorHandleRef.current?.restoreRefs(refs)
    if (seed !== null) requestFrame(() => editorHandleRef.current?.focus())
    const pending = pendingRemoteDraftRef.current
    if (pending !== undefined) {
      applyRemoteDraft(pending.draft)
      // Same StrictMode guard: keep the pending draft for the second mount,
      // then clear it after the mount flush settles.
      queueMicrotask(() => {
        if (pendingRemoteDraftRef.current === pending) pendingRemoteDraftRef.current = undefined
      })
    }
  }

  // ArrowUp on the first line opens history when nothing else is open. Returns
  // true when consumed so Monaco doesn't also move the cursor.
  const onEditorArrowUp = (): boolean => {
    if (popoverOpen || historyEntries.length === 0) return false
    historyDraftRef.current = text
    setHistoryIndex(0)
    setHistoryOpen(true)
    return true
  }

  // Right-click in the prompt area: attachment image chips, selection-context
  // chips and @/# ref pills get their own copy menu (MenuId.AcpPromptContext).
  // Anything else falls
  // through untouched — no preventDefault — so the enclosing ChatBody's
  // timeline menu (or native behaviour) still applies. Monaco's own menu is
  // already disabled (`contextmenu: false`), so the event bubbles up here.
  const onPromptContextMenu = (e: ReactMouseEvent): void => {
    // Swallow Chromium's keyup supplement: with focus inside the prompt, the
    // ContextMenu key re-dispatches a detail:0 / button:-1 contextmenu on keyup
    // — keydown preventDefault cannot cancel it. Untrapped, it would hit-test
    // whatever sits at the focus holder's centre and open this menu there.
    if (isKeyupContextMenuSupplement(e)) return
    const el = e.target as HTMLElement
    // The chip testid lands on the <img> itself (ChatImage); the querySelector
    // fallback keeps the lookup robust if that ever moves to a wrapper.
    const imageChip = el.closest('[data-testid="acp-prompt-image-chip"]')
    const contextChip = el.closest('[data-testid="acp-selection-context-chip"]')
    // The menu kind comes from the hit source, not target.kind: ref pills also
    // carry kind:'text' (their copy text is pre-resolved via refCopyText).
    let target: AcpContextMenuTarget | undefined
    let menuKind: 'image' | 'text' | 'ref' | undefined
    if (imageChip) {
      const src =
        imageChip.getAttribute('src') ?? imageChip.querySelector('img')?.getAttribute('src')
      if (src) {
        target = { kind: 'image', src }
        menuKind = 'image'
      }
    } else if (contextChip) {
      const text = contextChip.getAttribute('data-context-text')
      if (text) {
        target = { kind: 'text', text }
        menuKind = 'text'
      }
    } else {
      const ref = editorHandleRef.current?.refAtClientPoint(e.clientX, e.clientY)
      if (ref) {
        target = { kind: 'text', text: refCopyText(ref) }
        menuKind = 'ref'
      }
    }
    if (!target || !menuKind) return
    e.preventDefault()
    // Keep ChatBody's timeline context menu from opening on top of ours.
    e.stopPropagation()
    widgetService.setPromptContextTarget(menuKind)
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      args: [{ sessionId: session.id, target }],
      keyboard: isKeyboardContextMenu(e),
      contextTag: menuKind,
    })
  }

  const onPromptDragOver = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!dragContainsResources(e.dataTransfer)) return
    e.preventDefault()
    // NB: do NOT stopPropagation here. When hosted inside an editor group
    // (full-screen session) the body's own dragover handler must still run so it
    // can detect the pointer is over this input (isWithinPromptDropHost) and
    // clear its "open here" overlay — otherwise both glow at once. The drop
    // handler below DOES stopPropagation so the body never re-opens the file.
    e.dataTransfer.dropEffect = 'copy'
    if (!dropActive) setDropActive(true)
  }

  const onPromptDragLeave = (e: React.DragEvent<HTMLDivElement>): void => {
    // Only clear when the pointer actually left the host. The host nests a
    // Monaco editor, so moving from the host padding onto the editor fires a
    // `dragleave` whose relatedTarget is still inside the host — clearing there
    // would make the outline flicker (mirrors EditorGroupView.handleBodyDragLeave).
    const host = dropHostRef.current
    const next = e.relatedTarget as Node | null
    if (host && next && host.contains(next)) return
    if (dropActive) setDropActive(false)
  }

  const onPromptDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    setDropActive(false)
    if (!dragContainsResources(e.dataTransfer)) return
    // A resource drop is ours to handle: preventDefault + stopPropagation up
    // front so it can never bubble to the editor group body (which would open
    // the file) or trigger the browser's navigate-to-file default — even when
    // the drop lands on a part of the input we don't end up consuming.
    e.preventDefault()
    e.stopPropagation()

    // OS-external image files carry real File objects; route them by MIME.
    const imageFiles = Array.from(e.dataTransfer.files ?? []).filter((f) =>
      f.type.startsWith('image/'),
    )
    if (imageFiles.length > 0) void acceptImageFiles(imageFiles)

    // Split remaining resources: image URIs (internal drag from Explorer, or
    // OS files whose File object we already consumed above) become attachments;
    // everything else becomes an @-mention.
    const droppedFileCount = e.dataTransfer.files?.length ?? 0
    const resources = readDroppedResources(e)
    const imageUris: URI[] = []
    const mentionUris: URI[] = []
    for (const uri of resources) {
      if (mimeTypeForFileName(uri.path) !== '') imageUris.push(uri)
      else mentionUris.push(uri)
    }
    // Only read image URIs when there were no File objects for them (internal
    // drag). When the OS provided Files we already handled them via imageFiles;
    // reading again would double-attach.
    if (droppedFileCount === 0 && imageUris.length > 0) void acceptImageUris(imageUris)

    if (mentionUris.length === 0) return
    const picks = mentionUris.map((uri) => toMentionName(uri, mentionRoot))
    const el = editorHandleRef.current
    if (!el) return
    // One undo group for the whole drop: the pills are one user gesture, so a
    // single Ctrl+Z must take them all out (and Ctrl+Y restore them).
    el.insertRefs(
      picks.map((p) => mentionEntryToRef({ uri: p.uri, relPath: p.name }, 'file')),
      el.getCaret(),
    )
    setMentionDismissed(true)
    requestFrame(() => el.focus())
  }

  // Safety net for the drop-highlight: a drag can end without ever firing a
  // `drop`/`dragleave` on our host — the user presses Esc, or releases over a
  // different element (the drop lands elsewhere). Both surface as a window-level
  // `dragend`, and any completed drop anywhere fires a window `drop`. Clear the
  // outline on either so it can never stay stuck (VSCode's chat input clears on
  // every drop/leave for the same reason).
  useEffect(() => {
    if (!dropActive) return
    // A movable editor: the drag can end in an auxiliary window, where the main
    // window's document never sees the event.
    const view = dropHostRef.current?.ownerDocument.defaultView
    if (!view) return
    const clear = (): void => setDropActive(false)
    view.addEventListener('dragend', clear)
    view.addEventListener('drop', clear)
    return () => {
      view.removeEventListener('dragend', clear)
      view.removeEventListener('drop', clear)
    }
  }, [dropActive])

  // Attach an image lifted off the OS clipboard by the main process (base64
  // PNG). Mirrors acceptImageFiles' gating + validation + one-shot rejection.
  const acceptClipboardImage = useCallback(
    async (image: { dataBase64: string; mimeType: string; byteSize: number }): Promise<void> => {
      if (!imageSupported) {
        notification.notify({
          severity: Severity.Info,
          message: localize(
            'acp.image.unsupported',
            'The current agent does not support image input.',
          ),
        })
        return
      }
      // Capture the version before the first await: the attach belongs to the
      // moment the user pasted, not to when compression finishes.
      const altVersion = editorHandleRef.current?.getAlternativeVersionId()
      const undoGeneration = imageUndo.generation
      const prepared = await prepareImageBlob(
        {
          mimeType: image.mimeType,
          byteSize: image.byteSize,
          toBlob: () => base64ToBlob(image.dataBase64, image.mimeType),
        },
        images.length,
        imageLimits,
      )
      if (!prepared.ok) {
        notification.notify({
          severity: Severity.Warning,
          message: imageRejectMessage(prepared.reason, imageLimits),
        })
        return
      }
      const added = await blobToPromptImage(prepared.blob, generateUuid())
      commitImages((prev) => [...prev, added])
      imageUndo.recordAttach([added], altVersion, undoGeneration)
      syncImageUndoState()
      editorHandleRef.current?.focus()
    },
    [
      imageSupported,
      images.length,
      imageLimits,
      notification,
      commitImages,
      imageUndo,
      syncImageUndoState,
    ],
  )

  // EditContext fallback: read the clipboard image via the main-process
  // `clipboard` module (the reliable source — see onPromptPaste). Silent when
  // the clipboard holds no image so a plain-text paste isn't disturbed.
  const readClipboardImageFromHost = useCallback(async (): Promise<void> => {
    try {
      const image = await hostService.readClipboardImage()
      if (image) await acceptClipboardImage(image)
    } catch (err) {
      console.debug('[acp-prompt] host clipboard image read failed', err)
    }
  }, [hostService, acceptClipboardImage])

  // Ctrl+V of a screenshot / copied image: attach it. Non-image pastes fall
  // through to the editor.
  //
  // Monaco's `editContext: true` binds a Chromium `EditContext` to the inner
  // `native-edit-context` div. That element (and its DOM ancestors *inside* the
  // Monaco tree) never dispatch `paste` to ordinary `addEventListener` handlers —
  // EditContext owns the input pipeline — so a listener on the editor's own DOM
  // node never fires. The paste event does still propagate (capture phase) down
  // to the surrounding React host div, which is outside Monaco's DOM, so we
  // listen there (see the effect that binds this to `dropHostRef`). Even when it
  // fires, the synchronous `ClipboardEvent` carries no image bytes in this
  // context and `navigator.clipboard.read()` is gated behind an Electron
  // permission the app doesn't grant, so we read the image from the main process.
  const onPromptPaste = useCallback(
    (e: ClipboardEvent): void => {
      const items = e.clipboardData?.items
      const files: File[] = []
      if (items) {
        for (const item of Array.from(items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile()
            if (file) files.push(file)
          }
        }
      }
      if (files.length > 0) {
        e.preventDefault()
        void acceptImageFiles(files)
        return
      }
      // Nothing in the sync event. If the agent takes images, ask the main
      // process whether the OS clipboard holds one (EditContext hid it here).
      // Don't preventDefault — a plain-text paste must still reach the editor.
      if (imageSupported) void readClipboardImageFromHost()
    },
    [imageSupported, acceptImageFiles, readClipboardImageFromHost],
  )

  // Bind the paste handler on the host div (outside Monaco's DOM) in the capture
  // phase — the only place a `paste` reliably surfaces with editContext:true.
  useEffect(() => {
    const host = dropHostRef.current
    if (!host) return
    const handler = (e: ClipboardEvent): void => onPromptPaste(e)
    host.addEventListener('paste', handler, true)
    return () => host.removeEventListener('paste', handler, true)
  }, [onPromptPaste])

  return (
    <form
      ref={promptFormRef}
      className={styles['promptForm']}
      data-testid="acp-prompt"
      onSubmit={submit}
      onContextMenu={onPromptContextMenu}
    >
      {topAccessory != null && <div className={styles['promptTopAccessory']}>{topAccessory}</div>}
      <SelectionContextChips
        contexts={contexts}
        onRemove={(i) => setContexts((prev) => prev.filter((_, idx) => idx !== i))}
        onReveal={revealContext}
      />
      <PromptImageChips
        images={images}
        onRemove={(id) => {
          // A hand-removed chip must not come back on Ctrl+Z; it is a new edit,
          // so the redo half of the image history dies with it.
          imageUndo.dropEntriesFor([id])
          imageUndo.invalidateRedo()
          commitImages((prev) => prev.filter((img) => img.id !== id))
          syncImageUndoState()
        }}
      />
      <PromptFileChips
        files={promptFiles}
        onRemove={(id) => setPromptFiles((prev) => prev.filter((file) => file.id !== id))}
      />
      <div className={styles['promptComposer']}>
        {historyOpen && historyEntries.length > 0 ? (
          <PromptHistoryPopover
            entries={historyEntries}
            activeIndex={Math.min(historyIndex, Math.max(historyEntries.length - 1, 0))}
            onSelect={(entry) => {
              acceptHistory(entry)
            }}
            onHover={setHistoryIndex}
          />
        ) : slashOpen ? (
          <SlashCommandPopover
            commands={slashMatches}
            activeIndex={Math.min(slashIndex, Math.max(slashMatches.length - 1, 0))}
            onSelect={acceptSlash}
            onHover={setSlashIndex}
          />
        ) : hashOpen && hashQuery !== null ? (
          <ContextPopover
            entries={hashEntries}
            activeIndex={Math.min(hashIndex, Math.max(hashEntries.length - 1, 0))}
            loading={hashLoading}
            onSelect={(entry) => acceptContextRef(entry, hashQuery)}
            onHover={setHashIndex}
          />
        ) : mentionOpen && mentionQuery !== null ? (
          <MentionPopover
            entries={mentionMatches}
            activeIndex={Math.min(mentionIndex, Math.max(mentionMatches.length - 1, 0))}
            loading={filesLoading}
            onSelect={(entry) => acceptMention(entry, mentionQuery)}
            onHover={setMentionIndex}
          />
        ) : null}
        <div
          ref={dropHostRef}
          className={[styles['promptEditorHost'], dropActive && styles['dropActive']]
            .filter(Boolean)
            .join(' ')}
          data-testid="acp-prompt-drop-host"
          onDragOver={onPromptDragOver}
          onDragLeave={onPromptDragLeave}
          onDrop={onPromptDrop}
        >
          {richMarkdownEnabled ? (
            <Suspense fallback={<div className={styles['promptEditorInner']} />}>
              <PromptRichEditor
                handleRef={editorHandleRef}
                configService={config}
                contextKeyService={contextKeyService}
                placeholder={localize('acp.prompt.placeholder', 'Ask the agent…')}
                autoFocus={autoFocus}
                initialText={editorSeed.text}
                initialCaret={editorSeed.caret}
                onChange={onEditorChange}
                onEnter={onEditorEnter}
                onArrowUp={onEditorArrowUp}
                onDidResetHistory={() => {
                  imageUndo.reset()
                  syncImageUndoState()
                }}
                onCompositionChange={onCompositionChange}
                onEditorReady={onEditorReady}
                vim={promptVim}
              />
            </Suspense>
          ) : (
            <PromptMonacoEditor
              handleRef={editorHandleRef}
              configService={config}
              contextKeyService={contextKeyService}
              placeholder={localize('acp.prompt.placeholder', 'Ask the agent…')}
              autoFocus={autoFocus}
              initialText={editorSeed.text}
              initialCaret={editorSeed.caret}
              onChange={onEditorChange}
              onEnter={onEditorEnter}
              onArrowUp={onEditorArrowUp}
              onDidResetHistory={() => {
                // setValue wiped Monaco's history; image entries keyed to the old
                // alternative versions can never line up again.
                imageUndo.reset()
                syncImageUndoState()
              }}
              onCompositionChange={onCompositionChange}
              onEditorReady={onEditorReady}
              vim={promptVim}
            />
          )}
        </div>
      </div>
      <div className={styles['promptActions']}>
        <ConfigOptionsBar session={session} handleRef={configBarRef} />
        {totalRunningMs > 0 || running ? (
          <span
            className={styles['sessionTimerInline']}
            data-tooltip={localize('acp.session.runningTime', 'Session running time')}
          >
            {formatRunningTime(totalRunningMs)}
          </span>
        ) : null}
        <GenerationSpeedIndicator session={session} />
        <CompactionThresholdChip session={session} />
        <SessionCostIndicator session={session} />
        <UsageIndicator session={session} />
        <CollapseModePicker
          mode={collapseMode}
          onSelect={(next) => session.setCollapseMode(next)}
          onFocusInput={() => editorHandleRef.current?.focus()}
        />
        {running ? <StopButton onCancel={() => void session.cancelTurn()} /> : null}
        <SendButton
          session={session}
          running={running}
          disabled={!text.trim() && images.length === 0}
          onSend={() => {
            void submit()
          }}
        />
      </div>
      {ctxMenu && (
        <AgentChatContextMenu
          menuId={MenuId.AcpPromptContext}
          state={ctxMenu}
          commandService={commandService}
          contextKeyService={contextKeyService}
          onClose={() => {
            setCtxMenu(null)
            widgetService.setPromptContextTarget(undefined)
          }}
        />
      )}
    </form>
  )
}

/**
 * If the buffer represents an in-progress slash command (starts with `/` and
 * the caret still sits inside the leading command-name token), return the
 * substring after the slash for filtering. Otherwise null to signal "not a
 * slash command", which collapses the popover.
 *
 * Caret-aware (mirrors {@link extractMentionQuery}): the command name is the
 * run from `/` up to the first whitespace. As long as the caret is within that
 * token the popover stays open — even when the user has already typed body
 * text after a space — so one can prepend `/<cmd>` to an existing prompt.
 * Once the caret moves past the whitespace the user is editing the body, and
 * we collapse.
 */
export function extractSlashQuery(text: string, caret: number): string | null {
  if (!text.startsWith('/')) return null
  let end = 1
  while (end < text.length && !/\s/.test(text[end]!)) end++
  if (caret > end) return null
  return text.slice(1, end)
}

function imageRejectMessage(reason: ImageRejectReason, limits: ImageLimits): string {
  switch (reason) {
    case 'unsupported-type':
      return localize(
        'acp.image.reject.type',
        'Unsupported image type. Use PNG, JPEG, WebP, or GIF.',
      )
    case 'original-too-large':
      return localize(
        'acp.image.reject.originalSize',
        'The original image exceeds {mb} MB and cannot be attached.',
        { mb: Math.round(MAX_IMAGE_ORIGINAL_BYTES / (1024 * 1024)) },
      )
    case 'too-large':
      return localize(
        'acp.image.reject.size',
        'Image is too large (compression failed or the result still exceeds {mb} MB; GIFs are not compressed).',
        { mb: Math.round(limits.maxBytes / (1024 * 1024)) },
      )
    case 'too-many':
      return localize('acp.image.reject.count', 'Too many images attached (max {n}).', {
        n: limits.maxCount,
      })
  }
}

/**
 * Value equality for the local save effect: a draft just applied from the phone
 * must be written back as an echo instead of being published again.
 */
function sameDraft(a: AcpPromptDraft | undefined, b: AcpPromptDraft | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.text !== b.text) return false
  if (refKey(a) !== refKey(b)) return false
  if (contextKey(a) !== contextKey(b)) return false
  if (
    (a.images ?? []).map((image) => image.id).join('|') !==
    (b.images ?? []).map((image) => image.id).join('|')
  ) {
    return false
  }
  return (
    (a.files ?? []).map((file) => file.id).join('|') ===
    (b.files ?? []).map((file) => file.id).join('|')
  )
}

function base64ToBlob(dataBase64: string, mimeType: string): Blob {
  const binary = atob(dataBase64)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new Blob([bytes], { type: mimeType })
}

function refKey(draft: AcpPromptDraft): string {
  return (draft.refs ?? []).map((ref) => `${ref.ref.id}:${ref.start}:${ref.end}`).join('|')
}

function contextKey(draft: AcpPromptDraft): string {
  return (draft.contexts ?? [])
    .map((context) => `${context.uri}:${context.startLine}:${context.endLine}`)
    .join('|')
}

/**
 * Append incoming selection contexts, dropping duplicates (same file + exact
 * line range) so re-triggering on the same selection doesn't stack chips.
 */
function mergeContexts(
  prev: readonly SelectionContext[],
  incoming: readonly SelectionContext[],
): readonly SelectionContext[] {
  const key = (c: SelectionContext): string => `${c.uri}:${c.startLine}-${c.endLine}`
  const seen = new Set(prev.map(key))
  const out = [...prev]
  for (const c of incoming) {
    const k = key(c)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(c)
  }
  return out
}
