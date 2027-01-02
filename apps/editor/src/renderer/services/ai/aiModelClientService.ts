/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Renderer-side AI model facade. Wraps the main-process transport proxy: turns
 *  requestId-keyed chunk events back into a clean AsyncIterable (via
 *  AiResponseReassembler) and routes cancellation back to main. Provider entries,
 *  per-model config and the active model selections all live in aiSettings.json
 *  (read/written by main); this client just proxies. Consumers depend only on
 *  IAiModelService. Also implements IAiRateMirror for synchronous rate lookups on
 *  the cost hot path.
 *--------------------------------------------------------------------------------------------*/

import {
  AiResponseReassembler,
  combinedDisposable,
  Disposable,
  Emitter,
  generateUuid,
  normalizeRemoteAuthority,
  REMOTE_SCHEME,
  reviveError,
  toDisposable,
  type AiAccountUsage,
  type AiActiveModelKind,
  type AiConfigLayer,
  type AiLayerSettings,
  type AiMessage,
  type AiModelConfiguration,
  type AiModelKnowledge,
  type AiModelMetadata,
  type AiModelSelector,
  type AiProviderEntry,
  type AiProviderIssue,
  type AiProviderVerifyInput,
  type AiProviderVerifyResult,
  type AiRateTable,
  type AiRateTableSnapshot,
  type AiRequestOptions,
  type AiResponse,
  type AiSettingsTarget,
  type AiWorkspaceContext,
  type CancellationToken,
  type Event,
  type IAiModelService,
  type IWorkspaceService,
} from '@universe-editor/platform'
import type {
  AiMessageDto,
  AiMessagePartDto,
  IAiModelMainService,
} from '../../../shared/ipc/aiModelService.js'
import { type IAiRateMirror } from './aiRateMirror.js'

export class AiModelClientService extends Disposable implements IAiModelService, IAiRateMirror {
  declare readonly _serviceBrand: undefined

  readonly onDidChangeModels: Event<void>
  readonly onDidChangeRemote: Event<void>

  private readonly _onDidChangeLayer = this._register(new Emitter<void>())
  readonly onDidChangeLayer = this._onDidChangeLayer.event

  private readonly _onDidChangeActiveModel = this._register(new Emitter<void>())
  readonly onDidChangeActiveModel = this._onDidChangeActiveModel.event

  private readonly _onDidChangeInlineCompletionModel = this._register(new Emitter<void>())
  readonly onDidChangeInlineCompletionModel = this._onDidChangeInlineCompletionModel.event

  private readonly _onDidChangeCommitModel = this._register(new Emitter<void>())
  readonly onDidChangeCommitModel = this._onDidChangeCommitModel.event

  private readonly _onDidChangeSessionTitleModel = this._register(new Emitter<void>())
  readonly onDidChangeSessionTitleModel = this._onDidChangeSessionTitleModel.event

  private readonly _mirror = new Map<string, AiRateTableSnapshot>()

  constructor(
    private readonly _main: IAiModelMainService,
    private readonly _workspace: IWorkspaceService,
  ) {
    super()
    this.onDidChangeModels = this._main.onDidChangeModels
    this.onDidChangeRemote = this._main.onDidChangeRemote
    this._register(
      this._main.onDidChangeActiveModel((e) => {
        if (e.kind === 'chat') this._onDidChangeActiveModel.fire()
        else if (e.kind === 'inlineCompletion') this._onDidChangeInlineCompletionModel.fire()
        else if (e.kind === 'commit') this._onDidChangeCommitModel.fire()
        else this._onDidChangeSessionTitleModel.fire()
      }),
    )
    this._register(this._main.onDidChangeLayer(() => this._onDidChangeLayer.fire()))
    this._register(
      this._workspace.onDidChangeWorkspace(() => {
        // Every effective active-model slot can change when the workspace does.
        this._onDidChangeActiveModel.fire()
        this._onDidChangeInlineCompletionModel.fire()
        this._onDidChangeCommitModel.fire()
        this._onDidChangeSessionTitleModel.fire()
        this._onDidChangeLayer.fire()
      }),
    )
    this._register(this._main.onDidChangeRemote(() => void this._refreshMirror()))
    void this._refreshMirror()
  }

  /** Workspace context for the current window; recomputed so workspace switches never freeze. */
  private _defaultContext(): AiWorkspaceContext | undefined {
    const folder = this._workspace.current?.folder
    if (folder === undefined) return undefined
    const authority =
      folder.scheme === REMOTE_SCHEME && folder.authority
        ? normalizeRemoteAuthority(folder.authority)
        : undefined
    return {
      cwd: folder.fsPath,
      ...(authority !== undefined ? { authority } : {}),
    }
  }

  private _resolveContext(context?: AiWorkspaceContext): AiWorkspaceContext | undefined {
    return context ?? this._defaultContext()
  }

  getRateTablesSync(): readonly AiRateTableSnapshot[] {
    return [...this._mirror.values()]
  }

  getRatesSync(providerId: string): AiRateTable | undefined {
    return this._mirror.get(providerId)?.rates
  }

  private async _refreshMirror(): Promise<void> {
    try {
      const tables = await this._main.getRateTables()
      this._mirror.clear()
      for (const table of tables) this._mirror.set(table.providerId, table)
    } catch {
      // Best-effort mirror: keep whatever was last cached on failure.
    }
  }

  getModels(): Promise<readonly AiModelMetadata[]> {
    return this._main.getModels()
  }

  selectModels(selector: AiModelSelector): Promise<readonly string[]> {
    return this._main.selectModels(selector)
  }

  hasModel(modelId: string): Promise<boolean> {
    return this._main.hasModel(modelId)
  }

  computeTokenLength(modelId: string, text: string): Promise<number> {
    return this._main.computeTokenLength(modelId, text)
  }

  getActiveModel(
    kind: AiActiveModelKind,
    context?: AiWorkspaceContext,
  ): Promise<string | undefined> {
    return this._main.getActiveModel(kind, this._resolveContext(context))
  }

  setActiveModel(
    kind: AiActiveModelKind,
    modelId: string | undefined,
    target?: AiSettingsTarget,
  ): Promise<void> {
    return this._main.setActiveModel(kind, modelId, target)
  }

  getLayerSettings(layer: AiConfigLayer, context?: AiWorkspaceContext): Promise<AiLayerSettings> {
    return this._main.getLayerSettings(layer, this._resolveContext(context))
  }

  getActiveModelId(context?: AiWorkspaceContext): Promise<string | undefined> {
    return this.getActiveModel('chat', context)
  }

  setActiveModelId(modelId: string | undefined, target?: AiSettingsTarget): Promise<void> {
    return this.setActiveModel('chat', modelId, target)
  }

  getInlineCompletionModelId(context?: AiWorkspaceContext): Promise<string | undefined> {
    return this.getActiveModel('inlineCompletion', context)
  }

  setInlineCompletionModelId(
    modelId: string | undefined,
    target?: AiSettingsTarget,
  ): Promise<void> {
    return this.setActiveModel('inlineCompletion', modelId, target)
  }

  getCommitModelId(context?: AiWorkspaceContext): Promise<string | undefined> {
    return this.getActiveModel('commit', context)
  }

  setCommitModelId(modelId: string | undefined, target?: AiSettingsTarget): Promise<void> {
    return this.setActiveModel('commit', modelId, target)
  }

  getSessionTitleModelId(context?: AiWorkspaceContext): Promise<string | undefined> {
    return this.getActiveModel('sessionTitle', context)
  }

  setSessionTitleModelId(modelId: string | undefined, target?: AiSettingsTarget): Promise<void> {
    return this.setActiveModel('sessionTitle', modelId, target)
  }

  getModelConfiguration(
    modelId: string,
    context?: AiWorkspaceContext,
  ): Promise<AiModelConfiguration> {
    return this._main.getModelConfiguration(modelId, this._resolveContext(context))
  }

  setModelConfiguration(
    modelId: string,
    config: AiModelConfiguration,
    target?: AiSettingsTarget,
  ): Promise<void> {
    return this._main.setModelConfiguration(modelId, config, target)
  }

  getProviders(): Promise<readonly AiProviderEntry[]> {
    return this._main.getProviders()
  }

  updateProviders(providers: readonly AiProviderEntry[]): Promise<void> {
    return this._main.updateProviders(providers)
  }

  getModelKnowledge(): Promise<Readonly<Record<string, AiModelKnowledge>>> {
    return this._main.getModelKnowledge()
  }

  getUserModelKnowledge(): Promise<Readonly<Record<string, AiModelKnowledge>>> {
    return this._main.getUserModelKnowledge()
  }

  updateModelKnowledge(models: Readonly<Record<string, AiModelKnowledge>>): Promise<void> {
    return this._main.updateModelKnowledge(models)
  }

  updateModelKnowledgeAndProviders(
    models: Readonly<Record<string, AiModelKnowledge>>,
    providers: readonly AiProviderEntry[],
  ): Promise<void> {
    return this._main.updateModelKnowledgeAndProviders(models, providers)
  }

  getProviderIssues(): Promise<readonly AiProviderIssue[]> {
    return this._main.getProviderIssues()
  }

  isLegacySettingsFormat(): Promise<boolean> {
    return this._main.isLegacySettingsFormat()
  }

  verifyProvider(input: AiProviderVerifyInput): Promise<AiProviderVerifyResult> {
    return this._main.verifyProvider(input)
  }

  setApiKey(providerId: string, key: string): Promise<void> {
    return this._main.setApiKey(providerId, key)
  }

  deleteApiKey(providerId: string): Promise<void> {
    return this._main.deleteApiKey(providerId)
  }

  hasApiKey(providerId: string): Promise<boolean> {
    return this._main.hasApiKey(providerId)
  }

  getRateTables(): Promise<readonly AiRateTableSnapshot[]> {
    return this._main.getRateTables()
  }

  getAccountUsage(providerId: string): Promise<AiAccountUsage | undefined> {
    return this._main.getAccountUsage(providerId)
  }

  refreshRemote(providerId?: string): Promise<void> {
    return this._main.refreshRemote(providerId)
  }

  sendRequest(
    messages: readonly AiMessage[],
    options: AiRequestOptions,
    token: CancellationToken,
    context?: AiWorkspaceContext,
  ): AiResponse {
    const requestId = generateUuid()
    const reassembler = new AiResponseReassembler()

    const subChunk = this._main.onDidEmitChunk((e) => {
      if (e.requestId === requestId) reassembler.acceptChunk(e.chunk)
    })
    const subEnd = this._main.onDidEndRequest((e) => {
      if (e.requestId !== requestId) return
      reassembler.acceptEnd(e.error ? reviveError(e.error) : undefined)
    })
    const subCancel = token.onCancellationRequested(() => {
      void this._main.cancelRequest(requestId)
    })
    // Root the per-request subs under this service so a window reload with a
    // request still in flight is not flagged as a leak; on stream end the
    // reassembler disposes this wrapper, which also drops the entry from _store.
    const combined = this._register(combinedDisposable(subChunk, subEnd, subCancel))
    reassembler.bindSubscriptions(toDisposable(() => this._store.delete(combined)))

    void this._main
      .startRequest(requestId, messages.map(toMessageDto), options, this._resolveContext(context))
      .catch((err) => {
        reassembler.acceptEnd(err)
      })

    return reassembler.response
  }
}

function toMessageDto(message: AiMessage): AiMessageDto {
  return {
    role: message.role,
    content: message.content.map((part): AiMessagePartDto => {
      if (part.type === 'image') {
        return {
          type: 'image',
          mimeType: part.mimeType,
          dataBase64: bytesToBase64(part.data),
        }
      }
      return part
    }),
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}
