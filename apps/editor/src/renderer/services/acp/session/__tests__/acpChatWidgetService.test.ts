/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/acpChatWidgetService.ts
 *
 *  Drives focusin/focusout on registered container elements (happy-dom) and
 *  asserts both the `acpChatFocused` contextKey state and `lastFocusedWidget`
 *  tracking — including the two-widget cross-focus transition that bug #2 was
 *  about.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ContextKeyService,
  DisposableTracker,
  setDisposableTracker,
  type IEditorGroupsService,
} from '@universe-editor/platform'
import { AcpChatWidgetService, type AcpChatWidget } from '../acpChatWidgetService.js'
import { AcpChatViewStateCache, type AcpFocusSurface } from '../acpChatViewStateCache.js'
import { makeFakeAcpChatWidget } from '../../../../__tests__/_helpers/fakeAcpChatWidget.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../../windows/workbenchDocuments.js'

/** Minimal IEditorGroupsService stub — only `activeGroup.id` is read (split tie-break). */
function makeGroupsStub(activeGroupId = 0): {
  service: IEditorGroupsService
  setActiveGroup(id: number): void
} {
  const state = { id: activeGroupId }
  const service = {
    activeGroup: {
      get id() {
        return state.id
      },
    },
  } as unknown as IEditorGroupsService
  return {
    service,
    setActiveGroup: (id: number) => {
      state.id = id
    },
  }
}

function makeWidget(
  label: string,
  sessionId = label,
  surface: AcpFocusSurface = 'prompt',
): {
  container: HTMLElement
  child: HTMLElement
  widget: AcpChatWidget
  moveSpy: ReturnType<typeof vi.fn>
  focusSpy: ReturnType<typeof vi.fn>
  timelineSpy: ReturnType<typeof vi.fn>
} {
  const container = document.createElement('div')
  container.dataset['label'] = label
  const child = document.createElement('input')
  container.appendChild(child)
  document.body.appendChild(container)
  const moveSpy = vi.fn()
  const focusSpy = vi.fn(() => true)
  const timelineSpy = vi.fn(() => true)
  const widget: AcpChatWidget = makeFakeAcpChatWidget({
    sessionId,
    container,
    moveTimeline: moveSpy,
    focusInput: focusSpy,
    focusTimeline: timelineSpy,
    getFocusSurface: () => surface,
  })
  return { container, child, widget, moveSpy, focusSpy, timelineSpy }
}

function fireFocusIn(target: HTMLElement, relatedTarget: EventTarget | null = null): void {
  // The service now derives focus from the active document's activeElement, so
  // tests must move real DOM focus (a dispatched FocusEvent alone leaves
  // activeElement untouched).
  target.focus()
  const e = new FocusEvent('focusin', { bubbles: true, relatedTarget })
  target.dispatchEvent(e)
}

function fireFocusOut(target: HTMLElement, relatedTarget: EventTarget | null = null): void {
  const e = new FocusEvent('focusout', { bubbles: true, relatedTarget })
  target.dispatchEvent(e)
}

describe('AcpChatWidgetService', () => {
  let cks: ContextKeyService
  let svc: AcpChatWidgetService

  beforeEach(() => {
    cks = new ContextKeyService()
    svc = new AcpChatWidgetService(cks, makeGroupsStub().service)
  })

  afterEach(() => {
    svc.dispose()
    cks.dispose()
    AcpChatViewStateCache._resetForTests()
    document.body.replaceChildren()
  })

  it('starts with no focused widget and key=false', () => {
    expect(svc.lastFocusedWidget).toBeUndefined()
    expect(cks.get('acpChatFocused')).toBe(false)
  })

  it('setSlotTarget gates the message-card key independently of foldability', () => {
    svc.setSlotTarget({
      slotKey: 'm:a',
      messageId: undefined,
      compactionAnchor: undefined,
      card: true,
      message: true,
      collapsed: false,
      userMessage: false,
      subAgent: false,
      nested: false,
      createdFile: undefined,
    })
    expect(cks.get('acpChatContextMessage')).toBe(true)
    expect(cks.get('acpChatContextCard')).toBe(true)

    svc.setSlotTarget({
      slotKey: 't:t',
      messageId: undefined,
      compactionAnchor: undefined,
      card: true,
      message: false,
      collapsed: false,
      userMessage: false,
      subAgent: false,
      nested: false,
      createdFile: undefined,
    })
    expect(cks.get('acpChatContextMessage')).toBe(false)
    expect(cks.get('acpChatContextCard')).toBe(true)
  })

  it('sets acpChatContextCompaction only when the slot carries a compaction anchor', () => {
    const slot = {
      slotKey: 'c:c1',
      messageId: undefined,
      compactionAnchor: undefined,
      card: false,
      message: false,
      collapsed: false,
      userMessage: false,
      subAgent: false,
      nested: false,
      createdFile: undefined,
    }
    svc.setSlotTarget(slot)
    expect(cks.get('acpChatContextCompaction')).toBe(false)

    svc.setSlotTarget({ ...slot, compactionAnchor: 'anchor-1' })
    expect(cks.get('acpChatContextCompaction')).toBe(true)

    svc.setSlotTarget({ ...slot, slotKey: 'm:m1', message: true, card: true })
    expect(cks.get('acpChatContextCompaction')).toBe(false)
  })

  it('focusin inside a registered container sets key=true and lastFocused', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    fireFocusIn(a.child)
    expect(cks.get('acpChatFocused')).toBe(true)
    expect(svc.lastFocusedWidget).toBe(a.widget)
  })

  it('focusout leaving the container clears key but keeps lastFocused null', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    fireFocusIn(a.child)
    fireFocusOut(a.child, null)
    expect(cks.get('acpChatFocused')).toBe(false)
    // lastFocusedWidget intentionally cleared only on unregister.
    expect(svc.lastFocusedWidget).toBe(a.widget)
  })

  it('focus shift between descendants of the same widget does not flip key', () => {
    const a = makeWidget('a')
    const sibling = document.createElement('button')
    a.container.appendChild(sibling)
    svc.register(a.widget)
    fireFocusIn(a.child)
    // descendant→descendant inside same container
    fireFocusOut(a.child, sibling)
    expect(cks.get('acpChatFocused')).toBe(true)
  })

  it('focus crossing from widget A to widget B updates lastFocused and stays true', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    svc.register(b.widget)
    fireFocusIn(a.child)
    expect(svc.lastFocusedWidget).toBe(a.widget)
    // focusout on A with relatedTarget inside B; then focusin on B.
    fireFocusOut(a.child, b.child)
    fireFocusIn(b.child, a.child)
    expect(cks.get('acpChatFocused')).toBe(true)
    expect(svc.lastFocusedWidget).toBe(b.widget)
  })

  it('re-derives focus and gated keys when the active document changes', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    fireFocusIn(a.child)
    svc.setTurnRunning(a.widget, true)
    svc.setFindVisible(a.widget, true)
    svc.setImageUndoState(a.widget, { canUndo: true, canRedo: false })
    expect(cks.get('acpChatFocused')).toBe(true)
    expect(cks.get('acpChatTurnRunning')).toBe(true)
    expect(cks.get('acpChatFindVisible')).toBe(true)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)
    expect(svc.lastFocusedWidget).toBe(a.widget)

    const auxDocument = document.implementation.createHTMLDocument('aux')
    const mainRegistration = registerWorkbenchDocument(document)
    const auxRegistration = registerWorkbenchDocument(auxDocument)
    try {
      const auxInput = auxDocument.createElement('input')
      auxDocument.body.appendChild(auxInput)
      auxInput.focus()
      setActiveWorkbenchDocument(auxDocument)

      expect(cks.get('acpChatFocused')).toBe(false)
      expect(cks.get('acpChatTurnRunning')).toBe(false)
      expect(cks.get('acpChatFindVisible')).toBe(false)
      expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)
      // The MRU is remembered but must not be reachable from another window.
      expect(svc.lastFocusedWidget).toBeUndefined()

      setActiveWorkbenchDocument(document)
      // Main's activeElement still sits in the widget's container.
      expect(cks.get('acpChatFocused')).toBe(true)
      expect(cks.get('acpChatTurnRunning')).toBe(true)
      expect(cks.get('acpChatFindVisible')).toBe(true)
      expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)
      expect(svc.lastFocusedWidget).toBe(a.widget)
    } finally {
      auxRegistration.dispose()
      mainRegistration.dispose()
    }
  })

  it('unregistering the focused widget drops key to false', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    const subB = svc.register(b.widget)
    fireFocusIn(b.child)
    expect(svc.lastFocusedWidget).toBe(b.widget)
    subB.dispose()
    expect(cks.get('acpChatFocused')).toBe(false)
    expect(svc.lastFocusedWidget).toBeUndefined()
    // A is still alive and can still take focus.
    fireFocusIn(a.child)
    expect(cks.get('acpChatFocused')).toBe(true)
    expect(svc.lastFocusedWidget).toBe(a.widget)
  })

  it('lastFocusedWidget.moveTimeline only invokes the focused widget callback', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    svc.register(b.widget)
    fireFocusIn(b.child)
    svc.lastFocusedWidget?.moveTimeline('next')
    expect(b.moveSpy).toHaveBeenCalledWith('next')
    expect(a.moveSpy).not.toHaveBeenCalled()
  })

  it('focusSessionInput invokes the latest registered widget for that session', () => {
    const oldA = makeWidget('old-a', 's1')
    const b = makeWidget('b', 's2')
    const newA = makeWidget('new-a', 's1')
    svc.register(oldA.widget)
    svc.register(b.widget)
    svc.register(newA.widget)

    expect(svc.focusSessionInput('s1')).toBe(true)
    expect(newA.focusSpy).toHaveBeenCalledOnce()
    expect(oldA.focusSpy).not.toHaveBeenCalled()
    expect(b.focusSpy).not.toHaveBeenCalled()
    expect(svc.focusSessionInput('missing')).toBe(false)
  })

  // focusSession is the "restore where the user was" entry point used by the
  // editor-group focus pass, so it must honor the widget's remembered surface.
  it('focusSession targets the timeline when that is where focus last was', () => {
    const a = makeWidget('a', 's1', 'timeline')
    svc.register(a.widget)

    expect(svc.focusSession('s1')).toBe(true)
    expect(a.timelineSpy).toHaveBeenCalledOnce()
    expect(a.focusSpy).not.toHaveBeenCalled()
  })

  it('focusSession targets the prompt input when the input was last focused', () => {
    const a = makeWidget('a', 's1', 'prompt')
    svc.register(a.widget)

    expect(svc.focusSession('s1')).toBe(true)
    expect(a.focusSpy).toHaveBeenCalledOnce()
    expect(a.timelineSpy).not.toHaveBeenCalled()
  })

  it('focusSession falls back to the timeline when the prompt input refuses focus', () => {
    const a = makeWidget('a', 's1', 'prompt')
    a.focusSpy.mockReturnValue(false)
    svc.register(a.widget)

    expect(svc.focusSession('s1')).toBe(true)
    expect(a.focusSpy).toHaveBeenCalledOnce()
    expect(a.timelineSpy).toHaveBeenCalledOnce()
  })

  it('focusSession reports failure when no widget is mounted for the session', () => {
    const b = makeWidget('b', 's2', 'timeline')
    svc.register(b.widget)

    expect(svc.focusSession('missing')).toBe(false)
    expect(b.timelineSpy).not.toHaveBeenCalled()
    expect(b.focusSpy).not.toHaveBeenCalled()
  })

  // The mounting ChatBody reads the remembered surface during render, so an
  // explicit "focus the input" must be recorded before it mounts — otherwise the
  // restore would hand focus to the timeline over the caller's intent.
  it('focusSessionInput records the prompt surface for a chat that is still mounting', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')

    expect(svc.focusSessionInput('s1')).toBe(false)
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('prompt')
  })

  it('widgetForSession returns the latest registered widget for that session, or undefined', () => {
    const oldA = makeWidget('old-a', 's1')
    const b = makeWidget('b', 's2')
    const newA = makeWidget('new-a', 's1')
    svc.register(oldA.widget)
    svc.register(b.widget)
    svc.register(newA.widget)

    expect(svc.widgetForSession('s1')).toBe(newA.widget)
    expect(svc.widgetForSession('s2')).toBe(b.widget)
    expect(svc.widgetForSession('missing')).toBeUndefined()
  })

  it('widgetForSession prefers the visible copy when a keep-alive tab is hidden', () => {
    const hiddenSlot = document.createElement('div')
    hiddenSlot.setAttribute('data-editor-slot', 's1')
    hiddenSlot.setAttribute('data-slot-visible', 'false')
    document.body.appendChild(hiddenSlot)
    const visibleSlot = document.createElement('div')
    visibleSlot.setAttribute('data-editor-slot', 's1b')
    visibleSlot.setAttribute('data-slot-visible', 'true')
    document.body.appendChild(visibleSlot)

    const hidden = makeWidget('hidden', 's1')
    hiddenSlot.appendChild(hidden.container)
    const visible = makeWidget('visible', 's1')
    visibleSlot.appendChild(visible.container)
    // Register the visible one first so the hidden one is "latest" — the
    // visibility filter, not registration order, must win.
    svc.register(visible.widget)
    svc.register(hidden.widget)

    expect(svc.widgetForSession('s1')).toBe(visible.widget)
    expect(svc.focusSessionInput('s1')).toBe(true)
    expect(visible.focusSpy).toHaveBeenCalledOnce()
    expect(hidden.focusSpy).not.toHaveBeenCalled()
  })

  // One session split across two editor groups: focus routing must land on the
  // copy inside the *active* group, not whichever copy mounted last.
  it('widgetForSession prefers the copy inside the active editor group on a split', () => {
    const groups = makeGroupsStub(1)
    const splitSvc = new AcpChatWidgetService(cks, groups.service)
    const wrap0 = document.createElement('div')
    wrap0.dataset['groupId'] = '0'
    document.body.appendChild(wrap0)
    const wrap1 = document.createElement('div')
    wrap1.dataset['groupId'] = '1'
    document.body.appendChild(wrap1)

    const a0 = makeWidget('a0', 's1')
    wrap0.appendChild(a0.container)
    const a1 = makeWidget('a1', 's1')
    wrap1.appendChild(a1.container)
    splitSvc.register(a0.widget)
    splitSvc.register(a1.widget)

    groups.setActiveGroup(1)
    expect(splitSvc.widgetForSession('s1')).toBe(a1.widget)
    expect(splitSvc.focusSessionInput('s1')).toBe(true)
    expect(a1.focusSpy).toHaveBeenCalledOnce()
    expect(a0.focusSpy).not.toHaveBeenCalled()

    groups.setActiveGroup(0)
    expect(splitSvc.widgetForSession('s1')).toBe(a0.widget)
    splitSvc.dispose()
  })

  it('registering a container that already has the active descendant seeds focused=true', () => {
    const container = document.createElement('div')
    const input = document.createElement('input')
    container.appendChild(input)
    document.body.appendChild(container)
    input.focus()
    expect(document.activeElement).toBe(input)
    const widget: AcpChatWidget = makeFakeAcpChatWidget({ container })
    svc.register(widget)
    expect(cks.get('acpChatFocused')).toBe(true)
    expect(svc.lastFocusedWidget).toBe(widget)
  })

  it('throws on double-register of the same widget', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    expect(() => svc.register(a.widget)).toThrow()
  })

  it('acpChatTurnRunning follows the focused widget turn state', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    expect(cks.get('acpChatTurnRunning')).toBe(false)

    // Running but not focused: the key stays false.
    svc.setTurnRunning(a.widget, true)
    expect(cks.get('acpChatTurnRunning')).toBe(false)

    fireFocusIn(a.child)
    expect(cks.get('acpChatTurnRunning')).toBe(true)

    // Turn settles while focused.
    svc.setTurnRunning(a.widget, false)
    expect(cks.get('acpChatTurnRunning')).toBe(false)
  })

  it('acpChatTurnRunning flips with focus, not with the blurred widget state', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    svc.register(b.widget)
    svc.setTurnRunning(a.widget, true)

    fireFocusIn(a.child)
    expect(cks.get('acpChatTurnRunning')).toBe(true)

    // A stays running but loses focus to idle B: Esc must not cancel A's turn
    // from inside B's chat.
    fireFocusOut(a.child, b.child)
    fireFocusIn(b.child, a.child)
    expect(cks.get('acpChatTurnRunning')).toBe(false)

    // Focus back on the still-running A restores the key.
    fireFocusOut(b.child, a.child)
    fireFocusIn(a.child, b.child)
    expect(cks.get('acpChatTurnRunning')).toBe(true)
  })

  it('unregistering the focused running widget clears acpChatTurnRunning', () => {
    const a = makeWidget('a')
    const sub = svc.register(a.widget)
    svc.setTurnRunning(a.widget, true)
    fireFocusIn(a.child)
    expect(cks.get('acpChatTurnRunning')).toBe(true)
    sub.dispose()
    expect(cks.get('acpChatTurnRunning')).toBe(false)
  })

  it('acpPromptImageUndo/RedoAvailable follow only the focused widget', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    svc.register(b.widget)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)

    // Unfocused availability must not arm the key — Ctrl+Z stays with Monaco.
    svc.setImageUndoState(a.widget, { canUndo: true, canRedo: false })
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)

    fireFocusIn(a.child)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)
    expect(cks.get('acpPromptImageRedoAvailable')).toBe(false)

    // Blur keeps the key off even though the widget still has undo history.
    fireFocusOut(a.child)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)
  })

  it('acpPromptImageUndo/RedoAvailable do not leak from another widget', () => {
    const a = makeWidget('a')
    const b = makeWidget('b')
    svc.register(a.widget)
    svc.register(b.widget)
    svc.setImageUndoState(a.widget, { canUndo: true, canRedo: true })
    fireFocusIn(b.child)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)
    expect(cks.get('acpPromptImageRedoAvailable')).toBe(false)

    fireFocusOut(b.child, a.child)
    fireFocusIn(a.child, b.child)
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)
    expect(cks.get('acpPromptImageRedoAvailable')).toBe(true)
  })

  it('consuming the last image entry flips the key off', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    fireFocusIn(a.child)
    svc.setImageUndoState(a.widget, { canUndo: true, canRedo: false })
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)

    svc.setImageUndoState(a.widget, { canUndo: false, canRedo: true })
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)
    expect(cks.get('acpPromptImageRedoAvailable')).toBe(true)
  })

  it('unregistering the focused widget clears the image undo keys', () => {
    const a = makeWidget('a')
    const sub = svc.register(a.widget)
    fireFocusIn(a.child)
    svc.setImageUndoState(a.widget, { canUndo: true, canRedo: true })
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(true)

    sub.dispose()
    expect(cks.get('acpPromptImageUndoAvailable')).toBe(false)
    expect(cks.get('acpPromptImageRedoAvailable')).toBe(false)
  })

  it('setContextTarget flips the acpChatContext* group as a set', () => {
    expect(cks.get('acpChatContextImage')).toBe(false)
    expect(cks.get('acpChatContextPath')).toBe(false)
    expect(cks.get('acpChatContextChipText')).toBe(false)

    svc.setContextTarget('image')
    expect(cks.get('acpChatContextImage')).toBe(true)
    expect(cks.get('acpChatContextPath')).toBe(false)
    expect(cks.get('acpChatContextChipText')).toBe(false)

    svc.setContextTarget('path')
    expect(cks.get('acpChatContextImage')).toBe(false)
    expect(cks.get('acpChatContextPath')).toBe(true)
    expect(cks.get('acpChatContextChipText')).toBe(false)

    svc.setContextTarget('text')
    expect(cks.get('acpChatContextImage')).toBe(false)
    expect(cks.get('acpChatContextPath')).toBe(false)
    expect(cks.get('acpChatContextChipText')).toBe(true)

    svc.setContextTarget(undefined)
    expect(cks.get('acpChatContextImage')).toBe(false)
    expect(cks.get('acpChatContextPath')).toBe(false)
    expect(cks.get('acpChatContextChipText')).toBe(false)
  })

  it('setSessionAutomation flips acpChatSessionAutomation', () => {
    expect(cks.get('acpChatSessionAutomation')).toBe(false)

    svc.setSessionAutomation(true)
    expect(cks.get('acpChatSessionAutomation')).toBe(true)

    svc.setSessionAutomation(false)
    expect(cks.get('acpChatSessionAutomation')).toBe(false)
  })

  it('setPromptContextTarget flips the acpPromptContext* group as a set', () => {
    expect(cks.get('acpPromptContextImage')).toBe(false)
    expect(cks.get('acpPromptContextRef')).toBe(false)
    expect(cks.get('acpPromptContextChipText')).toBe(false)

    svc.setPromptContextTarget('image')
    expect(cks.get('acpPromptContextImage')).toBe(true)
    expect(cks.get('acpPromptContextRef')).toBe(false)
    expect(cks.get('acpPromptContextChipText')).toBe(false)

    svc.setPromptContextTarget('ref')
    expect(cks.get('acpPromptContextImage')).toBe(false)
    expect(cks.get('acpPromptContextRef')).toBe(true)
    expect(cks.get('acpPromptContextChipText')).toBe(false)

    svc.setPromptContextTarget('text')
    expect(cks.get('acpPromptContextImage')).toBe(false)
    expect(cks.get('acpPromptContextRef')).toBe(false)
    expect(cks.get('acpPromptContextChipText')).toBe(true)

    svc.setPromptContextTarget(undefined)
    expect(cks.get('acpPromptContextImage')).toBe(false)
    expect(cks.get('acpPromptContextRef')).toBe(false)
    expect(cks.get('acpPromptContextChipText')).toBe(false)
  })

  // Auxiliary-window containers and their children fail the main realm's
  // `instanceof Node`; focus tracking must use shape checks so a chat moved to
  // another window keeps `acpChatFocused` in sync.
  function makeForeignContainer(seedActive: boolean): {
    container: HTMLElement
    node: Node
    ownerDocument: Document
    listeners: Map<string, EventListener>
  } {
    const listeners = new Map<string, EventListener>()
    const node = { nodeType: 1, tagName: 'DIV' } as unknown as Node
    const ownerDocument = {
      activeElement: seedActive ? node : null,
    } as unknown as Document
    const container = {
      ownerDocument,
      addEventListener: (type: string, listener: EventListener) => {
        listeners.set(type, listener)
      },
      removeEventListener: (type: string, listener: EventListener) => {
        if (listeners.get(type) === listener) listeners.delete(type)
      },
      contains: (candidate: Node | null) => candidate === node,
    } as unknown as HTMLElement
    return { container, node, ownerDocument, listeners }
  }

  function withActiveDocument<T>(doc: Document, run: () => T): T {
    const registration = registerWorkbenchDocument(doc)
    setActiveWorkbenchDocument(doc)
    try {
      return run()
    } finally {
      registration.dispose()
    }
  }

  it('seeds focused state from a foreign-realm activeElement at registration', () => {
    const { container, node, ownerDocument } = makeForeignContainer(true)
    withActiveDocument(ownerDocument, () => {
      svc.register(makeFakeAcpChatWidget({ container }))
      // The container's ownerDocument.activeElement is the shape-only node.
      expect(container.ownerDocument.activeElement).toBe(node)
      expect(cks.get('acpChatFocused')).toBe(true)
    })
  })

  it('keeps focused state when focusout moves to a foreign-realm descendant', () => {
    const { container, node, ownerDocument, listeners } = makeForeignContainer(false)
    withActiveDocument(ownerDocument, () => {
      svc.register(makeFakeAcpChatWidget({ container }))
      ;(ownerDocument as unknown as { activeElement: Node | null }).activeElement = node
      listeners.get('focusin')!(new FocusEvent('focusin'))
      expect(cks.get('acpChatFocused')).toBe(true)

      listeners.get('focusout')!(
        new FocusEvent('focusout', { relatedTarget: node as unknown as EventTarget }),
      )
      expect(cks.get('acpChatFocused')).toBe(true)

      listeners.get('focusout')!(new FocusEvent('focusout', { relatedTarget: null }))
      expect(cks.get('acpChatFocused')).toBe(false)
    })
  })

  it('disposing the service detaches listeners', () => {
    const a = makeWidget('a')
    svc.register(a.widget)
    svc.dispose()
    fireFocusIn(a.child)
    // After dispose the contextKey on the disposed service is irrelevant; just
    // ensure no callbacks fire.
    expect(a.moveSpy).not.toHaveBeenCalled()
    expect(a.focusSpy).not.toHaveBeenCalled()
  })

  // Regression: a registration the caller never disposes (ChatBody's React
  // useEffect cleanup racing `beforeunload → reactRoot.unmount()`) must still be
  // released when the singleton-rooted service is disposed — otherwise the
  // returned disposable stays an un-rooted leak the DisposableTracker reports.
  it('does not leak a registration when only the service is disposed', () => {
    const tracker = new DisposableTracker()
    setDisposableTracker(tracker)
    try {
      const localCks = new ContextKeyService()
      const localSvc = new AcpChatWidgetService(localCks, makeGroupsStub().service)
      const a = makeWidget('leak')
      localSvc.register(a.widget) // caller drops the returned disposable on purpose
      localSvc.dispose()
      localCks.dispose()
      expect(tracker.computeLeakingDisposables()).toBeUndefined()
    } finally {
      setDisposableTracker(null)
    }
  })
})
