/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  MarkdownPreviewInput — a virtual EditorInput that renders a markdown file as
 *  formatted HTML. It carries the source `file:` URI; the live text is read from
 *  the shared Monaco model (so the preview tracks unsaved edits) or, when the
 *  source is not open, from disk by the MarkdownPreviewEditor component.
 *
 *  When opened via "Open Preview" (Ctrl+Shift+V), the preview holds a strong
 *  reference to the original FileEditorInput so the Monaco model stays alive
 *  through the toggle cycle (source tab is detached but not disposed). Closing
 *  the preview without switching back disposes the held source input and
 *  releases the model.
 *--------------------------------------------------------------------------------------------*/

import { EditorInput, localize, URI, type UriComponents } from '@universe-editor/platform'
import { basenameOfResource } from '../../workbench/files/resourceInfo.js'
import { MarkdownPreviewViewStateCache } from './MarkdownPreviewViewStateCache.js'
import { focusMarkdownReaderInput } from './markdownReaderFocus.js'
import type { FileEditorInput } from './FileEditorInput.js'

interface ISerializedMarkdownPreview {
  readonly sourceResource: UriComponents
}

export class MarkdownPreviewInput extends EditorInput {
  static readonly TYPE_ID = 'markdown.preview'

  private readonly _sourceUri: URI
  /** Held when the preview was opened in "toggle" mode (source tab replaced). */
  private _sourceInput: FileEditorInput | undefined

  constructor(source: URI | FileEditorInput) {
    super()
    if (source instanceof URI) {
      this._sourceUri = source
    } else {
      this._sourceUri = source.resource as URI
      this._sourceInput = source
      // The held source's dirty flag is mirrored through our `isDirty` getter;
      // forward its event so tab dots and close guards react without remounting.
      this._register(source.onDidChangeDirty(() => this._onDidChangeDirty.fire()))
    }
  }

  override get typeId(): string {
    return MarkdownPreviewInput.TYPE_ID
  }

  override get resource(): URI {
    return URI.from({ scheme: 'markdown-preview', path: this._sourceUri.path })
  }

  /** Unique per source file so the same file never opens two preview tabs. */
  static idFor(source: URI): string {
    return `markdown-preview:${source.toString()}`
  }

  override get id(): string {
    return MarkdownPreviewInput.idFor(this._sourceUri)
  }

  override getName(): string {
    return localize('editor.previewTitle', 'Preview {name}', {
      name: basenameOfResource(this._sourceUri),
    })
  }

  get sourceUri(): URI {
    return this._sourceUri
  }

  /** Returns the held FileEditorInput only when opened in toggle mode. */
  get sourceInput(): FileEditorInput | undefined {
    return this._sourceInput
  }

  /**
   * Move keyboard focus back into the live preview's scroll container (not the
   * editor-group body). The preview is a plain div with no Monaco registration,
   * so `focusEditorInput` would otherwise fall back to focusing the group body —
   * which sits *outside* the preview container and fires its `focusout`, dropping
   * the `markdownPreviewFocused` context key and silently disabling f / Ctrl+F /
   * link hints. Routing focus through the controller keeps that key true, just
   * like the ACP session and terminal editors do via their own focus() hooks.
   */
  override focus(groupId?: number): boolean {
    return focusMarkdownReaderInput(this._sourceUri, groupId)
  }

  /**
   * Take ownership of the held source's lifecycle after it has been detached
   * from its editor group (detachEditor cuts the source's parent chain without
   * disposing it). Rooting it here keeps it off the leak tracker's parentless
   * set and ties its disposal to the preview's.
   */
  adoptSource(): void {
    if (this._sourceInput) this._register(this._sourceInput)
  }

  /**
   * Hands back the held FileEditorInput and clears the internal reference so
   * that dispose() won't touch it. Called by OpenMarkdownSourceAction before
   * re-adding the source to the editor group.
   */
  releaseSource(): FileEditorInput | undefined {
    const input = this._sourceInput
    this._sourceInput = undefined
    if (input) this._store.deleteAndLeak(input)
    return input
  }

  override get isDirty(): boolean {
    return this._sourceInput?.isDirty ?? false
  }

  override async save(): Promise<boolean> {
    return (await this._sourceInput?.save?.()) ?? true
  }

  override serialize(): ISerializedMarkdownPreview {
    return { sourceResource: this._sourceUri.toJSON() }
  }

  override rename(
    groupId: number,
    retarget: (resource: URI) => URI | undefined,
  ): EditorInput | undefined {
    const nextSource = retarget(this._sourceUri)
    if (!nextSource) return undefined

    const movedSource = this._sourceInput?.rename(groupId, retarget)
    const preview = movedSource
      ? new MarkdownPreviewInput(movedSource as FileEditorInput)
      : new MarkdownPreviewInput(nextSource)
    preview.adoptSource()
    MarkdownPreviewViewStateCache.move(this._sourceUri.toString(), nextSource.toString())
    return preview
  }

  static deserialize(data: unknown): MarkdownPreviewInput | null {
    const d = data as ISerializedMarkdownPreview | null
    if (!d || !d.sourceResource) return null
    return new MarkdownPreviewInput(URI.revive(d.sourceResource) as URI)
  }

  override dispose(): void {
    // The held source (when in toggle mode) is registered via adoptSource(), so
    // super.dispose() releases it through the store. releaseSource() detaches it
    // first when toggling back.
    this._sourceInput = undefined
    super.dispose()
  }
}
