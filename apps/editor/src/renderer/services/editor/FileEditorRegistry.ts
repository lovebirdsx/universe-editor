/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  FileEditorRegistry — tracks the live Monaco editor instance backing each
 *  mounted EditorInput. Used by status-bar / command contributions that
 *  need to read cursor position or language from the editor currently showing
 *  a given input. Split views can mount multiple FileEditor components for the
 *  same input, so registrations are kept in order and fall back to the previous
 *  live instance when the latest one unmounts. When the caller knows which
 *  group it wants (e.g. focusing a specific group's editor), it can pass a
 *  groupId to disambiguate split mounts.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type { EditorInput } from '@universe-editor/platform'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { bindEditorKeybindingContext } from '../../workbench/editor/monaco/editorKeybindingContext.js'

interface Registration {
  unbind: () => void
  editor: monaco.editor.IStandaloneCodeEditor
  groupId: number | undefined
}

class FileEditorRegistryImpl {
  private readonly _map = new Map<EditorInput, Registration[]>()
  private readonly _onDidChange = new Emitter<EditorInput>()
  readonly onDidChange = this._onDidChange.event

  register(
    input: EditorInput,
    editor: monaco.editor.IStandaloneCodeEditor,
    groupId?: number,
  ): void {
    const list = this._map.get(input) ?? []
    const existing = list.findIndex((r) => r.editor === editor)
    if (existing !== -1) list.splice(existing, 1)[0]?.unbind()
    list.push({ editor, groupId, unbind: bindEditorKeybindingContext(input, editor, groupId) })
    this._map.set(input, list)
    this._onDidChange.fire(input)
  }

  unregister(input: EditorInput, editor: monaco.editor.IStandaloneCodeEditor): void {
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

  get(input: EditorInput, groupId?: number): monaco.editor.IStandaloneCodeEditor | undefined {
    const list = this._map.get(input)
    if (!list || list.length === 0) return undefined
    if (groupId !== undefined) {
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i]
        if (r && r.groupId === groupId) return r.editor
      }
      return undefined
    }
    return list[list.length - 1]?.editor
  }

  /**
   * Which group mounted this exact editor instance. History recording uses it
   * to pin a cursor position to the window it was taken in; the same URI can be
   * open in several groups (split / auxiliary window). Returns the last defined
   * registration so a preview-replace's transient duplicate cannot read as
   * ungrouped.
   */
  groupOf(editor: monaco.editor.IStandaloneCodeEditor): number | undefined {
    let groupId: number | undefined
    for (const list of this._map.values()) {
      for (const registration of list) {
        if (registration.editor === editor && registration.groupId !== undefined) {
          groupId = registration.groupId
        }
      }
    }
    return groupId
  }

  /** Every live editor mount, in registration order; flash labels use this for cross-split picks. */
  entries(): readonly {
    readonly input: EditorInput
    readonly editor: monaco.editor.IStandaloneCodeEditor
    readonly groupId: number | undefined
  }[] {
    const result: {
      input: EditorInput
      editor: monaco.editor.IStandaloneCodeEditor
      groupId: number | undefined
    }[] = []
    for (const [input, list] of this._map) {
      for (const registration of list) {
        result.push({ input, editor: registration.editor, groupId: registration.groupId })
      }
    }
    return result
  }

  _resetForTests(): void {
    this._map.clear()
  }
}

export const FileEditorRegistry = new FileEditorRegistryImpl()
