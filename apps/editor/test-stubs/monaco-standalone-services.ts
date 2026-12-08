/* Happy-dom uses the stub editor registry for focus and constructs the hover
 * guard's placeholder through its stand-in for IInstantiationService.
 */
import { editor } from './monaco-editor.js'

export const StandaloneServices = {
  initialize: (_overrides: unknown): unknown => undefined,
  get: (serviceId: unknown): unknown => {
    if (String(serviceId) === 'codeEditorService') {
      return {
        getFocusedCodeEditor: () => {
          const editors = editor.getEditors()
          return (
            editors.find((ed) => ed.hasTextFocus()) ??
            editors.reverse().find((ed) => ed.hasWidgetFocus()) ??
            null
          )
        },
        registerCodeEditorOpenHandler: () => ({ dispose() {} }),
      }
    }
    return {
      createInstance: (ctor: new (...args: unknown[]) => unknown, ...args: unknown[]) =>
        new ctor(...args),
    }
  },
}
