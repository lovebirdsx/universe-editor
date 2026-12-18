import type { EditorInput } from '@universe-editor/platform'
import type { monaco } from './MonacoLoader.js'

export interface EditorActionTarget {
  readonly input: EditorInput
  readonly groupId: number
  readonly editor: monaco.editor.ICodeEditor
  readonly model: monaco.editor.ITextModel
}

export function isEditorActionTarget(value: unknown): value is EditorActionTarget {
  if (typeof value !== 'object' || value === null) return false
  const target = value as Partial<EditorActionTarget>
  return (
    typeof target.groupId === 'number' &&
    typeof target.input === 'object' &&
    target.input !== null &&
    typeof target.editor === 'object' &&
    target.editor !== null &&
    typeof target.editor.trigger === 'function' &&
    typeof target.editor.getModel === 'function' &&
    typeof target.editor.focus === 'function' &&
    typeof target.model === 'object' &&
    target.model !== null &&
    typeof target.model.isDisposed === 'function'
  )
}

export interface EditorActionTargetGroup {
  readonly id: number
  readonly activeEditor: EditorInput | undefined
}

export function isLiveEditorActionTarget(
  target: EditorActionTarget,
  group: EditorActionTargetGroup | undefined,
  resolveEditor: (input: EditorInput, groupId: number) => monaco.editor.ICodeEditor | undefined,
): boolean {
  if (!group || group.id !== target.groupId || group.activeEditor !== target.input) return false
  if (target.model.isDisposed() || target.editor.getModel() !== target.model) return false
  return resolveEditor(target.input, group.id) === target.editor
}
