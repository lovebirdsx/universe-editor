import type {
  EditorInput,
  ICommandService,
  IContextKeyService,
  IDisposable,
} from '@universe-editor/platform'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import { attachEditorContextMenu, type EditorContextMenuState } from './attachEditorContextMenu.js'
import type { monaco } from './MonacoLoader.js'

interface DiffContextMenu extends IDisposable {
  openAtCursor(editor: monaco.editor.ICodeEditor, position?: monaco.IPosition): boolean
}

export function attachDiffContextMenu(
  container: HTMLElement,
  diff: monaco.editor.IStandaloneDiffEditor,
  input: EditorInput,
  groupId: number,
  ns: typeof monaco,
  commands: ICommandService,
  context: IContextKeyService,
  onOpen: (state: EditorContextMenuState | null) => void,
): DiffContextMenu {
  const attachment = attachEditorContextMenu({
    container,
    ns,
    editors: () => [diff.getOriginalEditor(), diff.getModifiedEditor()],
    build: async (editor, model) => {
      const { buildMonacoContextMenuEntries } = await import('./monacoContextMenuEntries.js')
      const canNavigate =
        input instanceof DiffEditorInput &&
        editor === diff.getModifiedEditor() &&
        input.peekModifiedModel() === model
      return buildMonacoContextMenuEntries({
        editor,
        model,
        navigationMode: canNavigate ? 'adapt' : 'strip',
        commands,
        contextKeyService: context,
        ...(canNavigate ? { target: { input, groupId, editor, model } } : {}),
      })
    },
    show: (state) => onOpen(state),
    close: () => onOpen(null),
  })
  return {
    openAtCursor: (editor, position) => attachment.openAtCursor(editor, position),
    dispose() {
      attachment.dispose()
      onOpen(null)
    },
  }
}
