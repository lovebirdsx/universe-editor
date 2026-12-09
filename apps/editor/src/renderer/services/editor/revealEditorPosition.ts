/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shared primitives for revealing a position inside a file editor. Opening a
 *  FileEditorInput does not synchronously mount its Monaco instance, so every
 *  caller that wants to place the cursor waits for FileEditorRegistry to report
 *  the mounted editor, then sets the selection and scrolls it into view. This
 *  module is the single home for that timing dance (previously copy-pasted
 *  across the extension-API command, the Monaco open handler, and the markdown
 *  link opener). Like VSCode's textFileEditor.setInput → applyTextEditorOptions,
 *  the reveal is a continuation of editor readiness — event-driven, never a
 *  fixed-delay poll, so it survives large files whose model takes seconds to
 *  build (a 340K-line index.d.ts used to outlive the old rAF+50ms window and
 *  silently lose the jump).
 *--------------------------------------------------------------------------------------------*/

import {
  DisposableStore,
  EditorInput,
  IEditorGroup,
  IEditorGroupsService,
  IEditorService,
  IUriIdentityService,
  ITextEditorSelection,
  URI,
  toDisposable,
  type Event,
  type IEditorInput,
  type IOpenEditorServiceOptions,
} from '@universe-editor/platform'
import { type monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { FileEditorInput } from './FileEditorInput.js'
import { FileEditorRegistry } from './FileEditorRegistry.js'

/** Find a FileEditorInput for {@link uri} already open in any group. */
export function findExistingFileEditor(
  groups: IEditorGroupsService,
  uriIdentity: IUriIdentityService,
  uri: URI,
): { group: IEditorGroup; editor: FileEditorInput } | undefined {
  for (const group of groups.groups) {
    for (const editor of group.editors) {
      if (editor instanceof FileEditorInput && uriIdentity.isEqual(editor.resource, uri)) {
        return { group, editor }
      }
    }
  }
  return undefined
}

/**
 * Safety net only: the registry event or the input's disposal normally settles
 * the wait; the timeout bounds a mount that never happens (e.g. an editor opened
 * into a group that is never made visible).
 */
const EDITOR_MOUNT_TIMEOUT_MS = 30_000

/**
 * Resolve the Monaco editor for {@link input} once it mounts. Event-driven on
 * FileEditorRegistry.onDidChange — model creation for a huge file may take
 * seconds, so a fixed-delay poll is not an option. Settles `undefined` when the
 * input is disposed (tab closed before mounting), the safety timeout expires, or
 * {@link disposables} is disposed.
 *
 * Pass the owner's {@link disposables} whenever there is one: an editor opened
 * into a group that never becomes visible otherwise keeps the wait (and its
 * listener subscriptions) alive for the full safety window, which the disposable
 * leak gate flags at teardown.
 */
export async function waitForFileEditor(
  input: EditorInput,
  disposables?: DisposableStore,
  groupId?: number,
): Promise<monaco.editor.IStandaloneCodeEditor | undefined> {
  return new Promise((resolve) =>
    whenEditorRegistered(
      input,
      FileEditorRegistry.onDidChange,
      () => FileEditorRegistry.get(input, groupId),
      resolve,
      disposables,
    ),
  )
}

/** Call back in the registration turn, before the mounted editor's deferred view-state work. */
export function whenEditorRegistered<T>(
  input: EditorInput,
  onDidChange: Event<EditorInput>,
  lookup: () => T | undefined,
  onMounted: (editor: T | undefined) => void,
  disposables?: DisposableStore,
): void {
  if (disposables?.isDisposed || input.isDisposed) {
    onMounted(undefined)
    return
  }
  const existing = lookup()
  if (existing !== undefined) {
    onMounted(existing)
    return
  }
  const store = new DisposableStore()
  let settled = false
  const settle = (editor: T | undefined): void => {
    if (settled) return
    settled = true
    disposables?.deleteAndLeak(store)
    store.dispose()
    onMounted(editor)
  }
  // Parent the wait under the owner: if the owner is disposed first, the
  // sentinel settles the wait and releases the subscriptions.
  disposables?.add(store)
  store.add(toDisposable(() => settle(undefined)))
  const timer = setTimeout(() => settle(undefined), EDITOR_MOUNT_TIMEOUT_MS)
  store.add(toDisposable(() => clearTimeout(timer)))
  store.add(
    onDidChange((changed) => {
      if (changed !== input) return
      const editor = lookup()
      if (editor !== undefined) settle(editor)
    }),
  )
  store.add(input.onWillDispose(() => settle(undefined)))
}

/**
 * Widen a 1-based {@link ITextEditorSelection} into a full Monaco range. A
 * single-position selection (a `#L5,1`-style fragment) carries no end fields;
 * `setSelection` rejects that shape, so fill the end from the start.
 */
export function toRevealRange(selection: ITextEditorSelection): monaco.IRange {
  return {
    startLineNumber: selection.startLineNumber,
    startColumn: selection.startColumn,
    endLineNumber: selection.endLineNumber ?? selection.startLineNumber,
    endColumn: selection.endColumn ?? selection.startColumn,
  }
}

/**
 * Place the cursor at {@link selection} and scroll it into view. Focuses the
 * editor unless `options.focus === false` — a Space preview from a list keeps
 * keyboard focus in the originating tree.
 */
export function applyEditorSelection(
  editor: monaco.editor.IStandaloneCodeEditor,
  selection: ITextEditorSelection,
  options?: RevealSelectionOptions,
): void {
  const range = toRevealRange(selection)
  editor.setSelection(range)
  editor.revealRangeInCenterIfOutsideViewport(range)
  if (options?.focus !== false) editor.focus()
}

/** Wait for {@link input}'s editor to mount, then reveal {@link selection}. */
export async function revealSelectionInInput(
  input: EditorInput,
  selection: ITextEditorSelection,
  disposables?: DisposableStore,
  options?: RevealSelectionOptions & { readonly groupId?: number },
): Promise<void> {
  const editor = await waitForFileEditor(input, disposables, options?.groupId)
  if (editor) applyEditorSelection(editor, selection, options)
}

export interface RevealSelectionOptions {
  /** Move keyboard focus into the mounted editor (default true). */
  readonly focus?: boolean
}

export type OpenEditorAndRevealOptions = IOpenEditorServiceOptions & RevealSelectionOptions

/**
 * Open `input` through IEditorService and reveal {@link selection} in the
 * instance that actually owns the tab. openEditor may dedupe to an existing
 * input (e.g. one mounted in an auxiliary window while the main part has focus)
 * and dispose the caller's fresh duplicate; revealing against `activeEditor`
 * would target the wrong file or window.
 *
 * `preserveFocus` (open layer) and `focus` (post-mount DOM focus) are separate
 * concerns: call sites that want the editor not to take focus must set both.
 */
export function openEditorAndReveal(
  editorService: IEditorService,
  input: EditorInput,
  selection: ITextEditorSelection,
  options?: OpenEditorAndRevealOptions,
): IEditorInput {
  const { focus, ...openOptions } = options ?? {}
  const opened = editorService.openEditor(input, openOptions)
  if (opened instanceof EditorInput && !opened.isDisposed) {
    void revealSelectionInInput(
      opened,
      selection,
      undefined,
      focus === undefined ? undefined : { focus },
    )
  }
  return opened
}
