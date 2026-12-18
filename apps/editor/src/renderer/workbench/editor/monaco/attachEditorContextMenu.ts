import type { IDisposable } from '@universe-editor/platform'
import {
  isElementLike,
  isKeyupContextMenuSupplement,
  type ListMenuEntry,
} from '@universe-editor/workbench-ui'
import {
  computeEditorContextMenuAnchor,
  isEditorContextMenuKey,
} from './editorContextMenuKeyboard.js'
import type { monaco } from './MonacoLoader.js'

export interface EditorContextMenuState {
  readonly entries: readonly ListMenuEntry[]
  readonly anchor: { readonly x: number; readonly y: number }
  readonly keyboard: boolean
  readonly targetDocument: Document
}

export interface AttachEditorContextMenuOptions {
  readonly container: HTMLElement
  readonly ns: typeof monaco
  readonly editors: () => readonly monaco.editor.ICodeEditor[]
  readonly allow?: (editor: monaco.editor.ICodeEditor) => boolean
  readonly build: (
    editor: monaco.editor.ICodeEditor,
    model: monaco.editor.ITextModel,
  ) => readonly ListMenuEntry[] | Promise<readonly ListMenuEntry[]>
  readonly show: (state: EditorContextMenuState) => void
  readonly close?: () => void
  readonly onError?: (error: unknown) => void
}

export interface EditorContextMenuAttachment extends IDisposable {
  openAtCursor(editor: monaco.editor.ICodeEditor, position?: monaco.IPosition): boolean
}

export async function buildKeepMonacoContextMenuEntries(
  editor: monaco.editor.ICodeEditor,
  model: monaco.editor.ITextModel,
): Promise<readonly ListMenuEntry[]> {
  const { buildMonacoContextMenuEntries } = await import('./monacoContextMenuEntries.js')
  return buildMonacoContextMenuEntries({ editor, model, navigationMode: 'keep' })
}

const documentOpenTokens = new WeakMap<Document, number>()
let nextOpenToken = 0

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

export function attachEditorContextMenu(
  options: AttachEditorContextMenuOptions,
): EditorContextMenuAttachment {
  const { container, ns } = options
  let generation = 0
  let pending: { readonly request: number } | undefined
  let disposed = false

  const report = (error: unknown): void => {
    if (options.onError) options.onError(error)
    else console.error('Failed to build editor context menu entries', error)
  }
  const isAllowed = (editor: monaco.editor.ICodeEditor): boolean => options.allow?.(editor) ?? true
  const paneAt = (target: EventTarget | null) => {
    if (!isElementLike(target)) return undefined
    const node = target.closest('.monaco-editor')
    if (!node) return undefined
    return options.editors().find((pane) => pane.getDomNode() === node)
  }

  const open = (
    editor: monaco.editor.ICodeEditor,
    anchor: { readonly x: number; readonly y: number },
    keyboard: boolean,
  ): boolean => {
    const model = editor.getModel()
    if (disposed || !isAllowed(editor) || !model || model.isDisposed()) return false
    editor.focus()
    const node = editor.getDomNode()
    const targetDocument = node?.ownerDocument ?? container.ownerDocument
    const request = ++generation
    pending = undefined
    const openToken = ++nextOpenToken
    documentOpenTokens.set(targetDocument, openToken)

    const finish = (entries: readonly ListMenuEntry[]): void => {
      if (
        disposed ||
        request !== generation ||
        documentOpenTokens.get(targetDocument) !== openToken ||
        model.isDisposed() ||
        editor.getModel() !== model ||
        !editor.hasWidgetFocus()
      ) {
        return
      }
      if (entries.length === 0) {
        options.close?.()
        return
      }
      options.show({ entries, anchor, keyboard, targetDocument })
    }

    try {
      const built = options.build(editor, model)
      if (isPromiseLike(built)) {
        pending = { request }
        void Promise.resolve(built)
          .then((entries) => {
            if (pending?.request === request) pending = undefined
            finish(entries)
          })
          .catch((error) => {
            if (pending?.request === request) pending = undefined
            report(error)
          })
      } else {
        finish(built)
      }
    } catch (error) {
      report(error)
      return false
    }
    return true
  }

  const openAtCursor = (
    editor: monaco.editor.ICodeEditor,
    position?: monaco.IPosition,
  ): boolean => {
    if (disposed || !isAllowed(editor)) return false
    if (!editor.getOption(ns.editor.EditorOption.contextmenu)) return false
    const anchor = computeEditorContextMenuAnchor(editor, ns.editor.ScrollType.Immediate, position)
    if (!anchor) return false
    return open(editor, anchor, true)
  }

  const onMouse = (event: MouseEvent): void => {
    const editor = paneAt(event.target)
    if (!editor || !isAllowed(editor)) return
    if (isKeyupContextMenuSupplement(event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!editor.getOption(ns.editor.EditorOption.contextmenu)) return
    const hit = editor.getTargetAtClientPoint(event.clientX, event.clientY)
    const type = ns.editor.MouseTargetType
    if (
      !hit ||
      (hit.type !== type.CONTENT_TEXT &&
        hit.type !== type.CONTENT_EMPTY &&
        hit.type !== type.TEXTAREA)
    ) {
      return
    }
    if (hit.type === type.CONTENT_TEXT && 'injectedText' in hit.detail && hit.detail.injectedText) {
      return
    }
    const position = hit.position
    if (
      position &&
      !editor.getSelections()?.some((selection) => selection.containsPosition(position))
    ) {
      editor.setPosition(position)
    }
    if (open(editor, { x: event.clientX, y: event.clientY }, false)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || event.key === 'Esc') {
      if (pending === undefined) return
      generation++
      pending = undefined
      options.close?.()
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!isEditorContextMenuKey(event)) return
    const editor = paneAt(event.target)
    if (!editor?.hasTextFocus()) return
    if (event.repeat) {
      if (editor.getOption(ns.editor.EditorOption.contextmenu)) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    if (openAtCursor(editor)) {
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
      generation++
      pending = undefined
      container.removeEventListener('contextmenu', onMouse, true)
      container.removeEventListener('keydown', onKey, true)
    },
  }
}
