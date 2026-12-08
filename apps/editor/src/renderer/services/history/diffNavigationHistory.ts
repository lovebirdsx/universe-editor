import type { IEditorGroup, IHistoryEntry, IHistorySelection } from '@universe-editor/platform'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { DiffEditorInput } from '../editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../editor/DiffEditorRegistry.js'

export function toHistorySelection(selection: monaco.IRange | monaco.IPosition): IHistorySelection {
  return 'startLineNumber' in selection
    ? {
        startLine: selection.startLineNumber,
        startColumn: selection.startColumn,
        endLine: selection.endLineNumber ?? selection.startLineNumber,
        endColumn: selection.endColumn ?? selection.startColumn,
      }
    : {
        startLine: selection.lineNumber,
        startColumn: selection.column,
        endLine: selection.lineNumber,
        endColumn: selection.column,
      }
}

export function captureDiffJumpSource(source: monaco.editor.ICodeEditor | null):
  | {
      origin: Omit<IHistoryEntry, 'timestamp'> & { selection: IHistorySelection }
      isCurrent(group: IEditorGroup): boolean
    }
  | undefined {
  if (!source) return undefined
  const registration = DiffEditorRegistry.findByModifiedEditor(source)
  if (!registration) return undefined
  const { input, groupId } = registration
  const model = source.getModel()
  if (!model || !(input instanceof DiffEditorInput) || input.peekModifiedModel() !== model) {
    return undefined
  }
  const selection = source.getSelection()
  const caret = source.getPosition()
  const location = selection ?? caret
  if (!location) return undefined
  const version = model.getVersionId()
  return {
    origin: {
      resource: input.resource,
      typeId: input.typeId,
      editorId: input.id,
      serialized: input.serialize(),
      ...(groupId !== undefined && { groupId }),
      selection: toHistorySelection(location),
    },
    isCurrent(group) {
      const now = source.getSelection()
      const pos = source.getPosition()
      return (
        group.activeEditor === input &&
        DiffEditorRegistry.get(input, group.id)?.getModifiedEditor() === source &&
        source.getModel() === model &&
        input.peekModifiedModel() === model &&
        !model.isDisposed() &&
        model.getVersionId() === version &&
        (selection
          ? !!now && selection.equalsSelection(now)
          : !now && pos?.lineNumber === caret?.lineNumber && pos?.column === caret?.column)
      )
    },
  }
}
