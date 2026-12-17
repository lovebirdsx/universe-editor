/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for FocusContextKeyContribution — DOM-derived focus keys.
 *
 *  Every key here answers "where is DOM focus right now", and has to answer it
 *  in the same task the focus move happened in. The per-part booleans used to be
 *  book-kept through IFocusTrackerService, whose setTimeout(0) settle can leave
 *  `editorAreaFocus` on the wrong side of a move — and a stale `false` there
 *  silently disables everything gated on it (the Alt+<n> session config-bar
 *  chords, Ctrl+F, the pane-resize chords) until some unrelated focus move
 *  happens to fix it.
 *
 *  Which is why this suite drives real DOM focus and real Parts instead of
 *  settling a stub tracker: a stub that reports whatever the test tells it to
 *  cannot catch a lag, and a lag is the only failure mode that matters here.
 *---------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Window } from 'happy-dom'
import {
  ContextKeyService,
  Emitter,
  InstantiationService,
  observableValue,
  Part,
  PartId,
  ServiceCollection,
  IContextKeyService,
  ILayoutService,
  type ILayoutService as ILayoutServiceType,
  type IPart,
} from '@universe-editor/platform'
import { FocusContextKeyContribution } from '../FocusContextKeyContribution.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../services/windows/workbenchDocuments.js'

class TestPart extends Part {}

interface LayoutHarness {
  readonly layout: ILayoutServiceType
  readonly setPanelVisible: (next: boolean) => void
}

function makeLayout(panelVisible = true): LayoutHarness {
  const visible = observableValue<Readonly<Record<PartId, boolean>>>('test.visible', {
    [PartId.ActivityBar]: true,
    [PartId.SideBar]: true,
    [PartId.SecondarySideBar]: false,
    [PartId.EditorArea]: true,
    [PartId.Panel]: panelVisible,
    [PartId.StatusBar]: true,
  })
  const parts = new Map<PartId, IPart>()
  const onDidRegisterPart = new Emitter<IPart>()
  const layout = {
    _serviceBrand: undefined,
    visible,
    getVisible: (part: PartId) => visible.get()[part],
    getParts: () => [...parts.values()],
    getPart: (id: PartId) => parts.get(id),
    registerPart: (part: IPart) => {
      parts.set(part.id, part)
      onDidRegisterPart.fire(part)
      return {
        dispose: () => {
          if (parts.get(part.id) === part) parts.delete(part.id)
        },
      }
    },
    onDidRegisterPart: onDidRegisterPart.event,
  } as unknown as ILayoutServiceType
  return {
    layout,
    setPanelVisible: (next) => visible.set({ ...visible.get(), [PartId.Panel]: next }, undefined),
  }
}

function makeContribution(layout: ILayoutServiceType) {
  const context = new ContextKeyService()
  const services = new ServiceCollection()
  services.set(IContextKeyService, context)
  services.set(ILayoutService, layout)
  const inst = new InstantiationService(services)
  return { contribution: inst.createInstance(FocusContextKeyContribution), context }
}

/** Mount `el` as `part`'s container, the way usePartContainer does at runtime. */
function mountPart(part: Part, el: HTMLElement): void {
  document.body.appendChild(el)
  ;(part as unknown as { _attachContainer(e: HTMLElement): void })._attachContainer(el)
}

/** A Part root wrapping `inner`, carrying the testid the e2e selectors look for. */
function partRoot(testId: string, ...inner: HTMLElement[]): HTMLElement {
  const root = document.createElement('div')
  root.setAttribute('data-testid', testId)
  for (const el of inner) root.appendChild(el)
  return root
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('FocusContextKeyContribution — per-part keys', () => {
  it('flips editorAreaFocus in the same task, under a view that owns its own testid', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.EditorArea, 'editor', layout)

    // The ACP prompt form carries its own testid. Harmless now, but it is the
    // shape that used to shadow the Part for `focusedPart` — the old lookup
    // stopped at the nearest data-testid and left the key empty for the whole
    // session input.
    const prompt = document.createElement('form')
    prompt.setAttribute('data-testid', 'acp-prompt')
    const trigger = document.createElement('button')
    prompt.appendChild(trigger)
    mountPart(part, partRoot('part-editorArea', prompt))

    expect(context.get('editorAreaFocus')).toBe(false)

    trigger.focus()

    // No await anywhere below this line: a keybinding resolved in the same task
    // as the click that moved focus has to read the new value. Every other test
    // in this file would still pass if this one were deferred by a macrotask.
    expect(context.get('editorAreaFocus')).toBe(true)
    expect(context.get('focusedPart')).toBe('editorArea')

    contribution.dispose()
  })

  it('derives focusedView and reports focusedPart as the camelCase PartId', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.SideBar, 'sidebar', layout)

    // Parts spell their testid all-lowercase while PartId is camelCase.
    const view = document.createElement('div')
    view.setAttribute('data-view-id', 'workbench.view.explorer.tree')
    const item = document.createElement('button')
    view.appendChild(item)
    mountPart(part, partRoot('part-sidebar', view))

    item.focus()
    expect(context.get('focusedPart')).toBe('sideBar')
    expect(context.get('focusedView')).toBe('workbench.view.explorer.tree')

    contribution.dispose()
  })

  it('derives focusedViewPane from the pane root, so the header counts too', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.SideBar, 'sidebar', layout)

    // ViewPane marks the whole section with data-view-pane; ViewBody marks only
    // the content below the header with data-view-id. The resize chord reads the
    // former — a focus on the collapse chevron or a toolbar button is still
    // "this view" for sizing — while `focusedView` must stay body-only, since
    // several views gate their keybindings on it.
    const pane = document.createElement('section')
    pane.setAttribute('data-view-pane', 'workbench.view.scm.commitChanges')
    const chevron = document.createElement('button')
    pane.appendChild(chevron)
    const body = document.createElement('div')
    body.setAttribute('data-view-id', 'workbench.view.scm.commitChanges')
    const input = document.createElement('input')
    body.appendChild(input)
    pane.appendChild(body)
    mountPart(part, partRoot('part-sidebar', pane))

    chevron.focus()
    expect(context.get('focusedViewPane')).toBe('workbench.view.scm.commitChanges')
    expect(context.get('focusedView')).toBe('')

    input.focus()
    expect(context.get('focusedViewPane')).toBe('workbench.view.scm.commitChanges')
    expect(context.get('focusedView')).toBe('workbench.view.scm.commitChanges')

    contribution.dispose()
  })

  it('leaves focusedViewPane empty for a tiled view (the Panel renders no ViewPane)', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.Panel, 'panel', layout)

    const view = document.createElement('div')
    view.setAttribute('data-view-id', 'workbench.view.terminal')
    const item = document.createElement('button')
    view.appendChild(item)
    mountPart(part, partRoot('part-panel', view))

    item.focus()
    expect(context.get('focusedView')).toBe('workbench.view.terminal')
    // The panel's views share one rectangle, so none of them owns a pane size:
    // the vertical chord must keep resizing the panel itself.
    expect(context.get('focusedViewPane')).toBe('')

    contribution.dispose()
  })

  it('ignores a part-* subtree whose Part is not registered', () => {
    // focusedPart is read off the same loop as the booleans — "whichever
    // xxxFocus is true" — so a Part-shaped element the layout never registered
    // cannot claim it. Reading the node's ancestors instead (the old
    // closestPartId lookup) would resolve here and the two could disagree.
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const trigger = document.createElement('button')
    document.body.appendChild(partRoot('part-editorArea', trigger))

    trigger.focus()

    expect(context.get('editorAreaFocus')).toBe(false)
    expect(context.get('focusedPart')).toBe('')

    contribution.dispose()
  })

  it('clears every key when focus lands outside the Part tree', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.EditorArea, 'editor', layout)
    const trigger = document.createElement('button')
    mountPart(part, partRoot('part-editorArea', trigger))

    trigger.focus()
    expect(context.get('editorAreaFocus')).toBe(true)

    const floating = document.createElement('button')
    document.body.appendChild(floating)
    floating.focus()

    expect(context.get('editorAreaFocus')).toBe(false)
    expect(context.get('focusedPart')).toBe('')
    expect(context.get('focusedView')).toBe('')

    contribution.dispose()
  })

  it('keeps the key for a Part whose container cannot take DOM focus', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.EditorArea, 'editor', layout)

    // The editor-area / activity-bar / status-bar roots carry no tabIndex, so
    // Part.focus() cannot move DOM focus into them — modelled with a disabled
    // button, which neither happy-dom nor Chromium will focus. Those paths (F6,
    // the bootstrap focus restore, LayoutService's focusPart fallback) still
    // announce focus through onDidFocus, and that intent is all they have.
    const unfocusable = document.createElement('button')
    unfocusable.disabled = true
    mountPart(part, unfocusable)

    part.focus()

    expect(part.isFocused()).toBe(false)
    expect(context.get('editorAreaFocus')).toBe(true)

    contribution.dispose()
  })

  it('never reports a background document Part as focused', () => {
    // 用户在辅助窗口输入时 Ctrl+Shift+E 读到 sideBarFocus：主文档失去 OS 焦点
    // 后仍保留 activeElement，Explorer Part 看似聚焦，命令于是把侧栏收起。
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.SideBar, 'sidebar', layout)
    const trigger = document.createElement('button')
    mountPart(part, partRoot('part-sidebar', trigger))
    trigger.focus()
    expect(context.get('sideBarFocus')).toBe(true)

    const win = new Window()
    const auxDoc = win.document
    const mainRegistration = registerWorkbenchDocument(document)
    const registration = registerWorkbenchDocument(auxDoc as unknown as Document)
    try {
      const auxButton = auxDoc.createElement('button')
      auxDoc.body.appendChild(auxButton)
      auxButton.focus()
      setActiveWorkbenchDocument(auxDoc as unknown as Document)
      auxDoc.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }))

      expect(context.get('sideBarFocus')).toBe(false)
      expect(context.get('focusedPart')).toBe('')

      setActiveWorkbenchDocument(document)
      // 必须在主文档上真正移动焦点才能重新触发 focusin；陈旧 activeElement 仍是侧栏按钮。
      const outside = document.createElement('button')
      document.body.appendChild(outside)
      outside.focus()
      trigger.focus()
      expect(context.get('sideBarFocus')).toBe(true)
    } finally {
      setActiveWorkbenchDocument(document)
      registration.dispose()
      mainRegistration.dispose()
      contribution.dispose()
    }
  })

  it('ignores Part.onDidFocus intent from a background document', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.SideBar, 'sidebar', layout)
    const trigger = document.createElement('button')
    mountPart(part, partRoot('part-sidebar', trigger))
    trigger.focus()
    expect(context.get('sideBarFocus')).toBe(true)

    const win = new Window()
    const auxDoc = win.document
    const mainRegistration = registerWorkbenchDocument(document)
    const registration = registerWorkbenchDocument(auxDoc as unknown as Document)
    try {
      const auxButton = auxDoc.createElement('button')
      auxDoc.body.appendChild(auxButton)
      auxButton.focus()
      setActiveWorkbenchDocument(auxDoc as unknown as Document)
      expect(context.get('sideBarFocus')).toBe(false)

      // space+e focuses the main Explorer programmatically while the auxiliary
      // window still receives keys. Neither the tracker bridge nor Part.focus()
      // may write the global focus key for the background document.
      ;(part as unknown as { _notifyFocusChange(focused: boolean): void })._notifyFocusChange(true)
      expect(context.get('sideBarFocus')).toBe(false)
      part.focus()
      expect(context.get('sideBarFocus')).toBe(false)
    } finally {
      setActiveWorkbenchDocument(document)
      registration.dispose()
      mainRegistration.dispose()
      contribution.dispose()
    }
  })

  it('re-derives focused keys on active document changes without a focus event', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.SideBar, 'sidebar', layout)
    const trigger = document.createElement('button')
    mountPart(part, partRoot('part-sidebar', trigger))
    trigger.focus()
    expect(context.get('sideBarFocus')).toBe(true)

    const win = new Window()
    const auxDoc = win.document
    const mainRegistration = registerWorkbenchDocument(document)
    const registration = registerWorkbenchDocument(auxDoc as unknown as Document)
    try {
      const auxButton = auxDoc.createElement('button')
      auxDoc.body.appendChild(auxButton)
      auxButton.focus()
      // No focusin dispatch: the active-document event alone must reconcile.
      setActiveWorkbenchDocument(auxDoc as unknown as Document)
      expect(context.get('sideBarFocus')).toBe(false)
      expect(context.get('focusedPart')).toBe('')

      setActiveWorkbenchDocument(document)
      // The main document kept its stale activeElement; the sidebar owns it again.
      expect(context.get('sideBarFocus')).toBe(true)
      expect(context.get('focusedPart')).toBe('sideBar')
    } finally {
      setActiveWorkbenchDocument(document)
      registration.dispose()
      mainRegistration.dispose()
      contribution.dispose()
    }
  })

  it('derives acpPromptInputFocused from the active document prompt Monaco', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const part = new TestPart(PartId.EditorArea, 'editor', layout)
    const prompt = document.createElement('form')
    prompt.setAttribute('data-testid', 'acp-prompt')
    const editor = document.createElement('div')
    editor.className = 'monaco-editor'
    const input = document.createElement('textarea')
    editor.appendChild(input)
    prompt.appendChild(editor)
    mountPart(part, partRoot('part-editorArea', prompt))

    input.focus()
    expect(context.get('acpPromptInputFocused')).toBe(true)

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    expect(context.get('acpPromptInputFocused')).toBe(false)

    input.focus()
    const win = new Window()
    const auxDoc = win.document
    const mainRegistration = registerWorkbenchDocument(document)
    const registration = registerWorkbenchDocument(auxDoc as unknown as Document)
    try {
      const auxButton = auxDoc.createElement('button')
      auxDoc.body.appendChild(auxButton)
      auxButton.focus()
      setActiveWorkbenchDocument(auxDoc as unknown as Document)
      expect(context.get('acpPromptInputFocused')).toBe(false)

      setActiveWorkbenchDocument(document)
      expect(context.get('acpPromptInputFocused')).toBe(true)
    } finally {
      setActiveWorkbenchDocument(document)
      registration.dispose()
      mainRegistration.dispose()
      contribution.dispose()
    }
  })

  it('derives editorAreaFocus and focusedPart from an auxiliary editor-area root', () => {
    // 辅助窗口只渲染编辑区，这个编辑区没有注册成主窗口的 Part，因此不能走
    // getPart/isFocused；按活动 document 里的 part-* 根标记正向识别。
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)
    const win = new Window()
    const auxDoc = win.document
    const mainRegistration = registerWorkbenchDocument(document)
    const registration = registerWorkbenchDocument(auxDoc as unknown as Document)
    try {
      const root = auxDoc.createElement('div')
      root.setAttribute('data-testid', 'part-editorArea')
      // 非 Monaco 元素（标签页按钮）也必须算编辑区聚焦。
      const tab = auxDoc.createElement('button')
      root.appendChild(tab)
      auxDoc.body.appendChild(root)
      setActiveWorkbenchDocument(auxDoc as unknown as Document)

      tab.focus()
      auxDoc.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }))

      expect(context.get('editorAreaFocus')).toBe(true)
      expect(context.get('focusedPart')).toBe('editorArea')

      // 编辑区之外（例如标题栏）不得继续算作聚焦。
      const titleButton = auxDoc.createElement('button')
      auxDoc.body.appendChild(titleButton)
      titleButton.focus()
      auxDoc.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }))
      expect(context.get('editorAreaFocus')).toBe(false)
      expect(context.get('focusedPart')).toBe('')
    } finally {
      setActiveWorkbenchDocument(document)
      registration.dispose()
      mainRegistration.dispose()
      contribution.dispose()
    }
  })

  it('picks up a Part that is registered after the contribution', () => {
    const { layout } = makeLayout()
    const { contribution, context } = makeContribution(layout)

    // BlockStartup registers this contribution before WorkbenchPartsContribution,
    // so at construction time getParts() is empty and the initial reconcile
    // lands on nothing.
    const part = new TestPart(PartId.StatusBar, 'statusbar', layout)
    const item = document.createElement('button')
    mountPart(part, partRoot('part-statusbar', item))

    item.focus()
    expect(context.get('statusBarFocus')).toBe(true)

    contribution.dispose()
  })
})

describe('FocusContextKeyContribution — focus event contract', () => {
  it('reconciles on focusin synchronously, and on focusout only after the deferred read', () => {
    vi.useFakeTimers()
    try {
      const { layout } = makeLayout()
      const { contribution, context } = makeContribution(layout)
      const part = new TestPart(PartId.EditorArea, 'editor', layout)
      const trigger = document.createElement('button')
      mountPart(part, partRoot('part-editorArea', trigger))

      trigger.focus()
      expect(context.get('editorAreaFocus')).toBe(true)

      // A move that lands on nothing focusable fires focusout with no focusin
      // behind it: during the pair activeElement is momentarily <body>, and
      // other handlers reclaim focus from there in a microtask. Reading
      // synchronously would clear the keys out from under a re-focused element,
      // so the read is deferred — the key is deliberately still true here.
      trigger.blur()
      expect(context.get('editorAreaFocus')).toBe(true)

      vi.runAllTimers()
      expect(context.get('editorAreaFocus')).toBe(false)
      expect(context.get('focusedPart')).toBe('')

      contribution.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('FocusContextKeyContribution — terminalFocus', () => {
  it('is true when focus is inside a visible panel terminal', () => {
    const { layout } = makeLayout(true)
    const { contribution, context } = makeContribution(layout)
    const { textarea } = makePanelTerminalHost()

    textarea.focus()
    expect(context.get('terminalFocus')).toBe(true)

    contribution.dispose()
  })

  it('stays false when focus is inside a hidden panel terminal', () => {
    const { layout } = makeLayout(false)
    const { contribution, context } = makeContribution(layout)
    const { textarea } = makePanelTerminalHost()

    textarea.focus()
    expect(context.get('terminalFocus')).toBe(false)

    contribution.dispose()
  })

  it('is true for an editor-area terminal regardless of panel visibility', () => {
    const { layout } = makeLayout(false)
    const { contribution, context } = makeContribution(layout)
    const textarea = makeEditorTerminalHost()

    textarea.focus()
    expect(context.get('terminalFocus')).toBe(true)

    contribution.dispose()
  })

  it('clears when focus leaves the terminal', () => {
    const { layout } = makeLayout(true)
    const { contribution, context } = makeContribution(layout)
    const { textarea } = makePanelTerminalHost()

    textarea.focus()
    expect(context.get('terminalFocus')).toBe(true)

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    expect(context.get('terminalFocus')).toBe(false)

    contribution.dispose()
  })

  it('flips when panel visibility changes while focus stays in the terminal', () => {
    const { layout, setPanelVisible } = makeLayout(false)
    const { contribution, context } = makeContribution(layout)
    const { textarea } = makePanelTerminalHost()

    textarea.focus()
    expect(context.get('terminalFocus')).toBe(false)

    // A visibility toggle moves no DOM focus, so no focus event follows it.
    setPanelVisible(true)
    expect(context.get('terminalFocus')).toBe(true)

    setPanelVisible(false)
    expect(context.get('terminalFocus')).toBe(false)

    contribution.dispose()
  })
})

describe('FocusContextKeyContribution — editorFocus derivation', () => {
  // Wiring contract: the contribution installs the DOM derivation, so an embedded
  // Monaco (the ACP prompt input) needs no `editorFocus` bridge of its own. Before
  // this, the key was book-kept per editor and focus leaving a bridgeless one left a
  // stale `true` behind that swallowed the global Escape binding.
  it('reconciles editorFocus from DOM focus, in and out of a Monaco editor', () => {
    const { layout } = makeLayout(true)
    const { contribution, context } = makeContribution(layout)

    const editor = document.createElement('div')
    editor.className = 'monaco-editor'
    const host = document.createElement('div')
    host.tabIndex = 0
    editor.appendChild(host)
    document.body.appendChild(editor)

    host.focus()
    expect(context.get('editorFocus')).toBe(true)

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    expect(context.get('editorFocus')).toBe(false)

    contribution.dispose()
  })
})

function makePanelTerminalHost(): { panel: HTMLElement; textarea: HTMLElement } {
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'part-panel')
  const host = document.createElement('div')
  host.setAttribute('data-terminal-id', 't1')
  const textarea = document.createElement('textarea')
  host.appendChild(textarea)
  panel.appendChild(host)
  document.body.appendChild(panel)
  return { panel, textarea }
}

function makeEditorTerminalHost(): HTMLElement {
  const editorArea = document.createElement('div')
  editorArea.setAttribute('data-testid', 'part-editorArea')
  const host = document.createElement('div')
  host.setAttribute('data-terminal-id', 't2')
  const textarea = document.createElement('textarea')
  host.appendChild(textarea)
  editorArea.appendChild(host)
  document.body.appendChild(editorArea)
  return textarea
}
