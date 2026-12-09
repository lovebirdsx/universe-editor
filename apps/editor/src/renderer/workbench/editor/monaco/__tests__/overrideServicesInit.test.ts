/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Regression: Monaco's StandaloneServices apply override services only on first
 *  init, and the first StandaloneServices.get() silently inits with an empty
 *  override set. loadMonaco() calls createModel (resolves standalone services)
 *  during boot, so unless we explicitly initialize with our overrides FIRST, the
 *  references peek tree falls back to the default ITextModelService and throws
 *  "Model not found" for files the user hasn't opened.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { editor } from 'monaco-editor'

const rec = vi.hoisted(() => {
  const order: string[] = []
  const state: { initOverrides?: Record<string, unknown> } = {}
  const focusedEditor = vi.fn<() => editor.ICodeEditor | null>().mockReturnValue(null)
  return {
    order,
    state,
    focusedEditor,
    reset() {
      order.length = 0
      delete state.initOverrides
      focusedEditor.mockReset().mockReturnValue(null)
    },
  }
})

vi.mock('monaco-editor', () => {
  const editor = {
    setTheme: () => rec.order.push('setTheme'),
    createModel: () => {
      rec.order.push('createModel')
      return { dispose: () => {} }
    },
    getModel: () => null,
    addKeybindingRule: () => {},
    defineTheme: () => {},
    create: () => ({}),
  }
  const makeDefaults = () => ({
    diagnosticsOptions: {},
    modeConfiguration: {},
    options: {},
    setDiagnosticsOptions: () => {},
    setModeConfiguration: () => {},
    setOptions: () => {},
  })
  const languages = {
    register: () => {},
    setMonarchTokensProvider: () => ({ dispose: () => {} }),
    registerTokensProviderFactory: () => ({ dispose: () => {} }),
    onLanguage: () => ({ dispose: () => {} }),
  }
  const json = { jsonDefaults: makeDefaults() }
  const typescript = { typescriptDefaults: makeDefaults(), javascriptDefaults: makeDefaults() }
  const css = {
    cssDefaults: makeDefaults(),
    lessDefaults: makeDefaults(),
    scssDefaults: makeDefaults(),
  }
  const html = {
    htmlDefaults: makeDefaults(),
    handlebarDefaults: makeDefaults(),
    razorDefaults: makeDefaults(),
  }
  return { editor, languages, json, typescript, css, html }
})

vi.mock('monaco-editor/esm/vs/editor/editor.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/json/json.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/typescript/ts.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/css/css.worker?worker', () => ({ default: class {} }))
vi.mock('monaco-editor/esm/vs/language/html/html.worker?worker', () => ({ default: class {} }))

vi.mock('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js', () => ({
  StandaloneServices: {
    initialize: (overrides: Record<string, unknown>) => {
      rec.order.push('initialize')
      rec.state.initOverrides = overrides
    },
    // The hover guard resolves the root IInstantiationService right after
    // initialize; a no-op createInstance keeps this ordering test focused.
    get: (id: unknown) => {
      if (String(id) === 'codeEditorService') {
        rec.order.push('resolveCodeEditorService')
        return { getFocusedCodeEditor: rec.focusedEditor }
      }
      return { createInstance: () => ({ dispose: () => {} }) }
    },
  },
}))

// Keep boot side-effects quiet so the test exercises only the init ordering.
vi.mock('../monacoActionsBridge.js', () => ({ bridgeAllMonacoActions: () => Promise.resolve() }))
vi.mock('../monacoNlsBootstrap.js', () => ({ applyMonacoNls: () => {} }))

beforeEach(() => {
  // The renderer setup pre-warms the loader. Each test drives its own first initialization.
  vi.resetModules()
  rec.reset()
})

describe('MonacoLoader override-services initialization', () => {
  it('initializes StandaloneServices with our overrides before any service is resolved', async () => {
    const { MonacoLoader } = await import('../MonacoLoader.js')
    const bulk = { __bulk: true }
    const text = { __text: true }
    MonacoLoader.setBulkEditService(bulk)
    MonacoLoader.setTextModelService(text)

    await MonacoLoader.ensureInitialized()

    // initialize must run, and run before the first createModel which would
    // otherwise silently init with an empty override set. (setTheme no longer
    // runs here — the global theme is owned by the Monaco theme bridge.)
    expect(rec.order[0]).toBe('initialize')
    expect(rec.order).toContain('createModel')
    expect(rec.order.indexOf('initialize')).toBeLessThan(rec.order.indexOf('createModel'))

    // and it must carry our overrides, keyed by the service-id strings Monaco's
    // decorators were created with.
    expect(rec.state.initOverrides?.['textModelService']).toBe(text)
    expect(rec.state.initOverrides?.['IWorkspaceEditService']).toBe(bulk)

    // The ILayoutService override ships built-in (see monacoWorkbenchLayoutService):
    // without it standalone monaco mounts hovers inside the active editor's
    // overflow:hidden container and find-widget tooltips get clipped.
    const { monacoWorkbenchLayoutService } = await import('../monacoWorkbenchLayoutService.js')
    expect(rec.state.initOverrides?.['layoutService']).toBe(monacoWorkbenchLayoutService)

    // StandaloneCodeEditor checks instanceof when supplying the active editor to a command.
    const { StandaloneCodeEditorService } =
      await import('monaco-editor/esm/vs/editor/standalone/browser/standaloneCodeEditorService.js')
    const { workbenchCodeEditorService } = await import('../monacoWorkbenchCodeEditorService.js')
    expect(rec.state.initOverrides?.['codeEditorService']).toBe(workbenchCodeEditorService)
    expect(workbenchCodeEditorService.ctor.prototype).toBeInstanceOf(StandaloneCodeEditorService)
  })

  it('returns null for a cancelled workbench open without falling through to the source editor', async () => {
    const { workbenchCodeEditorService } = await import('../monacoWorkbenchCodeEditorService.js')
    const { CancelledCodeEditorOpen } = await import('../monacoErrorRouting.js')
    const service = new workbenchCodeEditorService.ctor({ createKey: () => ({}) }, {})
    const getModel = vi.fn()
    const source = { getModel } as unknown as editor.ICodeEditor
    const input = { resource: { toString: () => 'file:///a.ts' } } as Parameters<
      typeof service.openCodeEditor
    >[0]
    const cancel = service.registerCodeEditorOpenHandler(async () => {
      throw new CancelledCodeEditorOpen()
    })
    try {
      await expect(service.openCodeEditor(input, source, true)).resolves.toBeNull()
      expect(getModel).not.toHaveBeenCalled()
    } finally {
      cancel.dispose()
      service.dispose()
    }
  })

  it('reads current focus on demand without starting Monaco or caching an editor', async () => {
    const { MonacoLoader } = await import('../MonacoLoader.js')
    expect(MonacoLoader.getFocusedCodeEditor()).toBeUndefined()
    expect(rec.order).toEqual([])
    await MonacoLoader.ensureInitialized()
    expect(rec.order).not.toContain('resolveCodeEditorService')
    const focused = { getId: () => 'focused' } as editor.ICodeEditor
    rec.focusedEditor.mockReturnValueOnce(focused)
    expect(MonacoLoader.getFocusedCodeEditor()).toBe(focused)
    expect(MonacoLoader.getFocusedCodeEditor()).toBeUndefined()
  })

  it('resolves text and widget focus in the document receiving input', async () => {
    const { workbenchCodeEditorService } = await import('../monacoWorkbenchCodeEditorService.js')
    const { registerMonacoWindow } =
      await import('../../../../services/windows/monacoWindowRegistration.js')
    const service = new workbenchCodeEditorService.ctor({ createKey: () => ({}) }, {})
    const frame = document.body.appendChild(document.createElement('iframe'))
    const auxiliary = frame.contentWindow!
    const registered = await registerMonacoWindow(auxiliary)
    const mainInput = document.body.appendChild(document.createElement('input'))
    try {
      // Electron can report hasFocus on both documents after switching windows.
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      vi.spyOn(auxiliary.document, 'hasFocus').mockReturnValue(true)
      const makeEditor = (doc: Document, textFocus: boolean): editor.ICodeEditor =>
        ({
          getDomNode: () => doc.body,
          hasTextFocus: () => textFocus,
          hasWidgetFocus: () => true,
        }) as editor.ICodeEditor
      const main = makeEditor(document, true)
      const widget = makeEditor(auxiliary.document, false)
      const nestedWidget = makeEditor(auxiliary.document, false)
      const text = makeEditor(auxiliary.document, true)
      const editors = vi.spyOn(service, 'listCodeEditors').mockReturnValue([main, widget, text])
      const auxInput = auxiliary.document.body.appendChild(
        auxiliary.document.createElement('input'),
      )
      const { getActiveDocument } = await import('monaco-editor/esm/vs/base/browser/dom.js')
      let documentAtFocus: Document | undefined
      auxInput.addEventListener('focus', () => {
        documentAtFocus = getActiveDocument()
      })
      mainInput.focus()
      auxInput.focus()
      expect(documentAtFocus === auxiliary.document).toBe(true)
      expect(service.getFocusedCodeEditor()).toBe(text)
      editors.mockReturnValue([main, widget, nestedWidget])
      expect(service.getFocusedCodeEditor()).toBe(nestedWidget)
      editors.mockReturnValue([main])
      expect(service.getFocusedCodeEditor()).toBeNull()

      // 两边都保留 activeElement；再次点击原输入框不会产生 focusin。
      mainInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      expect(service.getFocusedCodeEditor()).toBe(main)
      auxInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      expect(service.getFocusedCodeEditor()).toBeNull()
    } finally {
      mainInput.remove()
      vi.restoreAllMocks()
      registered.dispose()
      frame.remove()
      service.dispose()
    }
  })
})
