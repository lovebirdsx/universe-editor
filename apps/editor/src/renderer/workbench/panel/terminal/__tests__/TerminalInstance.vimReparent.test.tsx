/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  A terminal moving between the panel and the editor area unmounts one
 *  TerminalInstance and mounts another on the same xterm holder. The remembered
 *  Normal mode must survive that, the input method must be handed back on the
 *  way out, and the new instance must pick it up again when focus is there.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { Emitter, IConfigurationService } from '@universe-editor/platform'
import type { IEditorGroup } from '@universe-editor/platform'
import type { VimSurfaceMode } from '@universe-editor/workbench-ui'
import { __resetVimSurfacesForTests } from '@universe-editor/workbench-ui'
import { IVimInputMethodService } from '../../../../../shared/ipc/vimInputMethodService.js'
import { ITerminalManagerService } from '../../../../services/terminal/TerminalManagerService.js'
import { ITerminalXtermService } from '../../../../services/terminal/TerminalXtermService.js'
import { IVimModeService } from '../../../../services/vim/vimModeService.js'
import {
  releaseInputMethod,
  requestInputMethod,
  suspendInputMethod,
} from '../../../../services/inputMethod/vimInputMethod.js'
import { EditorGroupContext } from '../../../editor/EditorGroupContext.js'
import { ServicesContext } from '../../../useService.js'
import { TerminalInstance } from '../TerminalInstance.js'
import { FakeTerminal } from './fakeTerminal.js'

vi.mock('../../../../services/inputMethod/vimInputMethod.js', () => ({
  requestInputMethod: vi.fn(),
  releaseInputMethod: vi.fn(),
  suspendInputMethod: vi.fn(),
}))

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function setup(options: { mode?: VimSurfaceMode; autoSwitchOnFocus?: boolean } = {}) {
  const textarea = document.createElement('textarea')
  const wrapper = document.createElement('div')
  wrapper.appendChild(textarea)
  const holder = {
    term: new FakeTerminal(),
    wrapper,
    onDidChangeSelection: new Emitter<void>().event,
    onDidChangeSearchResults: new Emitter<{
      resultIndex: number
      resultCount: number
    }>().event,
    find: () => null,
    clearSearch() {},
    setLinkHandlers() {},
    reattachTo(host: HTMLElement) {
      host.appendChild(wrapper)
    },
    fit() {},
    scheduleFit() {},
    saveScroll() {},
    restoreScroll() {},
    focus() {
      textarea.focus()
    },
    hasSelection: () => false,
  }

  const modes = new Map<string, VimSurfaceMode>([
    ['terminal:t1', options.mode ?? 'terminal-normal'],
  ])
  const modeEmitter = new Emitter<{ surfaceKey: string; mode: VimSurfaceMode }>()
  const state = { enabled: true }
  const vim = {
    _serviceBrand: undefined,
    onDidChangeMode: modeEmitter.event,
    getEnabled: () => state.enabled,
    isSurfaceEnabled: () => true,
    getMode: (key: string, fallback: VimSurfaceMode) => modes.get(key) ?? fallback,
    setMode: vi.fn((key: string, mode: VimSurfaceMode) => {
      modes.set(key, mode)
    }),
    forgetSurface: vi.fn((key: string) => {
      modes.delete(key)
    }),
    setSurfaceSubMode: vi.fn(),
    getSurfaceSubMode: () => undefined,
  }
  const removeEmitter = new Emitter<{ id: string }>()
  const manager = {
    _serviceBrand: undefined,
    onFocusRequest: new Emitter<void>().event,
    onFocusRequestById: new Emitter<string>().event,
    onDidRemoveTerminal: removeEmitter.event,
  }
  const inputMethod = {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => true),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
  }
  const config = {
    _serviceBrand: undefined,
    get: (key: string) =>
      key === 'terminal.integrated.autoSwitchInputMethodOnFocus'
        ? options.autoSwitchOnFocus
        : undefined,
    onDidChangeConfiguration: new Emitter<never>().event,
  }

  const map = new Map<unknown, unknown>([
    [ITerminalManagerService, manager],
    [ITerminalXtermService, { _serviceBrand: undefined, acquire: () => holder }],
    [IVimModeService, vim],
    [IVimInputMethodService, inputMethod],
    [IConfigurationService, config],
  ])
  const container = {
    invokeFunction: (fn: (accessor: { get: (id: unknown) => unknown }) => unknown) =>
      fn({ get: (id: unknown) => map.get(id) }),
  }
  const element = (group: IEditorGroup | null, focused: boolean) => (
    <ServicesContext.Provider value={container as never}>
      <EditorGroupContext.Provider value={group}>
        <TerminalInstance
          id="t1"
          active
          focused={focused}
          cwd="/tmp"
          home={undefined}
          resolveFile={async () => null}
          openFile={() => {}}
        />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>
  )
  const mount = (options: { group?: IEditorGroup | null; focused?: boolean } = {}) =>
    render(element(options.group ?? null, options.focused ?? false))
  return {
    mount,
    element,
    services: container,
    modes,
    vim,
    inputMethod,
    textarea,
    removeEmitter,
  }
}

describe('TerminalInstance Normal mode across reparent', () => {
  const originalRO = globalThis.ResizeObserver

  beforeEach(() => {
    globalThis.ResizeObserver = FakeResizeObserver as never
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(releaseInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
  })

  afterEach(() => {
    cleanup()
    __resetVimSurfacesForTests()
    globalThis.ResizeObserver = originalRO
  })

  it('keeps Normal mode on unmount but gives the input method back', async () => {
    const { mount, modes, vim, inputMethod } = setup()
    const view = mount()

    await act(async () => view.unmount())

    expect(modes.get('terminal:t1')).toBe('terminal-normal')
    expect(vim.setMode).not.toHaveBeenCalled()
    // The Visual sub-mode must not survive the detach (the coarse mode does).
    expect(vim.setSurfaceSubMode).toHaveBeenCalledWith('normal', 'terminal:t1')
    expect(releaseInputMethod).toHaveBeenCalledWith(expect.any(Object), inputMethod)
  })

  it('claims English when focus reaches the remounted terminal and drops it on blur', async () => {
    const { mount, textarea, inputMethod } = setup()
    const first = mount()
    await act(async () => first.unmount())
    vi.mocked(requestInputMethod).mockClear()

    mount()
    expect(requestInputMethod).not.toHaveBeenCalled()

    await act(async () => textarea.focus())
    expect(requestInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod, 'english')

    await act(async () => textarea.blur())
    expect(releaseInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod)
  })

  it('hands English back when the window loses focus while the terminal is focused', async () => {
    const { mount, textarea, inputMethod } = setup()
    mount()
    await act(async () => textarea.focus())
    vi.mocked(releaseInputMethod).mockClear()

    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(releaseInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod)

    vi.mocked(requestInputMethod).mockClear()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(requestInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod, 'english')
  })

  it('switches a focused Insert terminal to English once and does not lock it', async () => {
    const { mount, textarea, inputMethod } = setup({ mode: 'insert', autoSwitchOnFocus: true })
    mount()

    await act(async () => textarea.focus())
    expect(requestInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod, {
      preserveUserChoice: true,
    })

    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    await act(async () => textarea.blur())
    expect(releaseInputMethod).toHaveBeenLastCalledWith(expect.any(Object), inputMethod)
    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('defaults to off when the setting is absent', async () => {
    const { mount, textarea } = setup({ mode: 'insert' })
    mount()

    await act(async () => textarea.focus())

    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('honours terminal.integrated.autoSwitchInputMethodOnFocus=false', async () => {
    const { mount, textarea } = setup({ mode: 'insert', autoSwitchOnFocus: false })
    mount()

    await act(async () => textarea.focus())

    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('forgets the remembered mode only when the terminal itself is removed', async () => {
    const { mount, modes, removeEmitter } = setup()
    mount()

    removeEmitter.fire({ id: 't1' })

    expect(modes.has('terminal:t1')).toBe(false)
  })

  // Vim editor-tab h/l activates the terminal tab while keeping focus on the tab.
  // The active effect must not grab the xterm; Enter/Escape re-activates the
  // editor (activationId bumps) and lands focus in the terminal.
  it('keeps the editor tab strip focus when the group activation preserves it', () => {
    const { mount, element, textarea } = setup()
    const group = { id: 7, activationId: 1, lastActivationPreservedFocus: true }
    const view = mount({ group: group as unknown as IEditorGroup, focused: true })
    expect(document.activeElement).not.toBe(textarea)

    group.lastActivationPreservedFocus = false
    group.activationId = 2
    view.rerender(element(group as unknown as IEditorGroup, true))
    expect(document.activeElement).toBe(textarea)
  })
})
