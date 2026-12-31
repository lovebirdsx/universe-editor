import {
  accountUsageKey,
  type MobileSessionRef,
  type MobileSessionSettings,
  type MobileTimelineMessageItem,
  type MobileTimelineNoticeItem,
} from '@universe-editor/mobile-protocol'
import { useEffect, useRef, useState } from 'react'
import { BottomSheet } from '../components/BottomSheet.js'
import { Spinner } from '../components/Spinner.js'
import type { MobileClient } from '../state/mobileClient.js'
import { localRefKey, parseSessionRouteKey, sessionRouteKey } from '../state/refs.js'
import type { PermissionClearedInfo } from '../state/sessionStore.js'
import { useStore } from '../state/useStore.js'
import { commandErrorText, strings } from '../strings.js'
import { errorCode } from '../errors.js'
import { writeClipboardImage, writeClipboardText } from '../clipboard.js'
import { Composer, type ComposerPrefill } from './Composer.js'
import {
  clipSideTaskQuote,
  depositComposerPrefill,
  sideTaskQuoteText,
  takeComposerPrefill,
} from './composerPrefill.js'
import { ConfigSheet } from './ConfigSheet.js'
import { CopyImageOverlay } from './CopyImageOverlay.js'
import { ElicitationSheet } from './ElicitationSheet.js'
import { PushBranchSheet } from '../git/PushBranchSheet.js'
import {
  MessageImageTooLargeError,
  MessageImageUnavailableError,
  renderMessageImage,
} from './messageImage.js'
import { MessageActionsSheet } from './MessageActionsSheet.js'
import { McpServersSheet } from './McpServersSheet.js'
import { clearPermissionFeedbackDraft, PermissionSheet } from './PermissionSheet.js'
import { PlanPanel } from './PlanPanel.js'
import { SessionReportOverlay } from '../report/SessionReportOverlay.js'
import { RewindPreviewSheet } from './RewindPreviewSheet.js'
import { SessionHeader } from './SessionHeader.js'
import { SessionMenuSheet } from './SessionMenuSheet.js'
import { resolveEnabledMcpNames, toggleMcpSelection } from './sessionSettings.js'
import { readSessionDisplayPreference, type SessionDisplayPreference } from './sessionDisplay.js'
import { isSessionConnecting, isSessionWorking } from './sessionStatus.js'
import { SideTasksSheet } from './SideTasksSheet.js'
import { SubagentModelSheet } from './SubagentModelSheet.js'
import { hasCopyableContent, Timeline } from './Timeline.js'
import { useSessionAccountUsage } from './useSessionAccountUsage.js'
import { useVisualViewportHeight } from './useVisualViewport.js'

const TOAST_MS = 3_000
export const SESSION_LOAD_TIMEOUT_MS = 15_000

type SettingsView = 'subagent' | 'mcp'

type SessionSettingsState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly settings: MobileSessionSettings }
  | { readonly status: 'failed'; readonly message: string }

interface MessageActionsTarget {
  readonly item: MobileTimelineMessageItem | MobileTimelineNoticeItem
  readonly element: HTMLDivElement
}

export interface SessionPageProps {
  readonly client: MobileClient
  readonly sessionKey: string
  /** A command returned this ref (fork / side task); subscribe directly. */
  readonly initialRef?: MobileSessionRef | undefined
  readonly onOpenSessionRef?: ((ref: MobileSessionRef) => void) | undefined
  readonly onBack: () => void
  /** Workspace of a closed catalog row, used if this session must be reopened. */
  readonly workspaceFolder?: string | undefined
  readonly workspaceAuthority?: string | undefined
  /** Close/remove succeeded: return to wherever the session was opened. */
  readonly onFinished: () => void
  /** Inbox "待审批" rows ask the page to reveal the pending card immediately. */
  readonly focusPending?: boolean | undefined
}

export function SessionPage({
  client,
  sessionKey,
  initialRef,
  onOpenSessionRef,
  onBack,
  workspaceFolder,
  workspaceAuthority,
  onFinished,
  focusPending,
}: SessionPageProps) {
  // The ref that opened this route must survive later prop clearing without
  // re-running `openSession(durable-id)` before the hub mirror contains it.
  const initialRefRef = useRef(initialRef)
  useEffect(() => {
    initialRefRef.current = initialRef
  }, [initialRef])
  useEffect(() => {
    const ref = initialRefRef.current
    if (ref !== undefined && sessionRouteKey(ref) === sessionKey) client.openSessionRef(ref)
    else client.openSession(sessionKey)
    return () => client.unsubscribeSession()
  }, [client, sessionKey])

  const state = useStore(client.getSessionStore())
  const inbox = useStore(client.getInboxStore())
  const socketState = useStore(client.getSocketStateStore())
  const invalidFrame = useStore(client.getInvalidFrameStore())
  const viewportHeight = useVisualViewportHeight()
  const online = socketState === 'connected'
  const activeSessionKey = state.ref === undefined ? sessionKey : sessionRouteKey(state.ref)
  const accountSummary =
    state.removed ||
    state.ref === undefined ||
    state.summary === undefined ||
    (sessionKey !== activeSessionKey && sessionKey !== localRefKey(state.ref)) ||
    localRefKey(state.ref) !== localRefKey(state.summary.ref)
      ? undefined
      : state.summary
  const accountKey =
    accountSummary === undefined
      ? undefined
      : accountUsageKey(accountSummary.agentId, accountSummary.authority)
  const [displayMode] = useState<SessionDisplayPreference>(() => readSessionDisplayPreference())

  const [toast, setToast] = useState<string | undefined>(undefined)
  const [menuOpen, setMenuOpen] = useState(false)
  const [accountUsageOpenFor, setAccountUsageOpenFor] = useState<string | undefined>(undefined)
  const accountUsageOpen = accountKey !== undefined && accountUsageOpenFor === accountKey
  const accountUsage = useSessionAccountUsage(
    client,
    activeSessionKey,
    accountKey,
    accountSummary?.status,
    online,
    accountUsageOpen,
  )
  useEffect(() => setAccountUsageOpenFor(undefined), [sessionKey, accountKey])
  const [pushOpen, setPushOpen] = useState(false)
  const [configSheetId, setConfigSheetId] = useState<string | undefined>(undefined)
  const [busyConfigId, setBusyConfigId] = useState<string | undefined>(undefined)
  const [settingsState, setSettingsState] = useState<SessionSettingsState>({ status: 'idle' })
  const [settingsView, setSettingsView] = useState<SettingsView | undefined>(undefined)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const settingsRequest = useRef(0)
  const [loadTimedOut, setLoadTimedOut] = useState(false)
  const [retryToken, setRetryToken] = useState(0)
  const [messageActions, setMessageActions] = useState<MessageActionsTarget | undefined>(undefined)
  const [copyImagePreview, setCopyImagePreview] = useState<Blob | undefined>(undefined)
  const [rewindMessageId, setRewindMessageId] = useState<string | undefined>(undefined)
  const [sideTasksOpen, setSideTasksOpen] = useState(false)
  const [reportOpen, setReportOpen] = useState(false)
  const [prefill, setPrefill] = useState<ComposerPrefill | undefined>(undefined)
  const [reopening, setReopening] = useState(false)
  const handledCleared = useRef<PermissionClearedInfo | undefined>(undefined)
  const footerRef = useRef<HTMLDivElement | null>(null)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // Switching sessions must not leave the previous session's menu open.
  useEffect(() => {
    setMenuOpen(false)
    setPushOpen(false)
    setSettingsState({ status: 'idle' })
    setSettingsView(undefined)
    setMessageActions(undefined)
    setCopyImagePreview(undefined)
    setReportOpen(false)
  }, [sessionKey])

  const notice = (text: string): void => setToast(text)
  const openRef = onOpenSessionRef ?? ((): void => undefined)
  const applyPrefill = (text: string): void =>
    setPrefill((previous) => ({
      token: (previous?.token ?? 0) + 1,
      sessionKey,
      text,
    }))

  useEffect(() => {
    const text = takeComposerPrefill(sessionKey)
    if (text !== undefined) {
      setPrefill((previous) => ({
        token: (previous?.token ?? 0) + 1,
        sessionKey,
        text,
      }))
    }
  }, [sessionKey])
  const pendingPermissionId = state.pendingPermission?.requestId
  const pendingElicitationId = state.pendingElicitation?.requestId

  useEffect(() => {
    if (toast === undefined) return
    const timer = setTimeout(() => setToast(undefined), TOAST_MS)
    return () => clearTimeout(timer)
  }, [toast])

  // A snapshot that never arrives (or a frame the gateway failed to shape) used
  // to spin forever; surface it instead of leaving the user waiting.
  const waitingForSnapshot = state.summary === undefined && !state.removed
  useEffect(() => {
    if (!waitingForSnapshot) return
    const timer = setTimeout(() => setLoadTimedOut(true), SESSION_LOAD_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [waitingForSnapshot, sessionKey, retryToken])

  useEffect(() => {
    if (state.removed) setReportOpen(false)
  }, [state.removed])

  // `permission_cleared` lands after the sheet has already unmounted; the
  // source tells us whether the phone acted or the request was handled elsewhere.
  useEffect(() => {
    const cleared = state.permissionCleared
    if (cleared === undefined || handledCleared.current === cleared) return
    handledCleared.current = cleared
    clearPermissionFeedbackDraft(sessionKey, cleared.requestId)
    if (cleared.source !== 'mobile') notice(strings.pendingResolvedElsewhere)
  }, [state.permissionCleared, sessionKey])

  useEffect(() => {
    if (focusPending !== true) return
    if (pendingPermissionId === undefined && pendingElicitationId === undefined) return
    footerRef.current?.scrollIntoView({ block: 'nearest' })
  }, [focusPending, pendingPermissionId, pendingElicitationId])

  const configOption =
    configSheetId === undefined
      ? undefined
      : state.configOptions.find((option) => option.id === configSheetId)

  const toggleBoolean = async (configId: string, next: boolean): Promise<void> => {
    if (busyConfigId !== undefined) return
    setBusyConfigId(configId)
    try {
      await client.setConfigOption(configId, next)
    } catch (error) {
      notice(commandErrorText(errorCode(error)))
    } finally {
      setBusyConfigId(undefined)
    }
  }

  const retrySession = (): void => {
    setLoadTimedOut(false)
    setRetryToken((value) => value + 1)
    client.refreshSession()
  }

  // Lazy on purpose: opening a session must not pay for a settings.json read
  // (possibly on a remote host) and an MCP pool rebuild. The chip triggers it.
  const loadSettings = async (quiet: boolean): Promise<void> => {
    const request = ++settingsRequest.current
    if (!quiet) setSettingsState({ status: 'loading' })
    try {
      const settings = await client.getSessionSettings()
      if (!aliveRef.current || request !== settingsRequest.current) return
      setSettingsState({ status: 'ready', settings })
    } catch (error) {
      if (!aliveRef.current || request !== settingsRequest.current) return
      setSettingsState({ status: 'failed', message: commandErrorText(errorCode(error)) })
    }
  }

  const openSettings = (view: SettingsView): void => {
    setSettingsView(view)
    void loadSettings(settingsState.status === 'ready')
  }

  const forkFrom = async (messageId?: string, afterCompaction?: string): Promise<void> => {
    const result = await client.forkSession(messageId, afterCompaction)
    setMessageActions(undefined)
    openRef(result.ref)
  }

  const createSideTaskFrom = async (text?: string): Promise<void> => {
    const trimmed = text?.trim() ?? ''
    const result = await client.createSideTask(
      trimmed === '' ? undefined : clipSideTaskQuote(trimmed),
    )
    if (trimmed !== '') {
      depositComposerPrefill(sessionRouteKey(result.ref), sideTaskQuoteText(trimmed))
    }
    setMessageActions(undefined)
    openRef(result.ref)
  }

  const copyMessageText = async (target: {
    readonly item: MobileTimelineMessageItem
  }): Promise<void> => {
    if (await writeClipboardText(target.item.text)) {
      setMessageActions(undefined)
      notice(strings.messageCopyTextDone)
    } else {
      notice(strings.messageCopyTextFailed)
    }
  }

  const copyMessageImage = async (target: {
    readonly item: MobileTimelineMessageItem
    readonly element: HTMLDivElement
  }): Promise<void> => {
    const capture = renderMessageImage(target.element)
    // Must stay in the click's synchronous stack: WebKit drops the clipboard
    // grant if `clipboard.write` runs after an await.
    const written = writeClipboardImage(capture)
    let blob: Blob
    try {
      blob = await capture
    } catch (error) {
      notice(messageImageErrorText(error))
      return
    }
    setMessageActions(undefined)
    if (await written) notice(strings.messageCopyImageDone)
    else setCopyImagePreview(blob)
  }

  const reopenAfterRewind = (text: string | undefined): void => {
    setRewindMessageId(undefined)
    if (text !== undefined) {
      applyPrefill(text)
      notice(strings.rewindDone)
    }
  }

  const openSideTaskRef = (ref: MobileSessionRef): void => {
    setSideTasksOpen(false)
    openRef(ref)
  }

  const durableId =
    state.ref?.durableId ??
    (parseSessionRouteKey(sessionKey) === undefined ? sessionKey : undefined)

  // Deep links and closed inbox rows can point at a durable id the PC still
  // knows; resume it without activating the PC window, then re-subscribe.
  const reopenSession = async (): Promise<void> => {
    if (durableId === undefined || reopening || !online) return
    setReopening(true)
    try {
      const result = await client.resumeSession(
        durableId,
        state.ref?.windowId,
        workspaceFolder,
        workspaceAuthority,
      )
      if (!aliveRef.current) return
      if (onOpenSessionRef !== undefined && sessionRouteKey(result.ref) !== sessionKey) {
        onOpenSessionRef(result.ref)
      } else {
        client.openSessionRef(result.ref)
      }
    } catch (err) {
      if (!aliveRef.current) return
      const code = errorCode(err)
      notice(code === undefined ? strings.sessionReopenFailed : commandErrorText(code))
    } finally {
      if (aliveRef.current) setReopening(false)
    }
  }

  const style = viewportHeight === undefined ? undefined : { height: `${viewportHeight}px` }

  if (state.removed) {
    return (
      <div className="session-page" style={style}>
        <SessionHeader
          summary={state.summary}
          socketState={socketState}
          online={online}
          onBack={onBack}
          onOpenConfig={() => undefined}
          onToggleBoolean={() => undefined}
          onOpenMenu={() => undefined}
        />
        <main className="session-removed">
          <h2 className="session-removed__title">{strings.sessionRemovedTitle}</h2>
          <p className="muted">{strings.sessionRemovedBody}</p>
          <div className="session-removed__actions">
            {durableId !== undefined && (
              <button
                type="button"
                className="button button--primary"
                data-testid="session-reopen"
                disabled={reopening || !online}
                onClick={() => void reopenSession()}
              >
                {reopening ? strings.sessionReopening : strings.sessionReopen}
              </button>
            )}
          </div>
        </main>
      </div>
    )
  }

  const permission = state.pendingPermission
  const elicitation = state.pendingElicitation
  const readOnly = state.summary?.readOnly ?? false
  const running = state.summary?.bucket === 'in_progress'
  const sessionWorking = state.summary !== undefined && isSessionWorking(state.summary)
  const sessionConnecting = state.summary !== undefined && isSessionConnecting(state.summary)
  // The activity row mirrors the desktop: only a raw `running` turn counts (not
  // connecting / background), and a pending card already tells the user why.
  const sessionRunning = state.summary?.status === 'running'
  const activityActive = sessionRunning && permission === undefined && elicitation === undefined
  const rewindAvailable = state.summary?.rewindSupported === true && !readOnly
  const sideTaskAvailable = state.summary?.forkSupported === true && !readOnly
  const sideTaskOf = state.summary?.sideTaskOf
  const parentSummary =
    sideTaskOf === undefined
      ? undefined
      : inbox.sessions.find((session) => session.ref.durableId === sideTaskOf)
  const loadFailed = waitingForSnapshot && (loadTimedOut || invalidFrame !== undefined)

  const settings = settingsState.status === 'ready' ? settingsState.settings : undefined
  const canEditSettings = !readOnly && settings?.canEdit !== false
  const showSubagent = canEditSettings && state.summary?.agentId === 'claude-code'
  // Until the lazy query returns we cannot know whether the pool is empty, so
  // the entry stays visible; once it lands, an empty pool hides it like desktop.
  const showMcp =
    canEditSettings && (settingsState.status !== 'ready' || (settings?.mcp.pool.length ?? 0) > 0)
  const subagentValue =
    settings === undefined ? undefined : (settings.subagentModel.current ?? strings.subagentInherit)
  const mcpValue =
    settings === undefined
      ? undefined
      : `${settings.mcp.enabled.length}/${settings.mcp.pool.length}`

  const applyMcp = async (servers: readonly string[] | null): Promise<void> => {
    if (settingsBusy || settings === undefined) return
    const previous = settingsState
    const enabled =
      servers === null
        ? resolveEnabledMcpNames(settings.mcp.pool, null)
        : settings.mcp.pool
            .filter((server) => servers.includes(server.name))
            .map((server) => server.name)
    setSettingsState({
      status: 'ready',
      settings: { ...settings, mcp: { ...settings.mcp, selection: servers, enabled } },
    })
    setSettingsBusy(true)
    try {
      await client.setSessionMcpServers(servers)
    } catch (error) {
      if (!aliveRef.current) return
      setSettingsState(previous)
      notice(commandErrorText(errorCode(error)))
    } finally {
      if (aliveRef.current) setSettingsBusy(false)
    }
  }

  return (
    <div className="session-page" style={style}>
      <SessionHeader
        summary={state.summary}
        configOptions={state.configOptions}
        usage={state.usage}
        accountUsage={
          accountKey === undefined
            ? undefined
            : {
                now: accountUsage.now,
                entry: accountUsage.entry,
                online,
                onOpen: () => setAccountUsageOpenFor(accountKey),
                ...(accountUsageOpen
                  ? {
                      details: {
                        loading: accountUsage.loading,
                        failed: accountUsage.failed,
                        onRefresh: () => void client.refreshAccountUsage(),
                        onClose: () => setAccountUsageOpenFor(undefined),
                      },
                    }
                  : {}),
              }
        }
        socketState={socketState}
        online={online}
        busyConfigId={busyConfigId}
        subagentValue={subagentValue}
        onOpenSubagent={showSubagent ? () => openSettings('subagent') : undefined}
        mcpValue={mcpValue}
        onOpenMcp={showMcp ? () => openSettings('mcp') : undefined}
        parentTitle={parentSummary?.title}
        onOpenParent={parentSummary === undefined ? undefined : () => openRef(parentSummary.ref)}
        onOpenReport={
          state.summary?.automation === undefined ? undefined : () => setReportOpen(true)
        }
        onBack={onBack}
        onOpenConfig={(id) => setConfigSheetId(id)}
        onToggleBoolean={(option) => void toggleBoolean(option.id, option.currentValue !== 'On')}
        onOpenMenu={() => setMenuOpen(true)}
      />
      {state.summary === undefined ? (
        loadFailed ? (
          <main className="session-loading" data-testid="session-load-failed">
            <h2 className="session-removed__title">{strings.sessionLoadFailedTitle}</h2>
            <p className="muted">{strings.sessionLoadFailedBody}</p>
            <button type="button" className="button button--primary" onClick={retrySession}>
              {strings.sessionRetry}
            </button>
          </main>
        ) : (
          <main className="session-loading">
            <Spinner />
            <p className="muted">{strings.sessionLoading}</p>
          </main>
        )
      ) : (
        <>
          <PlanPanel plan={state.plan} />
          <Timeline
            sessionKey={activeSessionKey}
            timeline={state.timeline}
            displayMode={displayMode}
            truncated={state.truncated}
            active={activityActive}
            awaitingDecision={permission !== undefined || elicitation !== undefined}
            running={sessionRunning}
            client={client}
            rewindAvailable={rewindAvailable}
            sideTaskAvailable={sideTaskAvailable}
            onOpenMessageActions={(item, element) => setMessageActions({ item, element })}
          />
          <div className="session-footer" ref={footerRef} data-testid="session-footer">
            {permission !== undefined && (
              <PermissionSheet
                client={client}
                sessionKey={sessionKey}
                permission={permission}
                online={online}
                onNotice={notice}
              />
            )}
            {elicitation !== undefined && (
              <ElicitationSheet
                client={client}
                elicitation={elicitation}
                online={online}
                onNotice={notice}
              />
            )}
            <Composer
              key={sessionKey}
              sessionKey={sessionKey}
              readOnly={readOnly}
              restarting={state.restarting}
              running={running}
              online={online}
              imageSupported={state.summary?.imageSupported === true}
              fileSupported={state.summary?.authority === undefined}
              commands={state.availableCommands}
              onUploadAttachment={(file, kind) => client.uploadAttachment(file, kind)}
              fetchDraftImage={(imageId) => client.fetchDraftImageBlob(imageId)}
              prefill={prefill}
              searchPromptRefs={(trigger, query) => client.searchPromptRefs(trigger, query)}
              resolvePromptRef={(kind, query, options) =>
                client.resolvePromptRef(kind, query, options)
              }
              draft={state.draft}
              draftAck={state.lastDraftAck}
              onDraftChange={(text, images, files) => client.sendDraft(text, images, files)}
              onSend={(text, attachmentIds, draftImageIds, draftFileIds, refs) =>
                client.sendPrompt(text, attachmentIds, draftImageIds, draftFileIds, refs)
              }
              onStop={() => client.cancelTurn()}
              onNotice={notice}
            />
          </div>
        </>
      )}
      {messageActions !== undefined && (
        <MessageActionsSheet
          {...(messageActions.item.kind === 'notice'
            ? {
                title: strings.compactionActionsTitle,
                testId: 'compaction-actions-sheet',
                forkLabel: strings.messageActionForkAfterCompaction,
              }
            : {})}
          canCopyText={
            messageActions.item.kind === 'message' && messageActions.item.text.trim() !== ''
          }
          canCopyImage={
            messageActions.item.kind === 'message' && hasCopyableContent(messageActions.item)
          }
          canRewind={
            messageActions.item.kind === 'message' &&
            rewindAvailable &&
            messageActions.item.messageId !== undefined
          }
          canFork={
            messageActions.item.canFork === true &&
            (messageActions.item.kind === 'message' || messageActions.item.forkAnchor !== undefined)
          }
          canCreateSideTask={
            messageActions.item.kind === 'message' &&
            sideTaskAvailable &&
            messageActions.item.text.trim() !== ''
          }
          online={online}
          forkBlocked={sessionConnecting}
          sideTaskBlocked={sessionConnecting}
          onCopyText={() => {
            if (messageActions.item.kind === 'message') {
              return copyMessageText({ item: messageActions.item })
            }
          }}
          onCopyImage={() => {
            if (messageActions.item.kind === 'message') {
              return copyMessageImage({
                item: messageActions.item,
                element: messageActions.element,
              })
            }
          }}
          onRewind={() => {
            if (messageActions.item.kind !== 'message') return
            const messageId = messageActions.item.messageId
            setMessageActions(undefined)
            if (messageId !== undefined) setRewindMessageId(messageId)
          }}
          onFork={() => {
            if (messageActions.item.kind === 'notice') {
              return forkFrom(undefined, messageActions.item.forkAnchor)
            }
            return forkFrom(messageActions.item.messageId)
          }}
          onSideTask={() => {
            if (messageActions.item.kind === 'message') {
              return createSideTaskFrom(messageActions.item.text)
            }
          }}
          onClose={() => setMessageActions(undefined)}
          onNotice={notice}
        />
      )}
      {copyImagePreview !== undefined && (
        <CopyImageOverlay
          blob={copyImagePreview}
          onClose={() => setCopyImagePreview(undefined)}
          onCopied={() => {
            setCopyImagePreview(undefined)
            notice(strings.messageCopyImageDone)
          }}
        />
      )}
      {rewindMessageId !== undefined && (
        <RewindPreviewSheet
          client={client}
          messageId={rewindMessageId}
          online={online}
          onClose={() => setRewindMessageId(undefined)}
          onApplied={reopenAfterRewind}
          onNotice={notice}
        />
      )}
      {sideTasksOpen && (
        <SideTasksSheet
          client={client}
          online={online}
          onClose={() => setSideTasksOpen(false)}
          onOpen={openSideTaskRef}
          onNotice={notice}
        />
      )}
      {reportOpen && state.summary?.automation !== undefined && (
        <SessionReportOverlay
          client={client}
          sessionRef={state.summary.ref}
          automation={state.summary.automation}
          onClose={() => setReportOpen(false)}
        />
      )}
      {configOption !== undefined && (
        <ConfigSheet
          client={client}
          option={configOption}
          online={online}
          onClose={() => setConfigSheetId(undefined)}
          onNotice={notice}
        />
      )}
      {settingsView !== undefined && settingsState.status === 'loading' && (
        <BottomSheet
          title={strings.configTitle}
          testId="session-settings-loading"
          tone="neutral"
          overlay
          onDismiss={() => setSettingsView(undefined)}
        >
          <Spinner label={strings.sessionSettingsLoading} />
        </BottomSheet>
      )}
      {settingsView !== undefined && settingsState.status === 'failed' && (
        <BottomSheet
          title={strings.configTitle}
          testId="session-settings-error"
          tone="neutral"
          overlay
          onDismiss={() => setSettingsView(undefined)}
        >
          <p className="sheet__hint sheet__hint--danger">{settingsState.message}</p>
          <button
            type="button"
            className="button"
            data-testid="session-settings-retry"
            onClick={() => void loadSettings(false)}
          >
            {strings.sessionSettingsRetry}
          </button>
        </BottomSheet>
      )}
      {settingsView === 'subagent' &&
        settings !== undefined &&
        settings.subagentModel.supported && (
          <SubagentModelSheet
            client={client}
            settings={settings.subagentModel}
            running={running}
            online={online}
            onChanged={(current) =>
              setSettingsState((previous) =>
                previous.status === 'ready'
                  ? {
                      status: 'ready',
                      settings: {
                        ...previous.settings,
                        subagentModel: { ...previous.settings.subagentModel, current },
                      },
                    }
                  : previous,
              )
            }
            onClose={() => setSettingsView(undefined)}
            onNotice={notice}
          />
        )}
      {settingsView === 'mcp' && settings !== undefined && (
        <McpServersSheet
          settings={settings.mcp}
          online={online}
          busy={settingsBusy}
          onToggle={(name) => void applyMcp(toggleMcpSelection(settings.mcp, name))}
          onReset={() => void applyMcp(null)}
          onClose={() => setSettingsView(undefined)}
        />
      )}
      {menuOpen && (
        <SessionMenuSheet
          client={client}
          title={state.summary?.title ?? strings.sessionMore}
          online={online}
          forkSupported={state.summary?.forkSupported === true}
          // Unknown summary (still loading or just switched): treat as read-only
          // and confirm before closing so a stale menu cannot end a live task.
          readOnly={state.summary === undefined || readOnly}
          forkTipBlocked={sessionWorking}
          sideTaskBlocked={sessionConnecting}
          closeNeedsConfirm={state.summary === undefined || sessionWorking}
          sideTaskChildCount={state.summary?.sideTaskChildCount}
          onForkTip={() => forkFrom()}
          onNewSideTask={() => createSideTaskFrom()}
          onOpenSideTasks={() => {
            setMenuOpen(false)
            setSideTasksOpen(true)
          }}
          onPushBranch={() => {
            setMenuOpen(false)
            setPushOpen(true)
          }}
          onClose={() => setMenuOpen(false)}
          onNotice={notice}
          onFinished={onFinished}
        />
      )}
      {pushOpen && state.summary !== undefined && (
        <PushBranchSheet
          client={client}
          session={state.summary}
          online={online}
          onDismiss={() => setPushOpen(false)}
          onNotice={notice}
        />
      )}
      {toast !== undefined && (
        <div className="session-toast" role="status" data-testid="session-toast">
          {toast}
        </div>
      )}
    </div>
  )
}

function messageImageErrorText(error: unknown): string {
  if (error instanceof MessageImageTooLargeError) return strings.messageCopyImageTooLarge
  if (error instanceof MessageImageUnavailableError) return strings.messageCopyImageUnavailable
  return strings.messageCopyImageFailed
}
