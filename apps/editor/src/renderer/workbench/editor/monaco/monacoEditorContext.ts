import type { monaco } from './MonacoLoader.js'

interface MonacoServicesAccessor {
  get<T>(id: unknown): T
}

/** CodeEditorWidget scopes its child instantiation service to this pane. */
export function invokeInMonacoEditorContext<T>(
  editor: monaco.editor.ICodeEditor,
  fn: (accessor: MonacoServicesAccessor) => T,
): T {
  const scoped = editor as monaco.editor.ICodeEditor & {
    invokeWithinContext(callback: (accessor: MonacoServicesAccessor) => T): T
  }
  return scoped.invokeWithinContext(fn)
}
