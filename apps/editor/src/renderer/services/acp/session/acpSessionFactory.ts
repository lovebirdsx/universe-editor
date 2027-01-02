/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionFactory — builds AcpSession instances with their collaborator
 *  services wired in. Extracted from AcpSessionService (roadmap 06 · task 1):
 *  the change tracker, title service, and compaction-stats service were injected
 *  into the facade *solely* to thread into `new AcpSession(...)`. Moving that
 *  construction here keeps those dependencies off the facade's inject list and
 *  gives the two call sites (new session / resumed session) one typed entry point.
 *--------------------------------------------------------------------------------------------*/

import {
  ITelemetryService,
  InstantiationType,
  createDecorator,
  registerSingleton,
} from '@universe-editor/platform'
import { AcpSession } from './acpSession.js'
import type { IAcpSessionInitState } from './acpSessionModel.js'
import type { CollapseMode } from './acpChatViewStateCache.js'
import { DEFAULT_COLLAPSE_MODE } from './acpCollapseMode.js'
import { IAcpSessionHistoryService } from './acpSessionHistory.js'
import { IAcpAgentDefaultsService } from './acpAgentDefaultsService.js'
import { ISessionChangeTrackerService } from './sessionChangeTracker.js'
import { IAcpSessionTitleService } from './acpSessionTitleService.js'
import { IAcpCompactionStatsService } from './acpCompactionStats.js'
import {
  IAcpMessageAttachmentStore,
  NULL_ACP_MESSAGE_ATTACHMENT_STORE,
} from './acpMessageAttachmentStore.js'
import { IAcpSessionProviderContext } from './acpSessionProviderContext.js'
import {
  InMemoryAcpSessionThroughputStore,
  IAcpSessionThroughputStore,
} from './acpSessionThroughputStore.js'
import { sharedResidentBudget } from './acpResidentBudget.js'
import type { AcpAutomationProfile } from './acpAutomationProfile.js'
import type { ClaudeAuthEnvSnapshot } from '../../../../shared/ai/agentActiveAuth.js'
import type { AcpSessionProviderBinding } from './acpSessionProviderBinding.js'

export interface IAcpSessionCreateOptions {
  readonly id: string
  readonly agentId: string
  readonly title: string
  readonly initState?: IAcpSessionInitState
  readonly collapseMode?: CollapseMode
  readonly readOnly?: boolean
  /**
   * Isolated sessions (AI Fix): config selections never write back to the
   * per-agent defaults; per-session history still records them.
   */
  readonly suppressConfigDefaults?: boolean
  /**
   * Whether the session may auto-generate an AI title from its opening exchange.
   * New sessions want this; resumed sessions already carry a durable title and
   * must NOT regenerate (and overwrite) it, so they pass `false`.
   */
  readonly withTitleService?: boolean
  /**
   * Host the agent process runs on (remote-ssh authority; undefined = local).
   * Threaded through so cost attribution reads that host's credentials — see
   * IAcpSession.authority.
   */
  readonly authority?: string
  /**
   * Workspace cwd the agent process is rooted at (undefined = agent-only).
   * Carried from the history entry on resume / creation cwd on new sessions —
   * see IAcpSession.cwd.
   */
  readonly cwd?: string
  /** Editor-owned helper session (delivery side task / conflict resolver). */
  readonly internal?: boolean
  /** Internal session allowed to edit files inside its own cwd. */
  readonly internalWritable?: boolean
  /** Behaviour profile when this session is started by an automated run. */
  readonly automationProfile?: AcpAutomationProfile
  /** Static text appended to the agent's preset system prompt (claude fork). */
  readonly systemPromptAppend?: string
  /**
   * Fired only when the user explicitly switches the timeline display mode —
   * not when a create/resume seed sets the initial value. The service uses it
   * to remember the choice as the agent's per-session default when
   * `acp.rememberCollapseMode` is on.
   */
  readonly onCollapseModeChanged?: (mode: CollapseMode) => void
}

export interface IAcpSessionFactory {
  readonly _serviceBrand: undefined
  readonly messageAttachments: IAcpMessageAttachmentStore
  readonly throughput: IAcpSessionThroughputStore
  create(opts: IAcpSessionCreateOptions): AcpSession
  resolveProviderBinding(
    agentId: string,
    authority: string | undefined,
    cwd: string | undefined,
    pinned?: { readonly authEnv: ClaudeAuthEnvSnapshot | undefined },
  ): Promise<AcpSessionProviderBinding | undefined> | undefined
}

export const IAcpSessionFactory = createDecorator<IAcpSessionFactory>('acpSessionFactory')

export class AcpSessionFactory implements IAcpSessionFactory {
  declare readonly _serviceBrand: undefined

  constructor(
    telemetry: ITelemetryService,
    history: IAcpSessionHistoryService,
    agentDefaults: IAcpAgentDefaultsService,
    changeTracker: ISessionChangeTrackerService,
    titleService: IAcpSessionTitleService,
    compactionStats: IAcpCompactionStatsService,
  )
  constructor(
    telemetry: ITelemetryService,
    history: IAcpSessionHistoryService,
    agentDefaults: IAcpAgentDefaultsService,
    changeTracker: ISessionChangeTrackerService,
    titleService: IAcpSessionTitleService,
    compactionStats: IAcpCompactionStatsService,
    messageAttachments: IAcpMessageAttachmentStore,
  )
  constructor(
    telemetry: ITelemetryService,
    history: IAcpSessionHistoryService,
    agentDefaults: IAcpAgentDefaultsService,
    changeTracker: ISessionChangeTrackerService,
    titleService: IAcpSessionTitleService,
    compactionStats: IAcpCompactionStatsService,
    messageAttachments: IAcpMessageAttachmentStore,
    providerContext: IAcpSessionProviderContext,
  )
  constructor(
    telemetry: ITelemetryService,
    history: IAcpSessionHistoryService,
    agentDefaults: IAcpAgentDefaultsService,
    changeTracker: ISessionChangeTrackerService,
    titleService: IAcpSessionTitleService,
    compactionStats: IAcpCompactionStatsService,
    messageAttachments: IAcpMessageAttachmentStore,
    providerContext: IAcpSessionProviderContext | undefined,
    throughput: IAcpSessionThroughputStore,
  )
  constructor(
    telemetry: ITelemetryService,
    history: IAcpSessionHistoryService,
    agentDefaults: IAcpAgentDefaultsService,
    changeTracker: ISessionChangeTrackerService,
    titleService: IAcpSessionTitleService,
    compactionStats: IAcpCompactionStatsService,
    messageAttachments: IAcpMessageAttachmentStore,
    providerContext: IAcpSessionProviderContext,
    throughput: IAcpSessionThroughputStore,
  )
  constructor(
    @ITelemetryService private readonly _telemetry: ITelemetryService,
    @IAcpSessionHistoryService private readonly _history: IAcpSessionHistoryService,
    @IAcpAgentDefaultsService private readonly _agentDefaults: IAcpAgentDefaultsService,
    @ISessionChangeTrackerService private readonly _changeTracker: ISessionChangeTrackerService,
    @IAcpSessionTitleService private readonly _titleService: IAcpSessionTitleService,
    @IAcpCompactionStatsService private readonly _compactionStats: IAcpCompactionStatsService,
    @IAcpMessageAttachmentStore
    private readonly _messageAttachments?: IAcpMessageAttachmentStore,
    @IAcpSessionProviderContext
    private readonly _providerContext?: IAcpSessionProviderContext,
    @IAcpSessionThroughputStore
    private readonly _throughput?: IAcpSessionThroughputStore,
  ) {}

  get messageAttachments(): IAcpMessageAttachmentStore {
    return this._messageAttachments ?? NULL_ACP_MESSAGE_ATTACHMENT_STORE
  }

  private readonly _fallbackThroughput = new InMemoryAcpSessionThroughputStore()

  get throughput(): IAcpSessionThroughputStore {
    return this._throughput ?? this._fallbackThroughput
  }

  resolveProviderBinding(
    agentId: string,
    authority: string | undefined,
    cwd: string | undefined,
    pinned?: { readonly authEnv: ClaudeAuthEnvSnapshot | undefined },
  ): Promise<AcpSessionProviderBinding | undefined> | undefined {
    return this._providerContext?.resolveProviderBinding?.(agentId, authority, cwd, pinned)
  }

  create(opts: IAcpSessionCreateOptions): AcpSession {
    return new AcpSession(
      opts.id,
      opts.agentId,
      opts.title,
      this._telemetry,
      opts.initState,
      opts.collapseMode ?? DEFAULT_COLLAPSE_MODE,
      this._history,
      this._agentDefaults,
      this._changeTracker,
      opts.withTitleService ? this._titleService : undefined,
      opts.readOnly ?? false,
      this._compactionStats,
      this.messageAttachments,
      opts.suppressConfigDefaults ?? false,
      undefined,
      undefined,
      this._providerContext,
      opts.cwd,
      opts.authority,
      sharedResidentBudget,
      opts.internal ?? false,
      opts.internalWritable ?? false,
      opts.automationProfile,
      opts.systemPromptAppend,
      opts.onCollapseModeChanged,
      this.throughput,
    )
  }
}

registerSingleton(IAcpSessionFactory, AcpSessionFactory, InstantiationType.Delayed)
