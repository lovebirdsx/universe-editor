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

export type RevealModifiedSelection = (
  selection: ITextEditorSelection,
  request: DisposableStore,
) => void

interface Registration {
  editor: monaco.editor.IStandaloneDiffEditor
  groupId: number | undefined
  revealModifiedSelection: RevealModifiedSelection | undefined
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
    if (existing !== -1) list.splice(existing, 1)
    list.push({ editor, groupId, revealModifiedSelection })
    this._map.set(input, list)
    this._onDidChange.fire(input)
  }

  unregister(input: EditorInput, editor: monaco.editor.IStandaloneDiffEditor): void {
    const list = this._map.get(input)
    if (!list) return
    const index = list.findIndex((r) => r.editor === editor)
    if (index === -1) return
    list.splice(index, 1)
    if (list.length === 0) {
      this._map.delete(input)
    }
    this._onDidChange.fire(input)
  }

  get(input: EditorInput, groupId?: number): monaco.editor.IStandaloneDiffEditor | undefined {
    return this._getRegistration(input, groupId)?.editor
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
