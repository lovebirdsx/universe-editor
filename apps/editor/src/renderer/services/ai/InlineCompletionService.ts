/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  InlineCompletionService — drives Copilot-style ghost-text completions. It owns
 *  the (persisted) enable flag and the (separately persisted) completion model id,
 *  extracts prefix/suffix context around the cursor, asks IAiModelService to
 *  continue the text, and post-processes the reply into a Monaco inline
 *  completion. The Monaco-facing provider is a thin shell registered by
 *  InlineCompletionContribution; all policy lives here so it stays unit-testable
 *  without a real editor.
 *--------------------------------------------------------------------------------------------*/

import {
  AiErrorCode,
  AiMessageRole,
  CancellationTokenSource,
  ConfigurationTarget,
  Disposable,
  Emitter,
  IAiModelService,
  IConfigurationService,
  ILoggerService,
  INotificationService,
  Severity,
  URI,
  createDecorator,
  getAiErrorCode,
  getTextResponse,
  localize,
  type AiMessage,
  type AiRequestPurpose,
  type AiWorkspaceContext,
  type CancellationToken,
  type Event,
  type ILogger,
} from '@universe-editor/platform'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { DEFAULT_NES_SYSTEM_PROMPT } from './nesSystemPrompt.js'
import { IRecentEditsTracker, type IRecentEdit } from './RecentEditsTracker.js'
import { composeNesEdits, parseNesEdits } from './nesEditParser.js'
import { ISubProjectService } from '../acp/session/acpSubProjectService.js'

const CONFIG = {
  enabledInEditor: 'ai.inlineCompletion.enabledInEditor',
  enabledInSession: 'ai.inlineCompletion.enabledInSession',
  debounceDelay: 'ai.inlineCompletion.debounceDelay',
  prefixChars: 'ai.inlineCompletion.maxContextPrefixChars',
  suffixChars: 'ai.inlineCompletion.maxContextSuffixChars',
  maxTokens: 'ai.inlineCompletion.maxTokens',
  multiline: 'ai.inlineCompletion.multiline',
  disabledLanguages: 'ai.inlineCompletion.disabledLanguages',
  nesEnabled: 'ai.nes.enabled',
  nesContextLines: 'ai.nes.contextLines',
  nesIncludeFullDocument: 'ai.nes.includeFullDocument',
  nesDebounceDelay: 'ai.nes.debounceDelay',
  nesMaxTokens: 'ai.nes.maxTokens',
  nesFallback: 'ai.nes.fallbackToCompletion',
} as const

const DEFAULTS = {
  enabledInEditor: true,
  enabledInSession: false,
  debounceDelay: 300,
  prefixChars: 2000,
  suffixChars: 500,
  maxTokens: 128,
  multiline: true,
  nesEnabled: false,
  nesContextLines: 80,
  nesIncludeFullDocument: false,
  nesDebounceDelay: 400,
  nesMaxTokens: 512,
  nesFallback: true,
} as const

/**
 * Scope an inline completion fires in: a normal text editor, or the session
 * prompt input. Each scope has its own persisted enable flag so the two can be
 * toggled independently.
 */
export type InlineCompletionScope = 'editor' | 'session'

const SCOPE_CONFIG: Record<InlineCompletionScope, string> = {
  editor: CONFIG.enabledInEditor,
  session: CONFIG.enabledInSession,
}

const SCOPE_DEFAULT: Record<InlineCompletionScope, boolean> = {
  editor: DEFAULTS.enabledInEditor,
  session: DEFAULTS.enabledInSession,
}

/**
 * The session prompt input is a Monaco editor too, so the single all-language
 * provider fires for it. Its model carries a dedicated inmemory URI (assigned by
 * PromptMonacoEditor) which is how we tell it apart from a file editor.
 */
export function isSessionPromptModel(model: monaco.editor.ITextModel): boolean {
  return model.uri.scheme === 'inmemory' && model.uri.authority === 'prompt'
}

function scopeOf(model: monaco.editor.ITextModel): InlineCompletionScope {
  return isSessionPromptModel(model) ? 'session' : 'editor'
}

export interface IInlineCompletionService {
  readonly _serviceBrand: undefined
  /** Fires when enablement, the selected model, or the in-flight state changes. */
  readonly onDidChange: Event<void>
  /** True while a request is in flight (drives the status-bar spinner). */
  readonly requesting: boolean
  /** The completion model id from settings, or undefined when none is chosen. */
  getModelId(): Promise<string | undefined>
  setModelId(modelId: string | undefined): Promise<void>
  /** Runtime on/off for one scope; persisted to the User settings layer. */
  isEnabled(scope: InlineCompletionScope): boolean
  toggleEnabled(scope: InlineCompletionScope): void
  setEnabled(scope: InlineCompletionScope, enabled: boolean): void
  /** The Monaco provider entry point. Returns null when nothing should be shown. */
  provide(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    context: monaco.languages.InlineCompletionContext,
    token: CancellationToken,
  ): Promise<monaco.languages.InlineCompletions | null>
}

export const IInlineCompletionService =
  createDecorator<IInlineCompletionService>('inlineCompletionService')

// Monaco's enum is a const enum in the .d.ts; re-declare the one value we need
// to avoid a value import of the whole monaco namespace into this node-testable
// module.
const TRIGGER_KIND_AUTOMATIC = 0

export class InlineCompletionService extends Disposable implements IInlineCompletionService {
  declare readonly _serviceBrand: undefined

  private readonly _onDidChange = this._register(new Emitter<void>())
  readonly onDidChange = this._onDidChange.event

  private readonly _logger: ILogger

  private readonly _enabled: Record<InlineCompletionScope, boolean>
  private _requesting = false

  // Debounce + cancellation for the most recent automatic request.
  private _debounceTimer: ReturnType<typeof setTimeout> | undefined
  private _activeCts: CancellationTokenSource | undefined

  // De-dupe error toasts: automatic triggers fire on every keystroke, so a
  // persistent failure (no balance, bad key) would otherwise flood the screen.
  // We show one toast per distinct error and reset after any success.
  private _lastErrorKey: string | undefined

  constructor(
    aiModel: IAiModelService,
    config: IConfigurationService,
    notification: INotificationService,
    loggerService: ILoggerService,
    recentEdits: IRecentEditsTracker,
  )
  constructor(
    aiModel: IAiModelService,
    config: IConfigurationService,
    notification: INotificationService,
    loggerService: ILoggerService,
    recentEdits: IRecentEditsTracker,
    subProjects: ISubProjectService,
  )
  constructor(
    @IAiModelService private readonly _aiModel: IAiModelService,
    @IConfigurationService private readonly _config: IConfigurationService,
    @INotificationService private readonly _notification: INotificationService,
    @ILoggerService loggerService: ILoggerService,
    @IRecentEditsTracker private readonly _recentEdits: IRecentEditsTracker,
    @ISubProjectService private readonly _subProjects?: ISubProjectService,
  ) {
    super()
    this._logger = loggerService.createLogger({ id: 'inlineCompletion', name: 'Inline Completion' })
    this._enabled = {
      editor: this._readEnabled('editor'),
      session: this._readEnabled('session'),
    }
    this._register(
      this._config.onDidChangeConfiguration((e) => {
        for (const scope of ['editor', 'session'] as const) {
          if (e.affectsConfiguration(SCOPE_CONFIG[scope])) {
            this._applyEnabled(scope, this._readEnabled(scope))
          }
        }
      }),
    )
    // Keep the status bar / pick-model UI in sync when the completion model
    // selection changes — including the user hand-editing aiSettings.json.
    this._register(this._aiModel.onDidChangeInlineCompletionModel(() => this._onDidChange.fire()))
    // A model removed from aiSettings.json should stop being advertised.
    this._register(this._aiModel.onDidChangeModels(() => this._onDidChange.fire()))
    this._register({ dispose: () => this._cancelInFlight() })
  }

  isEnabled(scope: InlineCompletionScope): boolean {
    return this._enabled[scope]
  }

  get requesting(): boolean {
    return this._requesting
  }

  getModelId(): Promise<string | undefined> {
    return this._aiModel.getInlineCompletionModelId()
  }

  setModelId(modelId: string | undefined): Promise<void> {
    return this._aiModel.setInlineCompletionModelId(modelId)
  }

  toggleEnabled(scope: InlineCompletionScope): void {
    this.setEnabled(scope, !this._enabled[scope])
  }

  setEnabled(scope: InlineCompletionScope, enabled: boolean): void {
    if (this._enabled[scope] === enabled) return
    this._applyEnabled(scope, enabled)
    // Persist globally and drop any per-workspace override. Project ranks above
    // User, so clear it FIRST — deleting it while a stale User value is in place
    // makes the config event converge instead of bouncing off the shadowing layer.
    this._config.update(SCOPE_CONFIG[scope], undefined, ConfigurationTarget.Project)
    this._config.update(SCOPE_CONFIG[scope], enabled, ConfigurationTarget.User)
  }

  private _readEnabled(scope: InlineCompletionScope): boolean {
    return this._config.get<boolean>(SCOPE_CONFIG[scope]) ?? SCOPE_DEFAULT[scope]
  }

  private _applyEnabled(scope: InlineCompletionScope, enabled: boolean): void {
    if (this._enabled[scope] === enabled) return
    this._enabled[scope] = enabled
    if (!enabled) this._cancelInFlight()
    this._onDidChange.fire()
  }

  async provide(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    context: monaco.languages.InlineCompletionContext,
    token: CancellationToken,
  ): Promise<monaco.languages.InlineCompletions | null> {
    const scope = scopeOf(model)
    if (!this._enabled[scope]) return null
    if (token.isCancellationRequested) return null

    const disabled = this._config.get<readonly string[]>(CONFIG.disabledLanguages) ?? []
    if (disabled.includes(model.getLanguageId())) return null

    const workspaceContext = await this._workspaceContextFor(model, scope)
    const modelId = await this._resolveModelId(workspaceContext)
    if (!modelId) return null

    const automatic = context.triggerKind === TRIGGER_KIND_AUTOMATIC

    // NES mode: when enabled and Monaco asks for inline edits, try to predict an
    // edit elsewhere in the file first. Fall back to ghost-text continuation when
    // it produces nothing (unless the user opted out of the fallback).
    const nesEnabled = this._config.get<boolean>(CONFIG.nesEnabled) ?? DEFAULTS.nesEnabled
    if (nesEnabled && context.includeInlineEdits === true) {
      const edit = await this._provideInlineEdit(
        model,
        position,
        modelId,
        automatic,
        scope,
        token,
        workspaceContext,
      )
      if (edit) return edit
      if (token.isCancellationRequested) return null
      const fallback = this._config.get<boolean>(CONFIG.nesFallback) ?? DEFAULTS.nesFallback
      if (!fallback) return null
    }

    return this._provideGhostText(
      model,
      position,
      modelId,
      automatic,
      scope,
      token,
      workspaceContext,
    )
  }

  private async _provideGhostText(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    modelId: string,
    automatic: boolean,
    scope: InlineCompletionScope,
    token: CancellationToken,
    workspaceContext: AiWorkspaceContext | undefined,
  ): Promise<monaco.languages.InlineCompletions | null> {
    if (automatic) {
      const delay = this._config.get<number>(CONFIG.debounceDelay) ?? DEFAULTS.debounceDelay
      const waited = await this._debounce(delay, token)
      if (!waited || token.isCancellationRequested) return null
    }

    const prompt = this._buildPrompt(model, position)
    if (prompt === null) return null

    const maxTokens = this._config.get<number>(CONFIG.maxTokens) ?? DEFAULTS.maxTokens
    const text = await this._sendText(
      prompt.messages,
      maxTokens,
      modelId,
      'inline-completion',
      scope,
      token,
      workspaceContext,
    )
    if (text === null || token.isCancellationRequested) return null

    const multiline = this._config.get<boolean>(CONFIG.multiline) ?? DEFAULTS.multiline
    const insertText = sanitizeCompletion(text, prompt.suffix, multiline)
    if (!insertText) return null

    return {
      items: [{ insertText, range: this._cursorRange(position) }],
      enableForwardStability: true,
    }
  }

  private async _provideInlineEdit(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    modelId: string,
    automatic: boolean,
    scope: InlineCompletionScope,
    token: CancellationToken,
    workspaceContext: AiWorkspaceContext | undefined,
  ): Promise<monaco.languages.InlineCompletions | null> {
    if (automatic) {
      const delay = this._config.get<number>(CONFIG.nesDebounceDelay) ?? DEFAULTS.nesDebounceDelay
      const waited = await this._debounce(delay, token)
      if (!waited || token.isCancellationRequested) return null
    }

    const recent = this._recentEdits.getRecentEdits(model.uri.toString())
    // No recent edits → nothing to predict from. Honor an explicit trigger by
    // still asking, but stay quiet on automatic passes.
    if (recent.length === 0 && automatic) return null

    const messages = this._buildNesPrompt(model, position, recent)
    const maxTokens = this._config.get<number>(CONFIG.nesMaxTokens) ?? DEFAULTS.nesMaxTokens
    const text = await this._sendText(
      messages,
      maxTokens,
      modelId,
      'next-edit-suggestion',
      scope,
      token,
      workspaceContext,
    )
    if (text === null || token.isCancellationRequested) return null

    const parsedEdits = parseNesEdits(text, model.getLineCount())
    if (parsedEdits === null) return null

    // Merge the discrete edits into one contiguous span (unchanged lines kept
    // verbatim) so Monaco's inline edit diffs it into several highlights and
    // accepts them all with one Tab — e.g. renaming every occurrence at once.
    const parsed = composeNesEdits(parsedEdits, (line) => model.getLineContent(line))

    const range: monaco.IRange = {
      startLineNumber: parsed.startLine,
      startColumn: 1,
      endLineNumber: parsed.endLine,
      endColumn: model.getLineMaxColumn(parsed.endLine),
    }
    // Drop a no-op edit that merely restates the current lines.
    // Use EndOfLinePreference.LF (1) to match composeNesEdits's '\n' separators —
    // the default TextDefined returns '\r\n' on CRLF documents, causing a false
    // inequality that lets Monaco's getStringEdit see an empty diff and crash on accept.
    if (model.getValueInRange(range, 1 /* EndOfLinePreference.LF */) === parsed.newText) return null

    return {
      items: [
        {
          insertText: parsed.newText,
          range,
          isInlineEdit: true,
          showInlineEditMenu: true,
        } as monaco.languages.InlineCompletion,
      ],
    }
  }

  /**
   * Send one request and return the merged text, or null on cancellation /
   * failure. Owns the in-flight cancellation token, the requesting flag and
   * error-toast de-duping shared by both completion modes.
   */
  private async _sendText(
    messages: AiMessage[],
    maxTokens: number,
    modelId: string,
    purpose: AiRequestPurpose,
    scope: InlineCompletionScope,
    token: CancellationToken,
    workspaceContext: AiWorkspaceContext | undefined,
  ): Promise<string | null> {
    const cts = new CancellationTokenSource()
    const tokenSub = token.onCancellationRequested(() => cts.cancel())
    this._cancelInFlight()
    this._activeCts = cts
    this._setRequesting(true)

    try {
      const response = this._aiModel.sendRequest(
        messages,
        { modelId, maxTokens, purpose },
        cts.token,
        workspaceContext,
      )
      const text = await getTextResponse(response)
      this._lastErrorKey = undefined
      return text
    } catch (err) {
      if (!cts.token.isCancellationRequested) {
        this._logger.warn('inline completion failed', err)
        this._notifyError(err, modelId, scope)
      }
      return null
    } finally {
      tokenSub.dispose()
      if (this._activeCts === cts) {
        this._activeCts = undefined
        this._setRequesting(false)
      }
      cts.dispose()
    }
  }

  private async _workspaceContextFor(
    model: monaco.editor.ITextModel,
    scope: InlineCompletionScope,
  ): Promise<AiWorkspaceContext | undefined> {
    if (scope === 'session' || this._subProjects === undefined) return undefined
    try {
      const detected = await this._subProjects.detectForResource(URI.parse(model.uri.toString()))
      if (detected === undefined) return undefined
      return {
        cwd: detected.cwd,
        ...(detected.authority !== undefined ? { authority: detected.authority } : {}),
      }
    } catch {
      return undefined
    }
  }

  private async _resolveModelId(
    workspaceContext?: AiWorkspaceContext,
  ): Promise<string | undefined> {
    const chosen = await this._aiModel.getInlineCompletionModelId(workspaceContext)
    if (!chosen) return undefined
    // Drop a stale selection (model removed from aiSettings.json). Targeted, so
    // this runs on every keystroke without touching any other provider.
    return (await this._aiModel.hasModel(chosen)) ? chosen : undefined
  }

  private _debounce(delay: number, token: CancellationToken): Promise<boolean> {
    if (this._debounceTimer !== undefined) clearTimeout(this._debounceTimer)
    return new Promise<boolean>((resolve) => {
      const sub = token.onCancellationRequested(() => {
        if (this._debounceTimer !== undefined) clearTimeout(this._debounceTimer)
        this._debounceTimer = undefined
        sub.dispose()
        resolve(false)
      })
      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = undefined
        sub.dispose()
        resolve(true)
      }, delay)
    })
  }

  private _buildPrompt(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
  ): { messages: AiMessage[]; suffix: string } | null {
    const prefixChars = this._config.get<number>(CONFIG.prefixChars) ?? DEFAULTS.prefixChars
    const suffixChars = this._config.get<number>(CONFIG.suffixChars) ?? DEFAULTS.suffixChars

    const full = model.getValue()
    const offset = model.getOffsetAt(position)
    const prefix = full.slice(Math.max(0, offset - prefixChars), offset)
    const suffix = full.slice(offset, offset + suffixChars)
    if (prefix.trim().length === 0 && suffix.trim().length === 0) return null

    const messages: AiMessage[] = [
      {
        role: AiMessageRole.System,
        content: [{ type: 'text', value: SYSTEM_PROMPT }],
      },
      {
        role: AiMessageRole.User,
        content: [
          {
            type: 'text',
            value: `<|prefix|>${prefix}<|cursor|>${suffix}<|suffix|>`,
          },
        ],
      },
    ]
    return { messages, suffix }
  }

  private _buildNesPrompt(
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    recent: readonly IRecentEdit[],
  ): AiMessage[] {
    const editsBlock =
      recent.length === 0
        ? '(none)'
        : recent
            .map((e) => `L${e.lineNumber}: +${JSON.stringify(e.inserted)} (-${e.deletedLength}ch)`)
            .join('\n')

    const document = this._numberedDocument(model, position)

    return [
      {
        role: AiMessageRole.System,
        content: [{ type: 'text', value: DEFAULT_NES_SYSTEM_PROMPT }],
      },
      {
        role: AiMessageRole.User,
        content: [
          {
            type: 'text',
            value: [
              `<|recent_edits|>\n${editsBlock}`,
              `<|cursor_line|>${position.lineNumber}`,
              `<|document|>\n${document}`,
            ].join('\n\n'),
          },
        ],
      },
    ]
  }

  /**
   * The document with each line prefixed by its 1-based number, so the model can
   * address edits by line. Windowed around the cursor unless includeFullDocument
   * is set.
   */
  private _numberedDocument(model: monaco.editor.ITextModel, position: monaco.Position): string {
    const lineCount = model.getLineCount()
    const full =
      this._config.get<boolean>(CONFIG.nesIncludeFullDocument) ?? DEFAULTS.nesIncludeFullDocument
    const span = this._config.get<number>(CONFIG.nesContextLines) ?? DEFAULTS.nesContextLines
    const from = full ? 1 : Math.max(1, position.lineNumber - span)
    const to = full ? lineCount : Math.min(lineCount, position.lineNumber + span)

    const lines: string[] = []
    for (let n = from; n <= to; n++) {
      lines.push(`${n}: ${model.getLineContent(n)}`)
    }
    return lines.join('\n')
  }

  private _cursorRange(position: monaco.Position): monaco.IRange {
    return {
      startLineNumber: position.lineNumber,
      startColumn: position.column,
      endLineNumber: position.lineNumber,
      endColumn: position.column,
    }
  }

  private _setRequesting(value: boolean): void {
    if (this._requesting === value) return
    this._requesting = value
    this._onDidChange.fire()
  }

  private _cancelInFlight(): void {
    if (this._debounceTimer !== undefined) {
      clearTimeout(this._debounceTimer)
      this._debounceTimer = undefined
    }
    if (this._activeCts) {
      this._activeCts.cancel()
      this._activeCts = undefined
      this._setRequesting(false)
    }
  }

  private _notifyError(err: unknown, modelId: string, scope: InlineCompletionScope): void {
    const message = err instanceof Error ? err.message : String(err)
    const code = getAiErrorCode(err)
    // One toast per distinct failure (keyed by model too, so switching the
    // completion model surfaces its own error); cleared on the next success.
    const key = `${modelId}:${code ?? 'unknown'}:${message}`
    if (key === this._lastErrorKey) return
    this._lastErrorKey = key

    this._notification.notify({
      severity: Severity.Error,
      message: localize('inlineCompletion.error', 'Inline completion failed for model "{0}": {1}', {
        0: modelId,
        1: describeAiError(code, message),
      }),
      actions: [
        {
          label: localize('inlineCompletion.error.disable', 'Disable'),
          run: () => this.setEnabled(scope, false),
        },
      ],
    })
  }
}

function describeAiError(code: AiErrorCode | undefined, message: string): string {
  switch (code) {
    case AiErrorCode.Unauthorized:
      return localize('inlineCompletion.error.unauthorized', 'API key rejected (check your key)')
    case AiErrorCode.RateLimited:
      return localize('inlineCompletion.error.rateLimited', 'Rate limited, try again later')
    case AiErrorCode.QuotaExceeded:
      return localize('inlineCompletion.error.quota', 'Quota or balance exhausted')
    case AiErrorCode.NetworkError:
      return localize('inlineCompletion.error.network', 'Network error reaching the provider')
    case AiErrorCode.ConfigurationRequired:
      return localize('inlineCompletion.error.config', 'The completion model needs configuration')
    case AiErrorCode.ModelNotFound:
      return localize('inlineCompletion.error.model', 'The selected completion model is missing')
    default:
      return message
  }
}

const SYSTEM_PROMPT = [
  'You are an inline text completion engine, like GitHub Copilot.',
  '',
  'The user message contains the document around the cursor:',
  '* Text before the cursor is wrapped as `<|prefix|>...<|cursor|>`',
  '* Text after the cursor is wrapped as `<|cursor|>...<|suffix|>`',
  '',
  'Your task is to output only the text that should be inserted exactly between the prefix and suffix.',
  '',
  'Output format:',
  '1. Your reply MUST begin with exactly one directive line:',
  '   * `<|newline|>true` if the completion should begin on a fresh new line.',
  '   * `<|newline|>false` if the completion should continue immediately after the prefix on the current line.',
  '2. Put the directive on its own line.',
  '3. After the directive, output ONLY the raw text to insert.',
  '4. Do NOT explain.',
  '5. Do NOT use markdown code fences.',
  '6. Do NOT repeat surrounding text from the prefix or suffix.',
  '',
  'Most important rule:',
  'The completion will be inserted exactly between prefix and suffix.',
  'Therefore, your output must fit perfectly between the exact characters before and after `<|cursor|>`.',
  '',
  'Before answering, determine the cursor context:',
  '',
  'A. If the cursor is inside an existing JSDoc/block comment:',
  '* Example context: `/** <|cursor|> */`',
  '* Output ONLY the missing comment text.',
  '* Use `<|newline|>false`.',
  '* Never output `/**`.',
  '* Never output `*/`.',
  '* Never output a code field or statement.',
  '',
  'B. If the cursor is inside an existing string/template/comment:',
  '* Continue only the inside text.',
  '* Do not repeat quotes, backticks, comment markers, or closing delimiters.',
  '',
  'C. If the cursor is at an empty valid code position:',
  '* You may generate a full statement, property, method, or block.',
  '* You may include JSDoc only if the JSDoc does not already exist around the cursor.',
  '',
  'D. If the suffix already starts with a closing delimiter such as `*/`, `)`, `]`, `}`, quote, or backtick:',
  '* Do not output that delimiter again.',
  '',
  'Positive examples:',
  '',
  'Example 1: cursor inside an existing JSDoc comment.',
  'Input:',
  '<|prefix|>interface Config {',
  '    /** <|cursor|><|suffix|> */',
  '}',
  'Correct output:',
  '<|newline|>false',
  '是否仅在视线范围内有效',
  '',
  'Example 2: cursor at an empty code position inside an interface.',
  'Input:',
  '<|prefix|>interface Config {',
  '    /** 最大角度 */',
  '    MaxAngle: number;',
  '',
  '    <|cursor|><|suffix|>',
  '}',
  'Correct output:',
  '<|newline|>true',
  '    /** 是否仅在视线范围内有效 */',
  '    IsInSightOnly?: boolean;',
  '',
  'Example 3: cursor inside an existing string.',
  'Input:',
  '<|prefix|>const name = "Ali<|cursor|><|suffix|>";',
  'Correct output:',
  '<|newline|>false',
  'ce',
  '',
  'Example 4: cursor before an existing closing parenthesis.',
  'Input:',
  '<|prefix|>foo(<|cursor|><|suffix|>);',
  'Correct output:',
  '<|newline|>false',
  'bar',
  '',
  'Example 5: cursor inside an existing line comment.',
  'Input:',
  '<|prefix|>// TODO: fix <|cursor|><|suffix|>',
  'Correct output:',
  '<|newline|>false',
  'edge case handling',
  '',
  'Do not copy the examples. They only show how to behave.',
  '',
  'Final answer rules:',
  '* Output exactly one `<|newline|>` directive line.',
  '* Then output only the raw insertion text.',
  '* If the cursor is inside `/** ... */`, output only the comment body text.',
  '* If nothing should be inserted, reply with `<|newline|>false` and no text after it.',
  '* Prefer a short, local, syntactically valid completion.',
].join('\\n')

/**
 * Clean a model reply into insertable text: read the leading `<|newline|>` line
 * directive (whether the completion starts on a fresh line), strip code fences
 * the model may wrap around its answer, drop a tail that merely repeats the
 * suffix, and collapse to a single line when multiline is off. Exported for unit
 * tests.
 *
 * Rather than trust the model to emit a leading `\n` (unreliable — it forgets or
 * adds spurious ones), we make it declare the intent explicitly and apply the
 * newline here. When the directive is absent (older/weaker models), we fall back
 * to honoring whatever leading newline the model produced.
 */
export function sanitizeCompletion(raw: string, suffix: string, multiline: boolean): string {
  const { newline, body } = parseNewlineDirective(raw)

  let text = stripCodeFence(body)
  // Models sometimes echo the suffix back; if our reply ends with the start of
  // the existing suffix, trim that overlap so we don't duplicate it.
  text = trimSuffixOverlap(text, suffix)
  if (!multiline) {
    const nl = text.indexOf('\n')
    if (nl !== -1) text = text.slice(0, nl)
  }

  if (newline !== undefined) {
    // The directive is authoritative: if the model leaked a leading newline into
    // the body, strip it along with the now-meaningless new-line indentation,
    // then apply exactly what the directive declared. A leading space with no
    // newline is left intact — it's real content (e.g. ` = 1`).
    text = text.replace(/^\r?\n\s*/, '')
    // Never offer a pure-whitespace completion.
    if (text.trim().length === 0) return ''
    return newline ? '\n' + text : text
  }

  // Never offer a pure-whitespace completion.
  return text.trim().length === 0 ? '' : text
}

/**
 * Pull the leading `<|newline|>true|false` directive off a reply. Returns the
 * declared newline intent (undefined when the model omitted the directive) and
 * the remaining body. Tolerant of surrounding whitespace and case. Only a single
 * separator newline after the directive is consumed — content the model glued
 * onto the same line (e.g. `<|newline|>false孟浩然`) stays in the body.
 */
function parseNewlineDirective(raw: string): { newline: boolean | undefined; body: string } {
  const match = /^\s*<\|newline\|>\s*(true|false)[^\S\r\n]*\r?\n?/i.exec(raw)
  if (!match) return { newline: undefined, body: raw }
  return { newline: match[1]!.toLowerCase() === 'true', body: raw.slice(match[0].length) }
}

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('```')) return raw
  const lines = trimmed.split('\n')
  lines.shift() // opening ``` (optionally with a language tag)
  if (lines.length > 0 && lines[lines.length - 1]!.trim() === '```') lines.pop()
  return lines.join('\n')
}

function trimSuffixOverlap(text: string, suffix: string): string {
  const head = suffix.trimStart()
  if (head.length === 0) return text
  // Largest k such that text ends with the first k chars of the suffix.
  const max = Math.min(text.length, head.length)
  for (let k = max; k > 0; k--) {
    if (text.endsWith(head.slice(0, k))) return text.slice(0, text.length - k)
  }
  return text
}
