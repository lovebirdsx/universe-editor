/*---------------------------------------------------------------------------------------------
 *  TrustedViewEditorInput — an editor tab backed by a `contributes.trustedViews`
 *  entry with `location: 'editor'`. The component itself is mounted by
 *  TrustedViewEditor / TrustedViewHost; this input only carries identity, state
 *  and the tab label so the tab survives a window restore.
 *
 *  Identity includes the renderer key (`viewId` + key), so two tabs of the same
 *  view with different keys coexist while `openTrustedEditor(..., { key })`
 *  focuses the existing one.
 *--------------------------------------------------------------------------------------------*/

import {
  EditorInput,
  Emitter,
  URI,
  localize,
  type EditorCloseReason,
  type Event,
  type IDialogService,
} from '@universe-editor/platform'
import type {
  TrustedViewCloseReason,
  TrustedViewDisposeReason,
} from '@universe-editor/trusted-view-api'

export interface ITrustedViewEditorInputOptions {
  readonly extensionId: string
  readonly viewId: string
  /** Stable per-tab identity, generated when the opener supplied none. */
  readonly key: string
  readonly title?: string
  readonly state?: unknown
}

interface ISerializedTrustedViewEditor {
  readonly extensionId: string
  readonly viewId: string
  readonly title?: string
  readonly state?: unknown
  readonly key: string
}

export interface ITrustedViewEditorController {
  /** `undefined` when the component registered no save handler. */
  requestSave(): Promise<boolean | undefined>
  requestRevert(): Promise<void>
  /** `undefined` when the component registered no close handler. */
  requestClose(reason: TrustedViewCloseReason): Promise<boolean | undefined>
  setVisible(visible: boolean): void
}

export class TrustedViewEditorInput extends EditorInput {
  static readonly TYPE_ID = 'trustedView'

  readonly extensionId: string
  readonly viewId: string
  readonly key: string
  readonly state: unknown

  private readonly _resource: URI
  private readonly _title: string | undefined
  private _titleOverride: string | undefined
  private _contributionName: string | undefined
  private _controller: ITrustedViewEditorController | undefined
  private _disposeReason: TrustedViewDisposeReason | undefined
  private _visible = true
  private readonly _onDidChangeVisibility = this._register(new Emitter<boolean>())
  readonly onDidChangeVisibility: Event<boolean> = this._onDidChangeVisibility.event

  constructor(options: ITrustedViewEditorInputOptions) {
    super()
    this.extensionId = options.extensionId
    this.viewId = options.viewId
    this.key = options.key
    this.state = options.state
    this._title = options.title
    this._resource = URI.from({
      scheme: 'trusted-view',
      path: `/${options.viewId}`,
      query: `key=${encodeURIComponent(options.key)}`,
    })
  }

  override get typeId(): string {
    return TrustedViewEditorInput.TYPE_ID
  }

  override get resource(): URI {
    return this._resource
  }

  override get id(): string {
    return `trustedView:${this.extensionId}:${this.viewId}:${this.key}`
  }

  override getName(): string {
    return this._titleOverride ?? this._title ?? this._contributionName ?? this.viewId
  }

  /** `ctx.setTitle`: update the tab label (and what gets persisted on restore). */
  setTitle(title: string): void {
    const next = title.trim()
    if (!next || next === this._titleOverride) return
    this._titleOverride = next
    this._onDidChangeLabel.fire()
  }

  /** Use the manifest name until the component (or opener) supplies a title. */
  setContributionName(name: string): void {
    if (name === this._contributionName) return
    const before = this.getName()
    this._contributionName = name
    if (this.getName() !== before) this._onDidChangeLabel.fire()
  }

  /**
   * A trusted view keeps its component (and host session) mounted while the
   * tab is hidden, so hiding cannot be mistaken for closing.
   */
  override get keepAliveWhenInactive(): boolean {
    return true
  }

  get isVisible(): boolean {
    return this._visible
  }

  setVisible(visible: boolean): void {
    if (this._visible === visible) return
    this._visible = visible
    this._controller?.setVisible(visible)
    this._onDidChangeVisibility.fire(visible)
  }

  /** TrustedViewHost attaches its session bridge after the component mounts. */
  attachController(controller: ITrustedViewEditorController): void {
    this._controller = controller
  }

  detachController(controller: ITrustedViewEditorController): void {
    if (this._controller === controller) this._controller = undefined
  }

  /** Pre-set the reason reported to `session.onDidDispose`. */
  markDisposeReason(reason: TrustedViewDisposeReason): void {
    this._disposeReason = reason
  }

  consumeDisposeReason(): TrustedViewDisposeReason | undefined {
    const reason = this._disposeReason
    this._disposeReason = undefined
    return reason
  }

  override async save(): Promise<boolean> {
    // This never clears `isDirty`: the backing document decides when it is
    // clean and reports it through the plugin's `dirty` event → setDirty(false).
    // A failed (false) or absent (undefined) save must leave the tab dirty, so
    // a refused save on a mirror tab can never look like a successful save.
    if (this._controller === undefined) return !this.isDirty
    const saved = await this._controller.requestSave()
    // No handler: a dirty tab cannot claim it saved.
    return saved ?? !this.isDirty
  }

  override async revert(): Promise<void> {
    await this._controller?.requestRevert()
  }

  override async confirmClose(
    dialogService: IDialogService,
    reason: EditorCloseReason = 'user',
  ): Promise<boolean> {
    const trustedReason: TrustedViewCloseReason = reason === 'shutdown' ? 'shutdown' : 'user'
    const allowed = await this._controller?.requestClose(trustedReason)
    if (allowed !== undefined) {
      if (allowed) this.markDisposeReason(reason === 'shutdown' ? 'shutdown' : 'close')
      return allowed
    }
    if (!this.isDirty) return true

    // A trusted view that never registered a close handler has no way to save;
    // keep the default confirmation so the user can still discard or cancel.
    const result = await dialogService.confirm({
      message: localize(
        'dialog.closeEditor.message',
        'Do you want to save the changes you made to {label}?',
        { label: this.label },
      ),
      detail: localize(
        'dialog.closeEditor.detail',
        "Your changes will be lost if you don't save them.",
      ),
      primaryButton: localize('common.save', 'Save'),
      secondaryButton: localize('dialog.closeEditor.dontSave', "Don't Save"),
      cancelButton: localize('common.cancel', 'Cancel'),
      type: 'warning',
    })
    if (result.choice === 'cancel') return false
    if (result.choice === 'primary') return await this.save()
    this.setDirty(false)
    this.markDisposeReason(reason === 'shutdown' ? 'shutdown' : 'close')
    return true
  }

  override serialize(): ISerializedTrustedViewEditor {
    return {
      extensionId: this.extensionId,
      viewId: this.viewId,
      key: this.key,
      ...(this._titleOverride !== undefined ? { title: this._titleOverride } : {}),
      state: this.state,
    }
  }

  static deserialize(data: unknown): TrustedViewEditorInput | null {
    if (typeof data !== 'object' || data === null) return null
    const d = data as Partial<Record<keyof ISerializedTrustedViewEditor, unknown>>
    if (
      typeof d.extensionId !== 'string' ||
      typeof d.viewId !== 'string' ||
      typeof d.key !== 'string' ||
      d.extensionId.length === 0 ||
      d.viewId.length === 0 ||
      d.key.length === 0
    ) {
      return null
    }
    return new TrustedViewEditorInput({
      extensionId: d.extensionId,
      viewId: d.viewId,
      key: d.key,
      ...(typeof d.title === 'string' ? { title: d.title } : {}),
      ...('state' in d ? { state: d.state } : {}),
    })
  }
}
