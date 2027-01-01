/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionThroughputStore — persisted per-session throughput snapshot (settled
 *  generation segments, per-model generation totals and sub-agent aggregates),
 *  keyed by the durable session id. Replay-time rebinding lives in AcpSession;
 *  this store only keeps the data across reopens/restarts.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  ILoggerService,
  IStorageService,
  ITelemetryService,
  IWorkspaceService,
  InstantiationType,
  registerSingleton,
} from '@universe-editor/platform'
import { PersistedStateBase } from '../persistedStateBase.js'
import type {
  AcpGenerationModelStat,
  AcpMessageMetrics,
  AcpSessionThroughputSnapshot,
  AcpThroughputMessageRecord,
  AcpThroughputSubagentRecord,
} from './acpSessionModel.js'

export interface IAcpSessionThroughputStore {
  readonly _serviceBrand: undefined

  initialize(): Promise<void>
  getSnapshot(sessionId: string): AcpSessionThroughputSnapshot | undefined
  replaceSnapshot(sessionId: string, snapshot: AcpSessionThroughputSnapshot): void
  removeSession(sessionId: string): void
  pruneMissingSessions(existingIds: ReadonlySet<string>): void
  clear(): void
}

/** Small non-persisting implementation for direct-construction tests. */
export class InMemoryAcpSessionThroughputStore implements IAcpSessionThroughputStore {
  declare readonly _serviceBrand: undefined
  private readonly _entries = new Map<string, AcpSessionThroughputSnapshot>()

  initialize(): Promise<void> {
    return Promise.resolve()
  }

  getSnapshot(sessionId: string): AcpSessionThroughputSnapshot | undefined {
    const snapshot = this._entries.get(sessionId)
    return snapshot === undefined ? undefined : cloneSnapshot(snapshot)
  }

  replaceSnapshot(sessionId: string, snapshot: AcpSessionThroughputSnapshot): void {
    const sanitized = sanitizeSnapshot(snapshot)
    if (
      sanitized.modelStats.length === 0 &&
      sanitized.messages.length === 0 &&
      sanitized.subagents.length === 0
    ) {
      this._entries.delete(sessionId)
      return
    }
    this._entries.set(sessionId, sanitized)
  }

  removeSession(sessionId: string): void {
    this._entries.delete(sessionId)
  }

  pruneMissingSessions(existingIds: ReadonlySet<string>): void {
    for (const sessionId of [...this._entries.keys()]) {
      if (!existingIds.has(sessionId)) this._entries.delete(sessionId)
    }
  }

  clear(): void {
    this._entries.clear()
  }
}

export const IAcpSessionThroughputStore = createDecorator<IAcpSessionThroughputStore>(
  'acpSessionThroughputStore',
)

/** Test/direct-construction fallback; production DI always supplies the singleton. */
export const NULL_ACP_SESSION_THROUGHPUT_STORE: IAcpSessionThroughputStore =
  new InMemoryAcpSessionThroughputStore()

const STORAGE_KEY = 'acp.sessionThroughput'
const SCHEMA_VERSION = 1
const MAX_MESSAGE_RECORDS = 256
const MAX_SUBAGENT_RECORDS = 64
const MAX_MODEL_STATS = 16
const MAX_PARTITIONS = 200
const TOTAL_BYTE_BUDGET = 4 * 1024 * 1024

export interface AcpSessionThroughputPartition extends AcpSessionThroughputSnapshot {
  readonly sessionId: string
  readonly updatedAt: number
}

interface PersistedShape {
  readonly schemaVersion: number
  readonly entries: readonly AcpSessionThroughputPartition[]
}

export class AcpSessionThroughputStore
  extends PersistedStateBase<AcpSessionThroughputPartition[]>
  implements IAcpSessionThroughputStore
{
  declare readonly _serviceBrand: undefined

  constructor(
    @IStorageService storage: IStorageService,
    @IWorkspaceService workspace: IWorkspaceService,
    @ITelemetryService telemetry: ITelemetryService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    super(storage, workspace, telemetry, loggerService, {
      storageKey: STORAGE_KEY,
      loggerId: 'acpSessionThroughputStore',
      loggerName: 'ACP Session Throughput',
      persistFailureEvent: 'acp.session_throughput_persist_failed',
    })
  }

  getSnapshot(sessionId: string): AcpSessionThroughputSnapshot | undefined {
    const entry = this._state.find((e) => e.sessionId === sessionId)
    return entry === undefined ? undefined : cloneSnapshot(entry)
  }

  replaceSnapshot(sessionId: string, snapshot: AcpSessionThroughputSnapshot): void {
    if (!sessionId) return
    const sanitized = sanitizeSnapshot(snapshot)
    const empty =
      sanitized.modelStats.length === 0 &&
      sanitized.messages.length === 0 &&
      sanitized.subagents.length === 0
    const next = this._state.filter((e) => e.sessionId !== sessionId)
    if (!empty) next.push({ sessionId, updatedAt: Date.now(), ...sanitized })
    this._replaceWithBudgeted(next)
  }

  removeSession(sessionId: string): void {
    this._replace(this._state.filter((entry) => entry.sessionId !== sessionId))
  }

  pruneMissingSessions(existingIds: ReadonlySet<string>): void {
    const next = this._state.filter((entry) => existingIds.has(entry.sessionId))
    if (next.length === this._state.length) return
    this._replace(next)
  }

  clear(): void {
    this._replace([])
  }

  protected override _emptyState(): AcpSessionThroughputPartition[] {
    return []
  }

  protected override _serialize(state: AcpSessionThroughputPartition[]): PersistedShape {
    return { schemaVersion: SCHEMA_VERSION, entries: state }
  }

  protected override _deserialize(raw: unknown): AcpSessionThroughputPartition[] | undefined {
    if (!isRecord(raw) || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.entries)) {
      return undefined
    }
    const partitions: AcpSessionThroughputPartition[] = []
    for (const value of raw.entries) {
      const partition = sanitizePartition(value)
      if (partition !== undefined) partitions.push(partition)
    }
    return enforceBudgets(partitions)
  }

  protected override _mergeOnLoad(
    loaded: AcpSessionThroughputPartition[],
    current: AcpSessionThroughputPartition[],
  ): AcpSessionThroughputPartition[] {
    const byId = new Map<string, AcpSessionThroughputPartition>()
    for (const entry of loaded) byId.set(entry.sessionId, entry)
    for (const entry of current) byId.set(entry.sessionId, entry)
    return enforceBudgets([...byId.values()])
  }

  protected override _onStateReplaced(): void {}

  private _replace(entries: AcpSessionThroughputPartition[]): void {
    if (
      entries.length === this._state.length &&
      entries.every((entry, i) => entry === this._state[i])
    ) {
      return
    }
    this._state = entries
    this._scheduleWrite()
  }

  private _replaceWithBudgeted(entries: AcpSessionThroughputPartition[]): void {
    this._replace(enforceBudgets(entries))
  }
}

const ENTRY_BYTES = new WeakMap<AcpSessionThroughputPartition, number>()

function enforceBudgets(
  entries: readonly AcpSessionThroughputPartition[],
): AcpSessionThroughputPartition[] {
  let totalBytes = 0
  for (const entry of entries) totalBytes += entryByteLength(entry)
  if (entries.length <= MAX_PARTITIONS && totalBytes <= TOTAL_BYTE_BUDGET) return [...entries]
  const sorted = [...entries].sort((a, b) => a.updatedAt - b.updatedAt)
  const kept: AcpSessionThroughputPartition[] = []
  totalBytes = 0
  for (let i = sorted.length - 1; i >= 0; i--) {
    const entry = sorted[i]!
    const size = entryByteLength(entry)
    if (kept.length >= MAX_PARTITIONS || totalBytes + size > TOTAL_BYTE_BUDGET) break
    kept.push(entry)
    totalBytes += size
  }
  return kept.reverse()
}

function entryByteLength(entry: AcpSessionThroughputPartition): number {
  let size = ENTRY_BYTES.get(entry)
  if (size === undefined) {
    size = new TextEncoder().encode(JSON.stringify(entry)).byteLength
    ENTRY_BYTES.set(entry, size)
  }
  return size
}

function cloneSnapshot(snapshot: AcpSessionThroughputSnapshot): AcpSessionThroughputSnapshot {
  return {
    modelStats: snapshot.modelStats.map((s) => ({ ...s })),
    messages: snapshot.messages.map((m) => ({
      ...m,
      metrics: { ...m.metrics },
    })),
    subagents: snapshot.subagents.map((s) => ({ ...s })),
  }
}

function sanitizePartition(value: unknown): AcpSessionThroughputPartition | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) return undefined
  const snapshot = sanitizeSnapshot(value)
  const updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0
  return { sessionId: value.sessionId, updatedAt, ...snapshot }
}

function sanitizeSnapshot(snapshot: unknown): AcpSessionThroughputSnapshot {
  const record = isRecord(snapshot) ? snapshot : {}
  const modelStats = sanitizeModelStats(record.modelStats)
  const messages = sanitizeMessages(record.messages)
  const subagents = sanitizeSubagents(record.subagents)
  return { modelStats, messages, subagents }
}

function sanitizeModelStats(value: unknown): AcpGenerationModelStat[] {
  if (!Array.isArray(value)) return []
  const out: AcpGenerationModelStat[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.model !== 'string' || item.model.length === 0) continue
    if (!isNonNegativeNumber(item.genMs) || !isNonNegativeNumber(item.estimatedTokens)) continue
    out.push({
      model: item.model,
      genMs: item.genMs,
      estimatedTokens: item.estimatedTokens,
    })
  }
  return out.slice(-MAX_MODEL_STATS)
}

function sanitizeMessages(value: unknown): AcpThroughputMessageRecord[] {
  if (!Array.isArray(value)) return []
  const out: AcpThroughputMessageRecord[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.wireMessageId !== 'string' || item.wireMessageId.length === 0) continue
    if (item.role !== 'agent' && item.role !== 'thought') continue
    const metrics = sanitizeMetrics(item.metrics)
    if (metrics === undefined) continue
    const scope =
      typeof item.scopeParentToolCallId === 'string' && item.scopeParentToolCallId.length > 0
        ? item.scopeParentToolCallId
        : undefined
    const userAnchor =
      typeof item.userAnchor === 'string' && item.userAnchor.length > 0
        ? item.userAnchor
        : undefined
    out.push({
      ...(scope !== undefined ? { scopeParentToolCallId: scope } : {}),
      role: item.role,
      wireMessageId: item.wireMessageId,
      metrics,
      ...(userAnchor !== undefined ? { userAnchor } : {}),
    })
  }
  return out.slice(-MAX_MESSAGE_RECORDS)
}

function sanitizeMetrics(value: unknown): AcpMessageMetrics | undefined {
  if (!isRecord(value)) return undefined
  if (!isNonNegativeNumber(value.genMs) || !isNonNegativeNumber(value.estimatedTokens)) {
    return undefined
  }
  if (value.ttftMs !== undefined && !isNonNegativeNumber(value.ttftMs)) return undefined
  if (value.tokensPerSecond !== undefined && !isNonNegativeNumber(value.tokensPerSecond)) {
    return undefined
  }
  return {
    ...(value.ttftMs !== undefined ? { ttftMs: value.ttftMs } : {}),
    genMs: value.genMs,
    estimatedTokens: value.estimatedTokens,
    ...(value.tokensPerSecond !== undefined ? { tokensPerSecond: value.tokensPerSecond } : {}),
    ...(value.partial === true ? { partial: true as const } : {}),
  }
}

function sanitizeSubagents(value: unknown): AcpThroughputSubagentRecord[] {
  if (!Array.isArray(value)) return []
  const out: AcpThroughputSubagentRecord[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item.parentToolCallId !== 'string' || item.parentToolCallId.length === 0) continue
    if (!isNonNegativeNumber(item.genMs) || !isNonNegativeNumber(item.estimatedTokens)) continue
    const userAnchor =
      typeof item.userAnchor === 'string' && item.userAnchor.length > 0
        ? item.userAnchor
        : undefined
    out.push({
      parentToolCallId: item.parentToolCallId,
      genMs: item.genMs,
      estimatedTokens: item.estimatedTokens,
      ...(userAnchor !== undefined ? { userAnchor } : {}),
    })
  }
  return out.slice(-MAX_SUBAGENT_RECORDS)
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

registerSingleton(IAcpSessionThroughputStore, AcpSessionThroughputStore, InstantiationType.Delayed)
