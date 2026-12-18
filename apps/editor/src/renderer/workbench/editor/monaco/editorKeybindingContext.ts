import type {
  EditorInput,
  Event as WorkbenchEvent,
  IContext,
  IContextKeyService,
  IKeybindingContext,
} from '@universe-editor/platform'
import type { monaco } from './MonacoLoader.js'
import { invokeInMonacoEditorContext } from './monacoEditorContext.js'

export const symbolProviderKeys = new Set([
  'editorHasDefinitionProvider',
  'editorHasDeclarationProvider',
  'editorHasTypeDefinitionProvider',
  'editorHasImplementationProvider',
  'editorHasReferenceProvider',
  'editorHasRenameProvider',
  'editorHasDocumentFormattingProvider',
  'editorHasDocumentSelectionFormattingProvider',
])

interface MonacoContext {
  getContext(target: Element): IContext
  getContextKeyValue(key: string): boolean | undefined
  readonly onDidChangeContext: WorkbenchEvent<{ affectsSome(keys: ReadonlySet<string>): boolean }>
}

const panes = new WeakMap<
  Element,
  {
    input: EditorInput
    editor: monaco.editor.ICodeEditor
    groupId: number | undefined
    /** Only Diff panes supply this check. It tests the currently bound model. */
    liveModified?: () => boolean
  }
>()
const contexts = new WeakMap<monaco.editor.ICodeEditor, MonacoContext>()
let contextKeyServiceId: unknown

export async function initializeEditorKeybindingContext(): Promise<void> {
  const { IContextKeyService } =
    await import('monaco-editor/esm/vs/platform/contextkey/common/contextkey.js')
  contextKeyServiceId = IContextKeyService
}

export function getPaneContext(editor: monaco.editor.ICodeEditor): MonacoContext | undefined {
  const cached = contexts.get(editor)
  if (cached) return cached
  if (!contextKeyServiceId || !('invokeWithinContext' in editor)) return undefined
  const context = invokeInMonacoEditorContext(editor, (accessor) =>
    accessor.get<MonacoContext>(contextKeyServiceId),
  )
  contexts.set(editor, context)
  return context
}

export function bindEditorKeybindingContext(
  input: EditorInput,
  editor: monaco.editor.ICodeEditor,
  groupId: number | undefined,
  liveModified?: () => boolean,
): () => void {
  const node = editor.getDomNode?.()
  if (!node) return () => {}
  const mount = { input, editor, groupId, ...(liveModified && { liveModified }) }
  panes.set(node, mount)
  return () => {
    if (panes.get(node) === mount) panes.delete(node)
  }
}

export function getMountedEditorGroupId(editor: monaco.editor.ICodeEditor): number | undefined {
  const node = editor.getDomNode()
  return node ? panes.get(node)?.groupId : undefined
}

/** User keybindings and menu labels resolve the same way on their source DOM node. */
export function getEditorKeybindingContext(
  root: IContextKeyService,
  target: EventTarget | null,
): IKeybindingContext {
  // An event target can belong to an auxiliary document or be a non-element.
  const element = target as Element | null
  const closestEditor = element?.closest?.('.monaco-editor')
  if (!element || !closestEditor) return root
  let node: Element | null = closestEditor
  while (node && !panes.has(node)) node = node.parentElement?.closest('.monaco-editor') ?? null
  const pane = node && panes.get(node)
  if (!pane) return root
  const { editor, input, liveModified } = pane
  const nested = node !== closestEditor
  const textFocus = !nested && editor.hasTextFocus()
  const live = !liveModified || liveModified()
  const native = getPaneContext(editor)?.getContext(element)
  const model = editor.getModel()
  const get = (key: string): unknown => {
    switch (key) {
      case 'fileEditorTextFocus':
        return !liveModified && textFocus
      case 'extensionTextEditorFocus':
        return (input.typeId === 'file' || input.typeId === 'untitled') && textFocus
      case 'editorTextFocus':
        return live && textFocus
      case 'diffEditorTextFocus':
        return !!liveModified && textFocus
      case 'diffEditorHasSymbolNavigation':
        return !!liveModified && live && !nested
      case 'isInDiffEditor':
        return !!liveModified
      case 'isInEmbeddedEditor':
        return nested || native?.getValue(key) === true
      case 'activeEditorId':
        return input.id
      case 'activeEditorTypeId':
        return input.typeId
      case 'activeEditorLanguageId':
      case 'editorLangId':
        return model?.getLanguageId() ?? ''
    }
    if (symbolProviderKeys.has(key) && (!live || nested)) return false
    return native?.getValue(key) ?? root.get(key)
  }
  const context: IContext = { getValue: <T>(key: string) => get(key) as T | undefined }
  return { get, contextMatchesRules: (rules) => rules?.evaluate(context) ?? true }
}
