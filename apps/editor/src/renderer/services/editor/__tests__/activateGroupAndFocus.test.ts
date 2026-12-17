/*---------------------------------------------------------------------------------------------
 *  Explicit reveals (`activateGroupAndFocus`) must win over the window-activation
 *  preserve intent written when bringing another window forward, even when the
 *  native focus confirmation arrives after the reveal cleared that intent.
 *
 *  Repro: main window shows a and b (b active), an auxiliary window owns focus.
 *  Ctrl+Tab selects the background tab a in the main window. The native focus
 *  request is asynchronous, so `setKeyboardOwnerPart` runs later; it must keep
 *  the reveal's focus intent instead of overwriting it with preserveFocus=true.
 *  Otherwise a late-mounted FileEditor sees `lastActivationPreservedFocus === true`
 *  and never focuses, leaving DOM focus on the group body (no caret, arrow keys dead).
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it } from 'vitest'
import { ContextKeyService, EditorInput, URI } from '@universe-editor/platform'
import { EditorGroupsService } from '../EditorGroupsService.js'
import { activateGroupAndFocus } from '../activateGroupAndFocus.js'
import { FileEditorRegistry } from '../FileEditorRegistry.js'
import { DiffEditorRegistry } from '../DiffEditorRegistry.js'
import { FakeWindowFocusService } from '../../windows/testing/fakeWindowFocusService.js'

class FakeEditor extends EditorInput {
  constructor(private readonly _name: string) {
    super()
  }
  get typeId() {
    return 'activateGroupAndFocus.test'
  }
  get resource() {
    return URI.file(`/${this._name}.txt`)
  }
  getName() {
    return this._name
  }
}

function mountGroupBody(groupId: number): HTMLElement {
  const group = document.createElement('div')
  group.setAttribute('data-group-id', String(groupId))
  const body = document.createElement('div')
  body.setAttribute('data-testid', 'editor-group-body')
  body.tabIndex = -1
  group.appendChild(body)
  document.body.appendChild(group)
  return body
}

describe('activateGroupAndFocus — explicit reveal vs window activation', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    FileEditorRegistry._resetForTests()
    DiffEditorRegistry._resetForTests()
  })

  // Regression: Ctrl+Tab from an auxiliary window to a background tab in the
  // main window ended with the tab active but no caret in Monaco.
  it('keeps the explicit focus intent across a late native focus confirmation', () => {
    const groups = new EditorGroupsService()
    groups.setKeyboardOwnerPart(groups.mainPart)
    const mainGroup = groups.mainPart.activeGroup
    const target = new FakeEditor('target-background')
    const mounted = new FakeEditor('currently-mounted')
    mainGroup.openEditor(target, { activate: false })
    mainGroup.openEditor(mounted)

    // An auxiliary part must be the active part, otherwise the reveal does not
    // have to move the keyboard-owner target across windows.
    groups.createAuxiliaryPart({ activate: true })
    expect(groups.activePart).not.toBe(groups.mainPart)
    expect(mainGroup.activeEditor).toBe(mounted)

    const body = mountGroupBody(mainGroup.id)
    const windowFocus = new FakeWindowFocusService()
    const contextKeyService = new ContextKeyService()

    activateGroupAndFocus(mainGroup, { groups, contextKeyService, windowFocus }, target)

    expect(windowFocus.focusedGroups).toEqual([mainGroup])
    expect(groups.activePart).not.toBe(groups.mainPart)
    expect(mainGroup.activeEditor).toBe(target)
    expect(mainGroup.lastActivationPreservedFocus).toBe(false)
    // The target editor is not registered yet, so the synchronous fallback parks
    // focus on the group body; the late focus path above must not be vetoed.
    expect(document.activeElement).toBe(body)

    // The asynchronous native-focus confirmation now arrives for the same part;
    // it must not turn the explicit reveal back into preserveFocus=true.
    groups.setKeyboardOwnerPart(groups.mainPart)
    expect(groups.activePart).toBe(groups.mainPart)
    expect(mainGroup.lastActivationPreservedFocus).toBe(false)
  })
})
