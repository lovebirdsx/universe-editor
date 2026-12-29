/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inspired by VSCode's IEditorService / IEditorGroupsService.
 *--------------------------------------------------------------------------------------------*/

import type { IObservable } from '../base/observable/index.js'
import { Emitter, Event } from '../base/event.js'
import { Disposable, IDisposable, toDisposable } from '../base/lifecycle.js'
import { createDecorator } from '../di/instantiation.js'
import type { ServicesAccessor } from '../di/instantiation.js'
import type { IDialogService } from '../dialog/dialogService.js'
import { URI } from '../base/uri.js'

// -------- IEditorInput (legacy structural type, kept for backwards compatibility) --------

export interface IEditorInput {
  readonly id: string
  /** Matches a registered IEditorProvider typeId. */
  readonly type: string
  readonly label: string
  isDirty: boolean
  /** Arbitrary metadata the editor provider may store. */
  readonly meta?: Record<string, unknown>
}

// -------- EditorInput (abstract base class) --------

/** Why an editor is being closed; used by `confirmClose` implementations. */
export type EditorCloseReason = 'shutdown' | 'user'

/**
 * Abstract base class for editor inputs. Subclass and provide `typeId`,
 * `resource`, and `getName()`. Existing `IEditorInput` structural consumers
 * (`id` / `type` / `label`) keep working via the getters below.
 */
export abstract class EditorInput extends Disposable implements IEditorInput {
  abstract get typeId(): string
  abstract get resource(): URI | undefined
  abstract getName(): string

  /** Stable identity. Derived from `resource` when available, otherwise from typeId. */
  get id(): string {
    return this.resource?.toString() ?? `${this.typeId}:anonymous`
  }

  /** Legacy alias for `typeId`. */
  get type(): string {
    return this.typeId
  }

  /** Legacy alias for `getName()`. */
  get label(): string {
    return this.getName()
  }

  private _isDirty = false
  get isDirty(): boolean {
    return this._isDirty
  }
  set isDirty(value: boolean) {
    this.setDirty(value)
  }

  readonly meta?: Record<string, unknown> = undefined

  protected readonly _onDidChangeDirty = this._register(new Emitter<void>())
  readonly onDidChangeDirty: Event<void> = this._onDidChangeDirty.event

  protected readonly _onDidChangeLabel = this._register(new Emitter<void>())
  readonly onDidChangeLabel: Event<void> = this._onDidChangeLabel.event

  protected readonly _onWillDispose = this._register(new Emitter<void>())
  readonly onWillDispose: Event<void> = this._onWillDispose.event

  setDirty(value: boolean): void {
    if (this._isDirty === value) return
    this._isDirty = value
    this._onDidChangeDirty.fire()
  }

  /**
   * Persist the input's current contents. Inputs that wrap real resources
   * (e.g. files) implement this; virtual inputs (Welcome, Settings) leave it
   * undefined. Returns `true` on success, `false` on user cancel / failure.
   */
  save?(): Promise<boolean>

  /**
   * Discard in-memory edits and reload the underlying resource so that
   * `isDirty` returns to `false`. Optional, mirrors `save`.
   */
  revert?(): Promise<void>

  /**
   * Optional gate run before the editor is closed. Return `false` to abort the
   * close (user cancelled). Inputs without in-memory dirty state (e.g. agent
   * sessions) use this instead of `isDirty` to confirm destructive closes.
   * `reason` lets the input distinguish a user close from a window shutdown.
   */
  confirmClose?(dialogService: IDialogService, reason?: EditorCloseReason): Promise<boolean>

  /**
   * Request focus for this input's mounted view. Non-Monaco editors (e.g.
   * React-based) implement this instead of registering with a Monaco registry.
   * `groupId` identifies the group whose instance should receive focus when the
   * same input is mounted in several groups/windows — implementations must not
   * resolve a process-wide "last registered" handle when a group is given.
   * Return true if focus was handled; undefined/false falls through to the
   * EditorArea container focus fallback.
   */
  focus?(groupId?: number): boolean

  /**
   * Returns a JSON-serialisable snapshot of this input for persistence.
   * `EditorGroupsService.toJSON` falls back to `null` when an input does not
   * implement this hook, preserving backwards compatibility with virtual
   * inputs that have no meaningful state.
   */
  serialize?(): unknown

  /**
   * Budgeted variant of {@link serialize} used only for workspace-state
   * persistence (`EditorPart.toJSON`). Oversized snapshots may degrade to a
   * structure-only marker that `deserialize` rejects; same-session reopen paths
   * (history, Ctrl+Shift+T) keep using the unbudgeted `serialize()`.
   * Persistence falls back to `serialize()` when this hook is absent.
   */
  serializeForPersistence?(): unknown

  /**
   * When true the editor component stays mounted while its tab is hidden in an
   * active group, and only visibility events are fired. Used by editor tabs
   * whose in-memory state must survive a tab switch (trusted views).
   */
  get keepAliveWhenInactive(): boolean {
    return false
  }

  /**
   * Opt-in for `keepAliveWhenInactive`: wait until the editor has been active
   * at least once before mounting its component. Prevents restored background
   * tabs from all mounting their heavy subtrees at startup.
   */
  get lazyKeepAliveMount(): boolean {
    return false
  }

  /**
   * Opt-in for `keepAliveWhenInactive`: keep the hidden slot in layout
   * (`visibility: hidden` + `inert`) instead of `display: none`, so the editor
   * keeps its scroll position and observed dimensions across tab switches.
   */
  get preserveLayoutWhenInactive(): boolean {
    return false
  }

  /**
   * Opt-in for `lazyKeepAliveMount`: a hidden slot may be unmounted and lazily
   * remounted under memory pressure. Only return true when the view is showing
   * stable content whose state can be restored and holds no one-shot lifecycle
   * state (e.g. a resume error placeholder).
   */
  get reclaimableWhenHidden(): boolean {
    return false
  }

  /**
   * Visibility hook for `keepAliveWhenInactive` inputs. Called by the editor
   * group when the tab becomes active / inactive; hiding is not a dispose.
   */
  setVisible?(visible: boolean): void

  /**
   * Optional string icon id for the tab. When undefined the tab falls back to a
   * resource-derived file icon. Resolved to a concrete icon component by the
   * renderer, keeping the platform layer free of any icon-library dependency.
   */
  getIconId?(): string | undefined

  /**
   * Optional resource used for the tab's file icon when {@link resource} is a
   * virtual identity (e.g. a read-only snapshot whose real path lives elsewhere).
   * Only consulted for the fallback file icon; `getIconId` still wins.
   */
  getFileIconResource?(): URI | undefined

  /**
   * Absorb newer state from a freshly-constructed input for the same resource.
   * When `openEditor` is called with a duplicate (same `id`) of an already-open
   * input, the existing instance wins and the duplicate is discarded. Inputs
   * whose contents can change between opens (e.g. a diff view) implement this to
   * refresh in place instead of showing stale content. Called before the
   * duplicate is disposed.
   */
  updateFrom?(other: EditorInput): void

  /**
   * Take over live state when an input is moved into a group that already has
   * an input with the same identity. Unlike `updateFrom`, this also protects
   * unsaved state: the default implementation forwards to `updateFrom` and
   * keeps the source's dirty flag. Inputs that share an underlying buffer/model
   * (file and untitled editors) override it to retain that shared resource
   * before the source instance is disposed, so a not-yet-mounted target cannot
   * drop the last model reference (and with it undo history / dirty content).
   *
   * Called before the source input is disposed.
   */
  migrateFrom(other: EditorInput): void {
    this.updateFrom?.(other)
    if (other.isDirty) this.setDirty(true)
  }

  /**
   * Return the input that should take this one's slot after its backing
   * resource(s) were renamed or moved in the file system. `retarget` maps an
   * old URI to its new URI, or returns undefined when the rename does not
   * touch it; return undefined when this input is unaffected. Implementations
   * move their own cached view state using `groupId`.
   *
   * Callers invoke this for every group entry before applying any replacement,
   * so an input shared by several groups can still read its live model.
   */
  rename?(groupId: number, retarget: (resource: URI) => URI | undefined): EditorInput | undefined

  /**
   * Equality by stable identity. Two inputs match when their `id`s are equal.
   * `id` defaults to `resource.toString()`, so file-backed inputs still match by
   * URI — but an input that overrides `id` (e.g. a preview or an image viewer
   * sharing a file's `resource`) keeps a distinct identity and its own tab.
   * Subclasses can override for richer semantics (e.g. side-by-side editors).
   */
  matches(other: EditorInput | IEditorInput): boolean {
    if (this === other) return true
    return this.id === other.id
  }

  private _disposed = false
  override dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._onWillDispose.fire()
    super.dispose()
  }

  get isDisposed(): boolean {
    return this._disposed
  }
}

// -------- IEditorProvider / IEditorRegistry --------

export interface IEditorProvider {
  /** Must match IEditorInput.type for all inputs this provider handles. */
  readonly typeId: string
  /**
   * Serialisable key used to look up the React component in the renderer.
   * The renderer maintains a `editorComponentMap` keyed by this value.
   */
  readonly componentKey: string
  /**
   * Optional hydration hook used by EditorGroupsService.restore() to rebuild
   * EditorInputs from persisted JSON. Returns `null` if the data cannot be
   * deserialized (e.g. resource no longer exists); the restore pipeline skips
   * null entries rather than crashing.
   *
   * The optional `accessor` lets providers reach into DI (e.g. to obtain
   * `IInstantiationService.createInstance`) when constructing inputs that
   * require services.
   */
  deserialize?(data: unknown, accessor?: ServicesAccessor): EditorInput | null
}

export interface IEditorRegistry {
  registerEditorProvider(provider: IEditorProvider): IDisposable
  getProvider(typeId: string): IEditorProvider | undefined
  /**
   * Convenience wrapper around `getProvider(typeId)?.deserialize?.(data, accessor)`.
   * Returns null when no provider is registered or the provider lacks a
   * `deserialize` hook.
   */
  deserialize(typeId: string, data: unknown, accessor?: ServicesAccessor): EditorInput | null
}

class EditorRegistryImpl implements IEditorRegistry {
  private readonly _providers = new Map<string, IEditorProvider>()

  registerEditorProvider(provider: IEditorProvider): IDisposable {
    this._providers.set(provider.typeId, provider)
    return toDisposable(() => this._providers.delete(provider.typeId))
  }

  getProvider(typeId: string): IEditorProvider | undefined {
    return this._providers.get(typeId)
  }

  deserialize(typeId: string, data: unknown, accessor?: ServicesAccessor): EditorInput | null {
    const provider = this._providers.get(typeId)
    if (!provider || !provider.deserialize) return null
    try {
      return provider.deserialize(data, accessor)
    } catch {
      return null
    }
  }
}

export const EditorRegistry: IEditorRegistry = new EditorRegistryImpl()

// -------- IEditorService --------

export interface IOpenEditorServiceOptions {
  /** Activate the editor after opening (default: true). */
  activate?: boolean
  /** Pin the editor (default: true). false opens into the active group's preview slot. */
  pinned?: boolean
  /** Open without moving keyboard focus to the editor (default: false). */
  preserveFocus?: boolean
  /**
   * Reveal an already-opened editor in any editor group instead of opening a
   * second copy in the open-target group.
   *
   * Hint only: explicit group / side-group / new-window opens bypass
   * IEditorService and ignore it. A background open (`activate: false`) never
   * reveals. When omitted, the `workbench.editor.revealIfOpen` setting decides.
   */
  revealIfOpened?: boolean
}

export interface IEditorService {
  readonly _serviceBrand: undefined

  /**
   * Open `input` and return the instance that actually owns the resulting tab.
   * When an input with the same identity is already open in the open-target
   * group, that existing instance wins: it absorbs the duplicate (migrateFrom)
   * and the duplicate is disposed. Callers that reveal/focus after opening MUST
   * use the return value, not `activeEditor` — the latter follows the focused
   * part and may point at another window.
   *
   * With `revealIfOpened` (or the `workbench.editor.revealIfOpen` setting), an
   * instance already open in another group is revealed instead of duplicated.
   */
  openEditor(input: IEditorInput, options?: IOpenEditorServiceOptions): IEditorInput
  closeEditor(id: string): void
  closeAllEditors(): void

  readonly openEditors: IObservable<readonly IEditorInput[]>
  readonly activeEditorId: IObservable<string | undefined>
  /** Derived: the currently active IEditorInput (undefined if none open). */
  readonly activeEditor: IObservable<IEditorInput | undefined>
}

export const IEditorService = createDecorator<IEditorService>('editorService')
