/*---------------------------------------------------------------------------------------------
 *  Regression: monaco's global ContextKeyService only attached its FOCUS_IN
 *  listener to the main window and to windows registered *after* construction.
 *  Auxiliary windows restored during workspace restore register with monaco
 *  before monaco initializes, so their documents never got the listener and
 *  `inputFocus` kept the main window's last value forever. With the references
 *  peek focused (editorTextFocus=false), its Escape rule requires !inputFocus,
 *  so Escape silently stopped closing the peek in restored auxiliary windows.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { registerWindow } from 'monaco-editor/esm/vs/base/browser/dom.js'
import { ensureCodeWindow } from 'monaco-editor/esm/vs/base/browser/window.js'
import { ContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/browser/contextKeyService.js'

const configurationService = {
  onDidChangeConfiguration: () => ({ dispose: () => undefined }),
  getValue: () => undefined,
}

let nextWindowId = 2

function createWindow(): { win: Window; dispose: () => void } {
  const frame = document.createElement('iframe')
  document.body.appendChild(frame)
  const win = frame.contentWindow
  if (!win) throw new Error('iframe contentWindow missing')
  ensureCodeWindow(win, nextWindowId++)
  const registration = registerWindow(win)
  return {
    win,
    dispose: () => {
      registration.dispose()
      frame.remove()
    },
  }
}

function focusElement(win: Window, element: HTMLElement): void {
  element.focus()
  const EventCtor = (win as unknown as { Event: typeof Event }).Event
  win.dispatchEvent(new EventCtor('focusin'))
}

describe('ContextKeyService multi-window inputFocus', () => {
  it('tracks a window registered before the service is constructed', () => {
    const { win, dispose } = createWindow()
    const service = new ContextKeyService(configurationService)
    try {
      const input = win.document.createElement('input')
      win.document.body.appendChild(input)
      focusElement(win, input)
      expect(service.getContextKeyValue('inputFocus')).toBe(true)

      const plain = win.document.createElement('div')
      plain.tabIndex = -1
      win.document.body.appendChild(plain)
      focusElement(win, plain)
      expect(service.getContextKeyValue('inputFocus')).toBe(false)
    } finally {
      service.dispose()
      dispose()
    }
  })

  it('still tracks a window registered after the service is constructed', () => {
    const service = new ContextKeyService(configurationService)
    const { win, dispose } = createWindow()
    try {
      const input = win.document.createElement('input')
      win.document.body.appendChild(input)
      focusElement(win, input)
      expect(service.getContextKeyValue('inputFocus')).toBe(true)
    } finally {
      service.dispose()
      dispose()
    }
  })
})
