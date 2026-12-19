/*---------------------------------------------------------------------------------------------
 *  The workbench fallback surface must stay dynamic: focus moving to a webview
 *  or a native control has to deactivate it without a re-render, because
 *  `useVimDispatcher` publishes the active surface on focusin.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import {
  __getVimSurfaceCountForTests,
  __resetVimSurfacesForTests,
  getActiveVimSurface,
  useVimSurface,
} from '@universe-editor/workbench-ui'
import {
  createFallbackSurfaceRegistration,
  useWorkbenchVimFallback,
} from '../useWorkbenchVimFallback.js'

function addRoot(): HTMLDivElement {
  const root = document.createElement('div')
  root.id = 'root'
  document.body.appendChild(root)
  return root
}

function focusableDiv(parent: HTMLElement = document.body): HTMLDivElement {
  const el = document.createElement('div')
  el.tabIndex = 0
  parent.appendChild(el)
  el.focus()
  return el
}

afterEach(() => {
  __resetVimSurfacesForTests()
  document.getElementById('root')?.remove()
  document.body.innerHTML = ''
})

describe('useWorkbenchVimFallback', () => {
  it('claims focus inside the workbench root as the fallback surface', () => {
    const root = addRoot()
    focusableDiv(root)
    renderHook(() => useWorkbenchVimFallback(document))
    expect(getActiveVimSurface(document)?.surface.kind).toBe('fallback')
    expect(getActiveVimSurface(document)?.surfaceKey).toBe('fallback')
  })

  it('stays out of native controls so they keep Space and Enter', () => {
    const root = addRoot()
    const button = document.createElement('button')
    root.appendChild(button)
    button.focus()
    renderHook(() => useWorkbenchVimFallback(document))
    expect(getActiveVimSurface(document)).toBeUndefined()
  })

  it('stays out of webviews', () => {
    const root = addRoot()
    const webview = document.createElement('div')
    webview.setAttribute('data-vim-surface', 'webview')
    root.appendChild(webview)
    focusableDiv(webview)
    renderHook(() => useWorkbenchVimFallback(document))
    expect(getActiveVimSurface(document)).toBeUndefined()
  })

  it('is inert while the workbench root is absent', () => {
    focusableDiv()
    renderHook(() => useWorkbenchVimFallback(document))
    expect(getActiveVimSurface(document)).toBeUndefined()
  })

  it('registers once under StrictMode double-mounting and removes on unmount', () => {
    addRoot()
    focusableDiv()
    const { unmount } = renderHook(() => useWorkbenchVimFallback(document))
    expect(__getVimSurfaceCountForTests(document)).toBe(1)
    unmount()
    expect(__getVimSurfaceCountForTests(document)).toBe(0)
  })

  it('lets a shared registration add its own inactive gate', () => {
    const panel = focusableDiv()
    let inactive = true
    const registration = createFallbackSurfaceRegistration(document, {
      id: 'test-fallback',
      surfaceKey: 'fallback:test',
      getElement: () => panel,
      isInactive: () => inactive,
    })
    const { unmount } = renderHook(() => useVimSurface(registration, document))
    expect(getActiveVimSurface(document)).toBeUndefined()
    inactive = false
    expect(getActiveVimSurface(document)?.surfaceKey).toBe('fallback:test')
    unmount()
    expect(getActiveVimSurface(document)).toBeUndefined()
  })
})
