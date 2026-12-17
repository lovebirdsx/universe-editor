/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Window ownership follows the keyboard owner, not DOM focus. A window may
 *  select an internal target (and receive focusin) while another window still
 *  receives the keys; only native focus or an input event changes the owner.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { IEditorPart } from '@universe-editor/platform'
import { WorkbenchWindowService } from '../workbenchWindowService.js'

class FakeWindow extends EventTarget {
  constructor(readonly document: FakeDocument) {
    super()
    document.defaultView = this as unknown as Window
  }
}

class FakeDocument extends EventTarget {
  defaultView: Window | null = null
}

function makeWindow(): { win: FakeWindow; doc: FakeDocument } {
  const doc = new FakeDocument()
  return { win: new FakeWindow(doc), doc }
}

function makePart(id: number): IEditorPart {
  return { id } as unknown as IEditorPart
}

function setup() {
  const main = makeWindow()
  const aux = makeWindow()
  const windows = new WorkbenchWindowService()
  windows.registerMainWindow(makePart(1), main.doc as unknown as Document)
  const auxWindow = windows.registerAuxiliaryWindow(
    makePart(2),
    aux.win as unknown as Window,
    'aux',
  )
  return { windows, main, aux, auxWindow }
}

describe('WorkbenchWindowService ownership', () => {
  it('keeps the keyboard owner when another window merely focuses an element', () => {
    const { windows, aux, main } = setup()

    aux.win.dispatchEvent(new Event('keydown'))
    expect(windows.activeWindow.isMain).toBe(false)

    // `space+e` focuses the main window's explorer before the OS has handed
    // the keyboard over. The auxiliary window still receives `j` / `k`.
    main.doc.dispatchEvent(new Event('focusin'))
    expect(windows.activeWindow.isMain).toBe(false)
  })

  it('changes the owner when the window receives an input event', () => {
    const { windows, aux, main } = setup()

    aux.win.dispatchEvent(new Event('keydown'))
    main.win.dispatchEvent(new Event('keydown'))

    expect(windows.activeWindow.isMain).toBe(true)
  })

  it('changes the owner when the native window receives focus', () => {
    const { windows, aux, main } = setup()

    aux.win.dispatchEvent(new Event('keydown'))
    main.win.dispatchEvent(new Event('focus'))

    expect(windows.activeWindow.isMain).toBe(true)
  })

  it('restores the owner before later key listeners resolve their target', () => {
    const { windows, aux, main } = setup()
    aux.win.dispatchEvent(new Event('keydown'))
    let ownerSeenByKeyHandler: boolean | undefined
    main.win.addEventListener(
      'keydown',
      () => {
        ownerSeenByKeyHandler = windows.activeWindow.isMain
      },
      true,
    )
    main.win.dispatchEvent(new Event('keydown'))
    expect(ownerSeenByKeyHandler).toBe(true)
  })

  it('reasserts the owner on every input, not only on ownership changes', () => {
    const { windows, aux } = setup()
    const acquired: boolean[] = []
    windows.onDidAcquireKeyboard((window) => acquired.push(window.isMain))
    aux.win.dispatchEvent(new Event('keydown'))
    aux.win.dispatchEvent(new Event('keydown'))
    expect(acquired).toEqual([false, false])
  })
})
