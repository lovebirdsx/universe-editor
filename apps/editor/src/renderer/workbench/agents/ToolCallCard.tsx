/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ToolCallCard / ToolCallList — renders the tool-call lane below the chat log.
 *
 *  Body rendering branches on `call.kind`:
 *   - `read` / `search` → whole body collapsed by default; click header to expand.
 *   - `execute` → command output rendered as an ANSI-coloured terminal with a
 *                 height cap + expand toggle.
 *   - other     → inline diff previews + markdown blocks (default behaviour).
 *--------------------------------------------------------------------------------------------*/

import { memo, useMemo, useState, type ReactNode } from 'react'
import { Eye, FileSymlink, LocateFixed } from 'lucide-react'
import {
  IConfigurationService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  IInstantiationService,
  URI,
  IUriIdentityService,
  IWorkspaceService,
  REMOTE_SCHEME,
  localize,
} from '@universe-editor/platform'
import { useObservable, useOptionalService, useService } from '../useService.js'
import type {
  AcpMessage,
  AcpToolCall,
  AcpToolCallDiff,
  AcpToolCallLocation,
  IAcpSession,
} from '../../services/acp/session/acpSessionService.js'
import { firstLineSummary, memoryTrimmedNotice } from '../../services/acp/session/acpSession.js'
import { AcpSessionOutlineRegistry } from '../../services/acp/session/acpSessionOutlineRegistry.js'
import { stripCodeFence } from '../../services/acp/session/acpSessionContent.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { useMarkdownFileLink } from '../markdown/useMarkdownFileLink.js'
import { MermaidViewStateScope } from '../markdown/mermaidViewStateContext.js'
import { previewLanguageForResource } from '../../services/resourcePreview/resourcePreviewSupport.js'
import {
  openResourceForRead,
  resourcePreviewDescriptor,
} from '../../services/resourcePreview/openResourcePreview.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { ensureSideGroup } from '../../services/editor/openToSide.js'
import { resolveOpenTarget, type OpenTarget } from '../../services/editor/openTarget.js'
import { openSingletonWithTarget, openUriWithTarget } from '../../services/editor/openWithTarget.js'
import { CollapsibleSlot } from '@universe-editor/workbench-ui'
import { InlineDiffPreview } from './InlineDiffPreview.js'
import { ToolCallLocations } from './ToolCallLocations.js'
import { CodeBlock } from './CodeBlock.js'
import { MessageContent } from './MessageContent.js'
import { TerminalOutput, ToolCallSection, ToolCallStatusIcon } from './ToolCallOutput.js'
import { SubagentStatsBadge } from './SubagentStatsBadge.js'
import { SubagentThroughputBadge } from './SubagentThroughputBadge.js'
import { MessageThroughputBadge } from './MessageThroughputBadge.js'
import { McpReplayAction } from './McpReplayAction.js'
import {
  deriveToolCallDisplay,
  createdFilePath,
  isKeepPlanning,
  isSyntheticDenial,
  keepPlanningFeedback,
  subagentRequest,
  toolCallKindLabel,
  tryPrettyJson,
} from './toolCallDisplay.js'
import { roleIcon, toolCallIcon } from './timelineIcons.js'
import { buildStickyKey } from './stickyScroll.js'
import { toolCallPathUri, toolCallPathUriString } from './toolCallPaths.js'
import { isMessageRendered, resolveCollapsed, type CollapseState } from './timelineCollapse.js'
import { filterChildItemsForDisplay, getSubagentHiddenActivity } from './timelineDisplay.js'
import { TimelineHiddenActivity } from './TimelineHiddenActivity.js'
import styles from './agents.module.css'

/** Config key controlling which MCP-card sections start expanded. */
const MCP_CARD_DEFAULT_EXPANDED = 'acp.mcpCard.defaultExpanded'
type McpExpandMode = 'both' | 'output' | 'none'

function readMcpExpand(mode: string | undefined): { input: boolean; output: boolean } {
  const m: McpExpandMode = mode === 'output' || mode === 'none' ? mode : 'both'
  return { input: m === 'both', output: m === 'both' || m === 'output' }
}

/** Non-empty object → pretty-printed JSON string for the MCP input panel. */
function formatMcpInput(rawInput: unknown): string | undefined {
  if (typeof rawInput !== 'object' || rawInput === null) return undefined
  if (Object.keys(rawInput as Record<string, unknown>).length === 0) return undefined
  try {
    return JSON.stringify(rawInput, null, 2)
  } catch {
    return undefined
  }
}

/**
 * Threads the unified collapse store into a controlled tool-call subtree so the
 * sticky overlay (and Alt+F) can fold nested sub-agent cards via composite keys.
 * Absent for the standalone {@link ToolCallList}, which keeps self-managed state.
 */
export interface SubtreeCollapse {
  /** This card's own (composite) sticky key. */
  readonly stickyKey: string
  /** This card's own nesting depth. */
  readonly depth: number
  readonly collapse: CollapseState
  readonly toggle: (key: string) => void
  /** Live keyboard-focused slot key — matched against each child's composite key
   *  to render the focus ring on the focused sub-agent item. */
  readonly focusedKey?: string | null
  /** A pending permission / elicitation hides the sub-agent activity line. */
  readonly activitySuppressed?: boolean
}

export function ToolCallList({ session }: { session: IAcpSession }) {
  const calls = useObservable(session.toolCalls)
  if (calls.length === 0) return null
  return (
    <ul className={styles['toolCallList']} data-testid="acp-toolcall-list">
      {calls.map((c) => (
        <ToolCallCard key={c.id} call={c} session={session} />
      ))}
    </ul>
  )
}

export const ToolCallCard = memo(function ToolCallCard({
  call,
  session,
  extraClassName,
  dataTimelineKey,
  dataStickyKey,
  dataStickyDepth,
  collapsed: collapsedProp,
  onToggleCollapse,
  subtreeCollapse,
  badge,
  exploreResultKey,
  exploreResultPath,
}: {
  call: AcpToolCall
  /** Owning session — needed by the MCP replay action; absent in detached previews. */
  session?: IAcpSession | undefined
  extraClassName?: string
  dataTimelineKey?: string
  dataStickyKey?: string
  dataStickyDepth?: number
  collapsed?: boolean
  onToggleCollapse?: () => void
  subtreeCollapse?: SubtreeCollapse
  badge?: ReactNode
  /** Slot key of the synthetic Explore result card linked to this spawn card.
   *  ChatBody derives it from the timeline; absent when there is no report or
   *  the card is rendered outside the chat (ToolCallList). */
  exploreResultKey?: string
  /** Saved report path from that result card's diff — kept even after the
   *  result card is memory-trimmed. */
  exploreResultPath?: string
}) {
  const editorService = useService(IEditorService)
  const editorResolver = useService(IEditorResolverService)
  const editorGroups = useService(IEditorGroupsService)
  const windowFocus = useService(IWindowFocusService)
  const configService = useService(IConfigurationService)
  const workspaceService = useOptionalService(IWorkspaceService)
  const inst = useService(IInstantiationService)
  const uriIdentity = useService(IUriIdentityService)
  const aux = useService(IAuxiliaryEditorWindowService)
  // Reuse the same file opener the markdown renderer / code blocks use, so a path
  // on a tool-call card resolves (absolute / relative to workspace) and reveals
  // its line exactly like a path clicked anywhere else in the chat.
  const workspaceFolder = workspaceService?.current?.folder
  const openFilePath = useMarkdownFileLink(workspaceFolder)
  const isMcp = call.mcpServer !== undefined
  // A whole-file write (Write / add file): folded by default (it is a new
  // document, not an edit to review) and given a read affordance in its header.
  const createdPath = createdFilePath(call)
  // Controlled by the timeline (Alt+F / Ctrl+Alt+F); falls back to self-managed
  // state when used standalone (ToolCallList). read/search start collapsed, but
  // MCP cards start expanded so their input/output panels are visible.
  // Keep the created-file clause in step with `defaultCollapsed` in
  // timelineCollapse.ts — the same card must fold the same way on both paths.
  const controlled = collapsedProp !== undefined
  const [internalCollapsed, setInternalCollapsed] = useState(
    () => !isMcp && (call.kind === 'read' || call.kind === 'search' || createdPath !== undefined),
  )
  const collapsed = controlled ? collapsedProp : internalCollapsed
  const onToggle = controlled
    ? (onToggleCollapse ?? (() => {}))
    : () => setInternalCollapsed((v) => !v)

  const openDiff = (diff: AcpToolCallDiff): void => {
    const uri = toolCallPathUri(diff.path, workspaceFolder)
    // Local and remote workspace files can both be reopened as a source file
    // from the diff title bar; only non-file schemes are left closed.
    const openable = uri.scheme === 'file' || uri.scheme === REMOTE_SCHEME ? uri : undefined
    void editorService.openEditor(
      inst.createInstance(
        DiffEditorInput,
        uri,
        diff.oldText,
        diff.newText,
        undefined,
        openable,
        false,
      ),
    )
  }

  const className = extraClassName
    ? `${styles['toolCallCard']} ${extraClassName}`
    : styles['toolCallCard']

  const hasDiffs = call.diffs.length > 0
  const isExecute = call.kind === 'execute'
  const display = deriveToolCallDisplay(call)
  // "继续规划"是正常流程而非错误：把红色失败态降级为中性完成态，并抑制那句给模型看的
  // 内部拒绝文案（body）。若用户在 steering 输入框写下了意见，则改为把该意见作为「你的
  // 反馈」展示出来——这也是回放时该意见的唯一可见来源。
  const keepPlanning = isKeepPlanning(call)
  const effectiveStatus = keepPlanning ? 'completed' : call.status
  const steerFeedback = keepPlanningFeedback(call)
  // CLI 合成的假「用户拒绝」（上游中断）：保留红色失败态，但替换那段误导性的 harness
  // 拒绝文案为「上游中断、需要重发」说明——它不是用户拒绝的。
  const syntheticDenial = isSyntheticDenial(call)

  // The request the parent agent sent this sub-agent. claude already renders the prompt as the
  // body while the Task runs, then the result replaces those blocks — so the request is shown
  // again above the report, but never twice.
  const request = subagentRequest(call)
  const showRequest = request !== undefined && call.text.trim() !== request.trim()
  const requestBlocks = useMemo(
    () => (request !== undefined ? [{ type: 'text' as const, text: request }] : []),
    [request],
  )

  const diffs = hasDiffs && (
    <div className={styles['toolCallDiffs']}>
      {call.diffs.map((d, i) => {
        // Stamped onto the path button as `data-uri` so the chat context menu's
        // Copy Path works on a diff without this component knowing about menus.
        const uri = toolCallPathUriString(d.path, workspaceFolder)
        return (
          <InlineDiffPreview
            key={`${d.path}-${i}`}
            path={d.path}
            oldText={d.oldText}
            newText={d.newText}
            {...(uri !== undefined ? { uri } : {})}
            onOpen={() => openDiff(d)}
            onOpenPath={(opts) => openFilePath(d.path, undefined, undefined, undefined, opts)}
          />
        )
      })}
    </div>
  )

  // Cards that touched files but carry no diff (read / search / memory) surface
  // their affected paths as clickable links so the file opens just like a path
  // clicked in prose. Diff cards already show the path in the diff header, so
  // skip the row there to avoid duplicating it.
  const locations = !hasDiffs && !isMcp && call.locations !== undefined && (
    <ToolCallLocations
      locations={call.locations}
      onOpen={(loc: AcpToolCallLocation, opts) =>
        openFilePath(loc.path, loc.line, undefined, undefined, opts)
      }
      // Stamped as `data-uri` on each row (Copy Path from the chat context menu).
      resolveUri={(path) => toolCallPathUriString(path, workspaceFolder)}
    />
  )

  const commandDetail = display.subtitle !== undefined && (
    <div className={styles['toolCallCommand']}>
      <code>{display.subtitle}</code>
    </div>
  )

  const mcpBody =
    isMcp &&
    (() => {
      const expand = readMcpExpand(configService.get<string>(MCP_CARD_DEFAULT_EXPANDED))
      const inputJson = formatMcpInput(call.rawInput)
      // Output is plain text unless the agent embedded images/resources; in the
      // text case try to pretty-print JSON for a highlighted, readable panel.
      const textOnlyOutput = call.blocks.every((b) => b.type === 'text')
      const outputJson = textOnlyOutput ? tryPrettyJson(call.text) : undefined
      const hasOutput = outputJson !== undefined || call.blocks.length > 0
      return (
        <>
          {diffs}
          {inputJson !== undefined && (
            <ToolCallSection
              label={localize('acp.mcp.input', 'Input')}
              defaultExpanded={expand.input}
              testId="acp-mcp-input"
            >
              <CodeBlock code={inputJson} lang="json" onOpenFilePath={openFilePath} />
            </ToolCallSection>
          )}
          {hasOutput && (
            <ToolCallSection
              label={localize('acp.mcp.output', 'Output')}
              defaultExpanded={expand.output}
              testId="acp-mcp-output"
            >
              {outputJson !== undefined ? (
                <CodeBlock code={outputJson} lang="json" onOpenFilePath={openFilePath} />
              ) : (
                <MermaidViewStateScope segment="mcp-output">
                  <MessageContent blocks={call.blocks} />
                </MermaidViewStateScope>
              )}
            </ToolCallSection>
          )}
        </>
      )
    })()

  const body = syntheticDenial ? null : isMcp ? (
    mcpBody
  ) : isExecute ? (
    <>
      {diffs}
      {commandDetail}
      {call.text.length > 0 && (
        <div className={styles['toolCallBody']}>
          <TerminalOutput
            text={stripCodeFence(call.text)}
            {...(dataStickyKey !== undefined ? { contentKey: `term:${dataStickyKey}` } : {})}
          />
        </div>
      )}
    </>
  ) : (
    <>
      {diffs}
      {locations}
      {commandDetail}
      {showRequest && (
        <div className={styles['toolCallBody']} data-testid="acp-subagent-request">
          <MermaidViewStateScope segment="request">
            <MessageContent blocks={requestBlocks} />
          </MermaidViewStateScope>
        </div>
      )}
      {keepPlanning
        ? steerFeedback !== undefined && (
            <div className={styles['toolCallFeedback']} data-testid="acp-keep-planning-feedback">
              <span className={styles['toolCallFeedbackLabel']}>
                {localize('acp.switchMode.feedbackLabel', 'Your feedback')}
              </span>
              <span>{steerFeedback}</span>
            </div>
          )
        : call.blocks.length > 0 && (
            <div className={styles['toolCallBody']}>
              <MermaidViewStateScope segment="output">
                <MessageContent blocks={call.blocks} />
              </MermaidViewStateScope>
            </div>
          )}
    </>
  )

  // Sub-agent timeline (Task tool): the spawned agent's messages / tool calls,
  // folded inside this card. CollapsibleSlot only mounts the body when expanded,
  // so this stays hidden until the user opens the card.
  // Standalone ToolCallList has no display mode, so its children stay unfiltered.
  const children = subtreeCollapse
    ? filterChildItemsForDisplay(call.children ?? [], subtreeCollapse.collapse.mode)
    : (call.children ?? [])
  const childTimeline = children.length > 0 && (
    <ul className={styles['toolCallChildren']} data-testid="acp-subagent-timeline">
      {children.map((c) => {
        // Standalone (ToolCallList) usage has no shared collapse/focus store —
        // children render bare, without sticky keys or focus rings.
        if (!subtreeCollapse) {
          return (
            <MermaidViewStateScope key={c.id} segment={`child:${c.id}`}>
              {c.kind === 'message' ? (
                <SubMessage message={c.message} session={session} />
              ) : (
                <ToolCallCard call={c.call} session={session} />
              )}
            </MermaidViewStateScope>
          )
        }
        const childKey = buildStickyKey(subtreeCollapse.stickyKey, c)
        const childFocused = subtreeCollapse.focusedKey === childKey
        const childDepth = subtreeCollapse.depth + 1
        return (
          <MermaidViewStateScope key={c.id} segment={`child:${c.id}`}>
            {c.kind === 'message' ? (
              <SubMessage
                message={c.message}
                session={session}
                stickyKey={childKey}
                focused={childFocused}
                collapsed={resolveCollapsed(childKey, c, subtreeCollapse.collapse)}
                onToggleCollapse={() => subtreeCollapse.toggle(childKey)}
                depth={childDepth}
              />
            ) : (
              <ToolCallCard
                call={c.call}
                session={session}
                collapsed={resolveCollapsed(childKey, c, subtreeCollapse.collapse)}
                onToggleCollapse={() => subtreeCollapse.toggle(childKey)}
                subtreeCollapse={{
                  stickyKey: childKey,
                  depth: childDepth,
                  collapse: subtreeCollapse.collapse,
                  toggle: subtreeCollapse.toggle,
                  ...(subtreeCollapse.focusedKey !== undefined
                    ? { focusedKey: subtreeCollapse.focusedKey }
                    : {}),
                  ...(subtreeCollapse.activitySuppressed !== undefined
                    ? { activitySuppressed: subtreeCollapse.activitySuppressed }
                    : {}),
                }}
                dataStickyKey={childKey}
                dataStickyDepth={childDepth}
                {...(childFocused ? { extraClassName: styles['timelineSlotFocused'] ?? '' } : {})}
              />
            )}
          </MermaidViewStateScope>
        )
      })}
    </ul>
  )

  // onlyMessage hides a running sub-agent's tools; surface its current step on
  // the card itself — under the header when folded, below the children when open.
  // Under onlyMessage the row stays mounted for the whole run (placeholder while
  // no step is known yet) so tail churn never changes the card height.
  const mode = subtreeCollapse?.collapse.mode
  const activitySuppressed = subtreeCollapse?.activitySuppressed === true
  const hiddenActivity = useMemo(
    () => (mode !== undefined ? getSubagentHiddenActivity(call, mode, activitySuppressed) : null),
    [call, mode, activitySuppressed],
  )

  // A whole-file write is meant to be *read*, so offer that straight from the
  // folded header: a rendered preview when the document has one (md / html),
  // otherwise the file itself — never the diff, which is all `+` lines anyway.
  //
  // Rendered inline, immediately left of the stats badge, rather than through
  // `CollapsibleSlot.actions`: that overlay reserves a fixed-width spacer in
  // every header it touches, which shifted this card's elapsed-time and status
  // columns out of line with every neighbouring card. Inline costs nothing when
  // absent and keeps the trailing columns where the other cards put them.
  const createdUri =
    createdPath !== undefined ? toolCallPathUri(createdPath, workspaceFolder) : undefined
  const previewable =
    createdUri !== undefined && previewLanguageForResource(createdUri) !== undefined
  const readLabel = previewable
    ? localize('resourcePreview.openPreview', 'Open Preview')
    : localize('acp.toolCall.openFile', 'Open File')
  // Ctrl/Cmd+click (or Ctrl+Enter) reads it beside the chat instead of over it:
  // the document lands in the group to the right, matching the "open to the
  // side" every other file link in the workbench offers. Alt+click (Alt+Enter)
  // sends it to an auxiliary window instead.
  const openUriForRead = (uri: URI, target: OpenTarget): void => {
    if (target === 'newWindow') {
      const preview = resourcePreviewDescriptor(uri)
      void (async () => {
        const result = preview
          ? await openSingletonWithTarget(
              { groups: editorGroups, aux, inst, uriIdentity, resolver: editorResolver },
              target,
              preview.id,
              preview.create,
              { pinned: true },
            )
          : await openUriWithTarget(
              { groups: editorGroups, aux, inst, uriIdentity, resolver: editorResolver },
              uri,
              target,
              { pinned: true },
            )
        if (result.handled) return
        openResourceForRead(
          editorGroups,
          editorGroups.openTargetGroup,
          uri,
          editorResolver,
          windowFocus,
        )
      })()
      return
    }
    if (target === 'side') {
      const preview = resourcePreviewDescriptor(uri)
      if (preview) {
        void (async () => {
          const result = await openSingletonWithTarget(
            { groups: editorGroups, aux, inst, uriIdentity, resolver: editorResolver },
            target,
            preview.id,
            preview.create,
            { pinned: true },
          )
          if (result.handled) return
          const group = ensureSideGroup(editorGroups)
          openResourceForRead(editorGroups, group, uri, editorResolver, windowFocus, {
            revealIfOpened: false,
          })
        })()
        return
      }
      const group = ensureSideGroup(editorGroups)
      openResourceForRead(editorGroups, group, uri, editorResolver, windowFocus, {
        revealIfOpened: false,
      })
      return
    }
    openResourceForRead(
      editorGroups,
      editorGroups.openTargetGroup,
      uri,
      editorResolver,
      windowFocus,
    )
  }
  const openCreated = (target: OpenTarget): void => {
    if (createdUri !== undefined) openUriForRead(createdUri, target)
  }
  // The header is itself a <button>; nesting one inside it is invalid HTML that
  // the browser silently re-parents, so this affordance is a span acting as one.
  const readAction = createdUri !== undefined && (
    <span
      className={styles['toolCallReadAction']}
      role="button"
      tabIndex={0}
      aria-label={readLabel}
      data-tooltip={readLabel}
      data-testid={previewable ? 'acp-toolcall-open-preview' : 'acp-toolcall-open-file'}
      onClick={(e) => {
        e.stopPropagation()
        openCreated(resolveOpenTarget(e))
      }}
      onKeyDown={(e) => {
        if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return
        e.preventDefault()
        e.stopPropagation()
        openCreated(resolveOpenTarget(e))
      }}
    >
      {previewable ? (
        <Eye size={14} strokeWidth={1.6} />
      ) : (
        <FileSymlink size={14} strokeWidth={1.6} />
      )}
    </span>
  )

  // A sub-agent card whose Explore run produced a saved report gets two header
  // actions: locate the synthetic result card, and open the report itself. The
  // link comes from ChatBody (derived from the timeline), so both disappear
  // together with the result card.
  const exploreResultUri =
    exploreResultPath !== undefined
      ? toolCallPathUri(exploreResultPath, workspaceFolder)
      : undefined
  const exploreResultPreviewable =
    exploreResultUri !== undefined && previewLanguageForResource(exploreResultUri) !== undefined
  const jumpToResultLabel = localize('acp.subagent.jumpToResult', 'Jump to Explore result')
  const openResultLabel = localize('acp.subagent.openResult', 'Open Explore result')
  const jumpToResult = (): void => {
    if (session === undefined || exploreResultKey === undefined) return
    const controller = AcpSessionOutlineRegistry.get(session.id)
    controller?.scrollToKey(exploreResultKey)
    controller?.focus()
  }
  // The header is itself a <button>; nesting a real button is invalid HTML that
  // the browser silently re-parents, so these are spans acting as buttons —
  // the same contract as readAction above.
  const resultActions =
    session !== undefined && call.subagent === true && exploreResultKey !== undefined ? (
      <span className={styles['toolCallResultActions']}>
        <span
          className={styles['toolCallResultAction']}
          role="button"
          tabIndex={0}
          aria-label={jumpToResultLabel}
          data-tooltip={jumpToResultLabel}
          data-testid="acp-toolcall-explore-result-jump"
          onClick={(e) => {
            e.stopPropagation()
            jumpToResult()
          }}
          onKeyDown={(e) => {
            if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return
            e.preventDefault()
            e.stopPropagation()
            jumpToResult()
          }}
        >
          <LocateFixed size={14} strokeWidth={1.6} />
        </span>
        {exploreResultUri !== undefined && (
          <span
            className={styles['toolCallResultAction']}
            role="button"
            tabIndex={0}
            aria-label={openResultLabel}
            data-tooltip={openResultLabel}
            data-testid="acp-toolcall-explore-result-open"
            onClick={(e) => {
              e.stopPropagation()
              openUriForRead(exploreResultUri, resolveOpenTarget(e))
            }}
            onKeyDown={(e) => {
              if (e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return
              e.preventDefault()
              e.stopPropagation()
              openUriForRead(exploreResultUri, resolveOpenTarget(e))
            }}
          >
            {exploreResultPreviewable ? (
              <Eye size={14} strokeWidth={1.6} />
            ) : (
              <FileSymlink size={14} strokeWidth={1.6} />
            )}
          </span>
        )}
      </span>
    ) : undefined

  const titleNode = (
    <span className={styles['toolCallTitle']}>
      {display.title}
      {syntheticDenial && (
        <span
          className={styles['syntheticDenialBadge']}
          data-testid="acp-toolcall-synthetic-denial-badge"
        >
          {localize('acp.syntheticDenial.badge', 'Upstream interruption')}
        </span>
      )}
      {call.mcpServer !== undefined && (
        <span
          className={styles['mcpBadge']}
          data-tooltip={
            call.mcpTool !== undefined ? `${call.mcpServer} · ${call.mcpTool}` : call.title
          }
        >
          MCP · {call.mcpServer}
        </span>
      )}
      {readAction}
      {resultActions}
      <McpReplayAction call={call} session={session} />
      <SubagentStatsBadge call={call} />
      <SubagentThroughputBadge call={call} session={session} />
    </span>
  )

  const trimmedNotice = call.memoryTrimmed && (
    <div className={styles['memoryTrimmedNotice']} data-testid="acp-toolcall-memory-trimmed">
      {memoryTrimmedNotice()}
    </div>
  )

  // The turn ended before this tool ever returned a result — the state machine
  // settled the card locally and baked a user-facing reason into `settleReason`.
  const settleNotice = call.settleReason !== undefined && (
    <div className={styles['toolCallSettleReason']} data-testid="acp-toolcall-settle-reason">
      {call.settleReason}
    </div>
  )

  // CLI-synthesized fake "user-rejected" result: replace the misleading harness
  // denial text with an upstream-interruption notice so it reads as "resend",
  // never as "you rejected this".
  const syntheticDenialNotice = syntheticDenial && (
    <div className={styles['toolCallSettleReason']} data-testid="acp-toolcall-synthetic-denial">
      {localize(
        'acp.syntheticDenial.cardNotice',
        'Interrupted by an abnormal upstream response and misreported as a user rejection — this was not your rejection. Resend the request to continue.',
      )}
    </div>
  )

  return (
    <CollapsibleSlot
      as="li"
      icon={toolCallIcon(call)}
      kindLabel={toolCallKindLabel(call)}
      title={titleNode}
      summary={titleNode}
      statusIcon={<ToolCallStatusIcon status={effectiveStatus} />}
      {...(badge !== undefined ? { badge } : {})}
      collapsed={collapsed}
      onToggle={onToggle}
      {...(hiddenActivity !== null
        ? {
            footer: (
              <TimelineHiddenActivity
                activity={hiddenActivity}
                testId="acp-subagent-hidden-activity"
                className={styles['subagentHiddenActivity']}
              />
            ),
          }
        : {})}
      rootProps={{
        className,
        'data-status': effectiveStatus,
        'data-kind': call.kind,
        ...(dataTimelineKey !== undefined ? { 'data-timeline-key': dataTimelineKey } : {}),
        ...(dataStickyKey !== undefined ? { 'data-sticky-key': dataStickyKey } : {}),
        ...(dataStickyDepth !== undefined ? { 'data-sticky-depth': String(dataStickyDepth) } : {}),
      }}
    >
      {call.memoryTrimmed ? trimmedNotice : body}
      {syntheticDenialNotice}
      {settleNotice}
      {childTimeline}
    </CollapsibleSlot>
  )
})

/** A single sub-agent message rendered inside a parent tool call's child
 *  timeline. Card form matches the top-level message card: CollapsibleSlot
 *  shell + role icon + single-line summary, foldable like any other slot.
 *  Sub messages are always agent/thought (never user). One that is still growing
 *  (`live`) renders through the same incremental markdown path as a streaming
 *  top-level message — without it, a sub-agent turn re-parses and re-colours its
 *  whole text on every batch. */
function SubMessage({
  message,
  session,
  stickyKey,
  focused,
  collapsed: collapsedProp,
  onToggleCollapse,
  depth,
}: {
  message: AcpMessage
  session: IAcpSession | undefined
  /** Composite sticky key — set when the card tree runs under the timeline's
   *  shared collapse/focus store (ChatBody), absent for ToolCallList. */
  stickyKey?: string
  focused?: boolean
  /** Controlled collapse from the shared store; absent in standalone ToolCallList. */
  collapsed?: boolean
  onToggleCollapse?: () => void
  /** Nesting depth for the sticky-scroll overlay indent (matches nested tool calls). */
  depth?: number
}) {
  // Controlled by the timeline (Alt+F / Ctrl+Alt+F); falls back to self-managed
  // state when used standalone (ToolCallList). Sub messages start expanded.
  const controlled = collapsedProp !== undefined
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  // Drop settled empty sub messages (no visible content) like the main timeline
  // does — a card with just an icon and no body would read as a rendering glitch.
  if (!isMessageRendered(message, true)) {
    return null
  }
  const collapsed = controlled ? collapsedProp : internalCollapsed
  const onToggle = controlled
    ? (onToggleCollapse ?? (() => {}))
    : () => setInternalCollapsed((v) => !v)

  const className =
    styles['messageItem'] + (focused ? ` ${styles['timelineSlotFocused'] ?? ''}` : '')
  const showThroughput =
    session !== undefined &&
    message.role !== 'user' &&
    (message.live === true ||
      message.streaming === true ||
      message.metrics?.tokensPerSecond !== undefined)
  return (
    <CollapsibleSlot
      icon={roleIcon(message.role)}
      kindLabel={message.role}
      summary={firstLineSummary(message.text)}
      {...(showThroughput
        ? { headerTrailing: <MessageThroughputBadge message={message} session={session} /> }
        : {})}
      collapsed={collapsed}
      onToggle={onToggle}
      rootProps={{
        className,
        'data-role': message.role,
        'data-testid': 'acp-subagent-message',
        ...(stickyKey !== undefined ? { 'data-sticky-key': stickyKey } : {}),
        ...(depth !== undefined ? { 'data-sticky-depth': String(depth) } : {}),
      }}
    >
      <MessageContent
        blocks={message.blocks}
        streaming={message.live === true}
        {...(message.role === 'user' ? { variant: 'plain' as const } : {})}
      />
    </CollapsibleSlot>
  )
}
