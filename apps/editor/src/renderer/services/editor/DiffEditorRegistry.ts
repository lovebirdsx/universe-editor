/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  DiffEditorRegistry — tracks the live Monaco diff editor instance backing each
 *  mounted DiffEditorInput. Mirrors FileEditorRegistry; used by diff-navigation
 *  commands that need to call goToDiff() on the editor currently showing a given
 *  input. Split views can mount multiple DiffEditor components for the same input,
 *  so registrations are kept in order and fall back to the previous live instance
 *  when the latest one unmounts. A groupId disambiguates split mounts.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type { DisposableStore, EditorInput, ITextEditorSelection } from '@universe-editor/platform'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { DiffEditorInput } from './DiffEditorInput.js'
import { bindEditorKeybindingContext } from '../../workbench/editor/monaco/editorKeybindingContext.js'

export type RevealModifiedSelection = (
  selection: ITextEditorSelection,
  request: DisposableStore,
) => void

interface Registration {
  unbind: () => void
  editor: monaco.editor.IStandaloneDiffEditor
  groupId: number | undefined
  revealModifiedSelection: RevealModifiedSelection | undefined
  lastFocusedSide: 'original' | 'modified'
}

class DiffEditorRegistryImpl {
  private readonly _map = new Map<EditorInput, Registration[]>()
  private readonly _onDidChange = new Emitter<EditorInput>()
  readonly onDidChange = this._onDidChange.event

  register(
    input: EditorInput,
    editor: monaco.editor.IStandaloneDiffEditor,
    groupId?: number,
    revealModifiedSelection?: RevealModifiedSelection,
  ): void {
    const list = this._map.get(input) ?? []
    const existing = list.findIndex((r) => r.editor === editor)
    if (existing !== -1) list.splice(existing, 1)[0]?.unbind()
    const original = editor.getOriginalEditor?.()
    const modified = editor.getModifiedEditor?.()
    const unbindOriginal =
      original && bindEditorKeybindingContext(input, original, groupId, () => false)
    const unbindModified =
      modified &&
      bindEditorKeybindingContext(input, modified, groupId, () => {
        const model = modified.getModel()
        return (
          !!model &&
          !model.isDisposed() &&
          input instanceof DiffEditorInput &&
          input.peekModifiedModel() === model
        )
      })
    const registration: Registration = {
      editor,
      groupId,
      revealModifiedSelection,
      lastFocusedSide: original?.hasTextFocus?.() ? 'original' : 'modified',
      unbind: () => {
        unbindOriginal?.()
        unbindModified?.()
        originalFocus?.dispose()
        modifiedFocus?.dispose()
      },
    }
    const originalFocus = original?.onDidFocusEditorText?.(() => {
      registration.lastFocusedSide = 'original'
    })
    const modifiedFocus = modified?.onDidFocusEditorText?.(() => {
      registration.lastFocusedSide = 'modified'
    })
    list.push(registration)
    this._map.set(input, list)
    this._onDidChange.fire(input)
  }

  unregister(input: EditorInput, editor: monaco.editor.IStandaloneDiffEditor): void {
    const list = this._map.get(input)
    if (!list) return
    const index = list.findIndex((r) => r.editor === editor)
    if (index === -1) return
    list.splice(index, 1)[0]?.unbind()
    if (list.length === 0) {
      this._map.delete(input)
    }
    this._onDidChange.fire(input)
  }

  get(input: EditorInput, groupId?: number): monaco.editor.IStandaloneDiffEditor | undefined {
    return this._getRegistration(input, groupId)?.editor
  }

  getSymbolNavigationEditor(
    input: DiffEditorInput,
    groupId: number,
  ): monaco.editor.ICodeEditor | undefined {
    const registration = this._getRegistration(input, groupId)
    if (!registration) return undefined
    const modified = registration.editor.getModifiedEditor()
    if (
      registration.editor.getOriginalEditor().hasTextFocus() ||
      (!modified.hasTextFocus() && registration.lastFocusedSide === 'original')
    )
      return undefined
    const model = modified.getModel()
    return model && !model.isDisposed() && model === input.peekModifiedModel()
      ? modified
      : undefined
  }

  getModifiedSelectionRevealer(
    input: EditorInput,
    groupId: number,
  ): RevealModifiedSelection | undefined {
    return this._getRegistration(input, groupId)?.revealModifiedSelection
  }

  findByModifiedEditor(
    source: monaco.editor.ICodeEditor,
  ): { input: EditorInput; groupId: number | undefined } | undefined {
    for (const [input, list] of this._map) {
      for (const { editor, groupId } of list) {
        if (editor.getModifiedEditor() === source) return { input, groupId }
      }
    }
    return undefined
  }

  private _getRegistration(input: EditorInput, groupId?: number): Registration | undefined {
    const list = this._map.get(input)
    if (!list || groupId === undefined) return list?.at(-1)
    for (let i = list.length - 1; i >= 0; i--) {
      const registration = list[i]
      if (registration?.groupId === groupId) return registration
    }
    return undefined
  }

  /** Live diff mounts, optionally restricted to one input. */
  entries(input?: EditorInput): readonly {
    readonly input: EditorInput
    readonly editor: monaco.editor.IStandaloneDiffEditor
    readonly groupId: number | undefined
  }[] {
    const result: {
      input: EditorInput
      editor: monaco.editor.IStandaloneDiffEditor
      groupId: number | undefined
    }[] = []
    for (const key of input ? [input] : this._map.keys()) {
      for (const { editor, groupId } of this._map.get(key) ?? []) {
        result.push({ input: key, editor, groupId })
      }
    }
    return result
  }

  hasModifiedModel(model: monaco.editor.ITextModel): boolean {
    for (const { editor } of this.entries()) {
      if (editor.getModel()?.modified === model) return true
    }
    return false
  }

  _resetForTests(): void {
    this._map.clear()
  }
}

export const DiffEditorRegistry = new DiffEditorRegistryImpl()
