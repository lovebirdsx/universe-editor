import type {
  EditorInput,
  ICommandService,
  IContextKeyService,
  IDisposable,
} from '@universe-editor/platform'
import { isElementLike, isKeyupContextMenuSupplement } from '@universe-editor/workbench-ui'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import {
  computeEditorContextMenuAnchor,
  isEditorContextMenuKey,
} from './editorContextMenuKeyboard.js'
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
): DiffContextMenu {
  let generation = 0
  let disposed = false
  const paneAt = (target: EventTarget | null) => {
    if (!isElementLike(target)) return undefined
    const node = target.closest('.monaco-editor')
    if (!node) return undefined
    return [diff.getOriginalEditor(), diff.getModifiedEditor()].find(
      (pane) => pane.getDomNode() === node,
    )
  }
  const open = (
    editor: monaco.editor.ICodeEditor,
    anchor: { x: number; y: number },
    keyboard: boolean,
  ) => {
    const model = editor.getModel()
    if (disposed || !model || model.isDisposed()) return false
    editor.focus()
    const request = ++generation
    void import('./diffSymbolContextMenu.js').then(({ showDiffSymbolContextMenu }) => {
      if (
        disposed ||
        request !== generation ||
        model.isDisposed() ||
        editor.getModel() !== model ||
        !editor.hasWidgetFocus()
      ) {
        return
      }
      const canNavigate =
        input instanceof DiffEditorInput &&
        editor === diff.getModifiedEditor() &&
        input.peekModifiedModel() === model
      showDiffSymbolContextMenu(
        { input, groupId, editor, model },
        canNavigate,
        anchor,
        keyboard,
        commands,
        context,
      )
    })
    return true
  }
  const openAtCursor = (editor: monaco.editor.ICodeEditor, position?: monaco.IPosition) => {
    if (disposed || !editor.getOption(ns.editor.EditorOption.contextmenu)) return false
    const anchor = computeEditorContextMenuAnchor(editor, ns.editor.ScrollType.Immediate, position)
    if (!anchor) return false
    const view = container.ownerDocument.defaultView
    return open(
      editor,
      { x: anchor.x + (view?.scrollX ?? 0), y: anchor.y + (view?.scrollY ?? 0) },
      true,
    )
  }
  const onMouse = (event: MouseEvent) => {
    const editor = paneAt(event.target)
    if (!editor?.getOption(ns.editor.EditorOption.contextmenu)) return
    if (isKeyupContextMenuSupplement(event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const hit = editor.getTargetAtClientPoint(event.clientX, event.clientY)
    const type = ns.editor.MouseTargetType
    if (
      !hit ||
      (hit.type !== type.CONTENT_TEXT &&
        hit.type !== type.CONTENT_EMPTY &&
        hit.type !== type.TEXTAREA)
    )
      return
    if (hit.type === type.CONTENT_TEXT && 'injectedText' in hit.detail && hit.detail.injectedText)
      return
    const position = hit.position
    if (
      position &&
      !editor.getSelections()?.some((selection) => selection.containsPosition(position))
    ) {
      editor.setPosition(position)
    }
    if (open(editor, { x: event.pageX, y: event.pageY }, false)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || !isEditorContextMenuKey(event)) return
    const editor = paneAt(event.target)
    if (editor?.hasTextFocus() && openAtCursor(editor)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  container.addEventListener('contextmenu', onMouse, true)
  container.addEventListener('keydown', onKey, true)
  return {
    openAtCursor,
    dispose() {
      disposed = true
      container.removeEventListener('contextmenu', onMouse, true)
      container.removeEventListener('keydown', onKey, true)
    },
  }
}
