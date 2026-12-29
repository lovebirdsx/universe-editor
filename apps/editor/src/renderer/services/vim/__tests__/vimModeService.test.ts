/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  VimModeService: mode memory, context keys, status bar, keymap merge.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextKeyService } from '@universe-editor/platform'
import type { IVimKeymapEntry } from '@universe-editor/workbench-ui'
import { VimModeService } from '../vimModeService.js'
import { quickPickVimKeymap } from '../vimSurfaceKeymaps.js'

interface FakeConfig {
  values: Record<string, unknown>
  listeners: Set<(event: { affectsConfiguration(key: string): boolean }) => void>
  get<T>(key: string): T | undefined
  onDidChangeConfiguration(
    listener: (event: { affectsConfiguration(key: string): boolean }) => void,
  ): { dispose(): void }
  set(key: string, value: unknown): void
  fire(key: string): void
}

function createConfig(initial: Record<string, unknown> = {}): FakeConfig {
  const values: Record<string, unknown> = { ...initial }
  const listeners = new Set<(event: { affectsConfiguration(key: string): boolean }) => void>()
  return {
    values,
    listeners,
    get<T>(key: string): T | undefined {
      return values[key] as T | undefined
    },
    onDidChangeConfiguration(listener) {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
    set(key, value) {
      values[key] = value
    },
    fire(key) {
      for (const listener of listeners) listener({ affectsConfiguration: (k) => k === key })
    },
  }
}

function createStatusBar() {
  const records: { entry: Record<string, unknown>; disposed: boolean }[] = []
  return {
    records,
    addEntry(entry: Record<string, unknown>) {
      const record = { entry, disposed: false }
      records.push(record)
      return {
        dispose: () => {
          record.disposed = true
        },
        update: (next: Record<string, unknown>) => {
          record.entry = next
        },
      }
    },
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

function create(initial: Record<string, unknown> = { 'vim.enabled': true }): {
  service: VimModeService
  config: FakeConfig
  context: ContextKeyService
  status: ReturnType<typeof createStatusBar>
} {
  const config = createConfig(initial)
  const context = new ContextKeyService()
  const status = createStatusBar()
  const service = new VimModeService(config as never, context, status as never)
  cleanups.push(() => {
    service.dispose()
    context.dispose()
  })
  return { service, config, context, status }
}

const EDITOR = {
  surfaceKey: 'editor:1:1',
  kind: 'editor' as const,
  id: 'editor:1:1',
  defaultMode: 'normal' as const,
}

describe('VimModeService', () => {
  it('returns the default mode until a surface has its own', () => {
    const { service } = create()
    expect(service.getMode('list:1', 'normal')).toBe('normal')
    expect(service.getMode('terminal:1', 'insert')).toBe('insert')
  })

  it('remembers modes per surface and fires the change event', () => {
    const { service } = create()
    const listener = vi.fn()
    const sub = service.onDidChangeMode(listener)
    service.setMode('editor:1', 'insert')
    expect(service.getMode('editor:1', 'normal')).toBe('insert')
    expect(service.getMode('editor:2', 'normal')).toBe('normal')
    expect(listener).toHaveBeenCalledWith({ surfaceKey: 'editor:1', mode: 'insert' })
    sub.dispose()
  })

  it('writes the root context keys for the active surface', () => {
    const { service, context } = create()
    service.activateSurface(EDITOR)
    expect(context.get('vimEnabled')).toBe(true)
    expect(context.get('vimMode')).toBe('normal')
    expect(context.get('vimNormalMode')).toBe(true)
    expect(context.get('vimSurface')).toBe('editor')
    expect(context.get('vimSurfaceId')).toBe('editor:1:1')

    service.setMode(EDITOR.surfaceKey, 'insert')
    expect(context.get('vimMode')).toBe('insert')
    expect(context.get('vimNormalMode')).toBe(false)
  })

  it('re-publishes the active surface when the IME ownership flag changes', () => {
    const { service } = create()
    const listener = vi.fn()
    const sub = service.onDidChangeActiveSurface(listener)
    service.activateSurface(EDITOR)
    listener.mockClear()

    service.activateSurface({ ...EDITOR, coordinatorManagesInputMethod: true })

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ coordinatorManagesInputMethod: true }),
    )
    sub.dispose()
  })

  it('refreshes the snapshot when only a callback changed, without re-firing', () => {
    const { service } = create()
    const listener = vi.fn()
    const sub = service.onDidChangeActiveSurface(listener)
    const first = () => false
    const second = () => true
    service.activateSurface({ ...EDITOR, isTextInputFocused: first })
    listener.mockClear()

    service.activateSurface({ ...EDITOR, isTextInputFocused: second })

    expect(listener).not.toHaveBeenCalled()
    expect(service.activeSurface?.isTextInputFocused).toBe(second)
    sub.dispose()
  })

  it('treats the empty editor area as a normal editor surface', () => {
    const { service, context, status } = create()
    service.activateSurface({
      surfaceKey: 'editorArea:1',
      kind: 'editorArea',
      id: 'editorArea:1',
      defaultMode: 'normal',
    })
    expect(context.get('vimSurface')).toBe('editorArea')
    expect(context.get('vimNormalMode')).toBe(true)
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
  })

  it('forgets a closed surface and falls back to its default mode', () => {
    const { service, context } = create()
    service.activateSurface(EDITOR)
    service.setMode(EDITOR.surfaceKey, 'insert')
    expect(context.get('vimMode')).toBe('insert')

    service.forgetSurface(EDITOR.surfaceKey)
    expect(service.getMode(EDITOR.surfaceKey, 'normal')).toBe('normal')
    expect(context.get('vimMode')).toBe('normal')

    // Forgetting a key that was never remembered is a no-op.
    service.forgetSurface('editor:9:9')
    expect(service.getMode('editor:9:9', 'normal')).toBe('normal')
  })

  it('clears the keys when no surface owns the keyboard', () => {
    const { service, context } = create()
    service.activateSurface(EDITOR)
    service.activateSurface(undefined)
    expect(context.get('vimMode')).toBe('')
    expect(context.get('vimNormalMode')).toBe(false)
    expect(context.get('vimSurface')).toBe('')
  })

  it('shows the status entry only while enabled and a surface is active', () => {
    const { service, status } = create()
    service.activateSurface(EDITOR)
    expect(status.records).toHaveLength(1)
    expect(status.records[0]?.entry).toMatchObject({
      id: 'vim-mode',
      icon: 'vim-normal',
      text: 'NORMAL',
      priority: 5000,
      command: 'workbench.action.toggleVimMode',
    })

    service.setMode(EDITOR.surfaceKey, 'insert')
    expect(status.records[0]?.entry).toMatchObject({ icon: 'vim-insert', text: 'INSERT' })

    service.activateSurface(undefined)
    expect(status.records[0]?.disposed).toBe(true)
  })

  it('labels editor visual flavours and keeps them normal-class', () => {
    const { service, status, context } = create()
    service.activateSurface(EDITOR)
    const labels: [Parameters<VimModeService['setEditorSubMode']>[0], string][] = [
      ['visual', 'VISUAL'],
      ['visual-line', 'V-LINE'],
      ['visual-block', 'V-BLOCK'],
    ]
    for (const [sub, label] of labels) {
      service.setEditorSubMode(sub)
      expect(status.records[0]?.entry).toMatchObject({ text: label })
      expect(context.get('vimVisualMode')).toBe(true)
      expect(context.get('vimNormalMode')).toBe(true)
    }
    service.setEditorSubMode('normal')
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
    expect(context.get('vimVisualMode')).toBe(false)
  })

  it('drops the visual sub-mode when the coarse mode changes', () => {
    const { service, context } = create()
    service.activateSurface(EDITOR)
    service.setEditorSubMode('visual')
    service.setMode(EDITOR.surfaceKey, 'insert')
    expect(service.getEditorSubMode(EDITOR.surfaceKey)).toBe('insert')
    service.setMode(EDITOR.surfaceKey, 'normal')
    expect(service.getEditorSubMode(EDITOR.surfaceKey)).toBe('normal')
    expect(context.get('vimVisualMode')).toBe(false)
  })

  it('ignores editor sub-modes on non-editor surfaces', () => {
    const { service, status } = create()
    service.activateSurface({ surfaceKey: 'list:1', kind: 'list', id: 'l', defaultMode: 'normal' })
    service.setEditorSubMode('visual')
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
  })

  it('updates an explicit editor sub-mode while a menu owns the active surface', () => {
    const { service, status, context } = create()
    service.activateSurface(EDITOR)
    service.setEditorSubMode('visual')
    expect(context.get('vimVisualMode')).toBe(true)

    service.activateSurface({
      surfaceKey: 'menu:1',
      kind: 'menu',
      id: 'menu',
      defaultMode: 'normal',
    })
    // The editor keeps reporting its own cleanup after the menu took focus.
    service.setEditorSubMode('normal', EDITOR.surfaceKey)
    expect(service.getEditorSubMode(EDITOR.surfaceKey)).toBe('normal')
    // The root keys still describe the menu, not the background editor.
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })

    service.activateSurface(EDITOR)
    expect(context.get('vimVisualMode')).toBe(false)
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
  })

  it('shows terminal Normal like editor Normal, with its own tooltip', () => {
    const { service, status } = create()
    service.activateSurface({
      surfaceKey: 'terminal:1',
      kind: 'terminal',
      id: 't',
      defaultMode: 'insert',
    })
    service.setMode('terminal:1', 'terminal-normal')
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
    expect(status.records[0]?.entry['tooltip']).toContain('terminal')
  })

  it('shows the terminal Visual sub-mode in the status bar', () => {
    const { service, status, context } = create()
    service.activateSurface({
      surfaceKey: 'terminal:1',
      kind: 'terminal',
      id: 't',
      defaultMode: 'insert',
    })
    service.setMode('terminal:1', 'terminal-normal')
    service.setSurfaceSubMode('visual', 'terminal:1')

    expect(status.records[0]?.entry).toMatchObject({ text: 'VISUAL' })
    expect(context.get('vimVisualMode')).toBe(true)

    service.setSurfaceSubMode('normal', 'terminal:1')
    expect(status.records[0]?.entry).toMatchObject({ text: 'NORMAL' })
    expect(context.get('vimVisualMode')).toBe(false)
  })

  it('shows Quick Pick filter / browse labels and keeps the existing context keys', () => {
    const { service, status, context } = create()
    service.activateSurface({
      surfaceKey: 'quickPick:1',
      kind: 'quickPick',
      id: 'quickPick:1',
      defaultMode: 'insert',
    })
    expect(status.records[0]?.entry).toMatchObject({ text: 'FILTER', icon: 'vim-insert' })
    expect(status.records[0]?.entry['tooltip']).toContain('Quick Pick')
    expect(status.records[0]?.entry['tooltip']).toContain('filter')
    expect(context.get('vimMode')).toBe('insert')
    expect(context.get('vimNormalMode')).toBe(false)
    expect(context.get('vimSurface')).toBe('quickPick')

    service.setMode('quickPick:1', 'normal')
    expect(status.records[0]?.entry).toMatchObject({ text: 'BROWSE', icon: 'vim-normal' })
    expect(status.records[0]?.entry['tooltip']).toContain('Quick Pick')
    expect(status.records[0]?.entry['tooltip']).toContain('brows')
    expect(context.get('vimMode')).toBe('normal')
    expect(context.get('vimNormalMode')).toBe(true)
    expect(context.get('vimSurface')).toBe('quickPick')
  })

  it('shows pending keys in a second entry, preferring the editor core', () => {
    const { service, status } = create()
    service.activateSurface(EDITOR)
    service.setSequencePendingKeys('<Space>w')
    const feedback = () => status.records.find((r) => r.entry['id'] === 'vim-feedback')
    expect(feedback()?.entry).toMatchObject({ text: '<Space>w' })
    service.setPendingKeys('2d')
    expect(service.pendingKeys).toBe('2d')
    expect(feedback()?.entry).toMatchObject({ text: '2d' })
    service.setPendingKeys('')
    service.setSequencePendingKeys('')
    expect(feedback()?.disposed).toBe(true)
  })

  it('shows an unsupported key for ~1.5s and throttles repeats', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())
    const { service, status } = create()
    service.activateSurface(EDITOR)
    const feedback = () => status.records.filter((r) => r.entry['id'] === 'vim-feedback')
    service.reportUnsupportedKey('x')
    expect(service.unsupportedKey).toBe('x')
    expect(feedback()[0]?.entry).toMatchObject({ text: 'Unsupported: x' })

    // Same key inside the throttle window: ignored, timer not restarted.
    vi.advanceTimersByTime(50)
    service.reportUnsupportedKey('x')
    vi.advanceTimersByTime(1450)
    expect(service.unsupportedKey).toBeUndefined()
    expect(feedback()[0]?.disposed).toBe(true)
  })

  it('shows the reported text verbatim: callers format tokens, the service does not', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())
    const { service } = create()
    service.activateSurface(EDITOR)
    service.reportUnsupportedKey('<C-d>')
    expect(service.unsupportedKey).toBe('<C-d>')
    vi.advanceTimersByTime(1600)
    // a raw editor key name is shown as-is, never re-parsed as a keymap token
    service.reportUnsupportedKey('F2')
    expect(service.unsupportedKey).toBe('F2')
    vi.advanceTimersByTime(1600)
    service.reportUnsupportedKey('delete')
    expect(service.unsupportedKey).toBe('delete')
  })

  it('ignores unsupported-key reports while vim is off, hidden or the key is empty', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())
    const off = create({ 'vim.enabled': false })
    off.service.activateSurface(EDITOR)
    off.service.reportUnsupportedKey('x')
    expect(off.service.unsupportedKey).toBeUndefined()

    const hidden = create({ 'vim.enabled': true, 'vim.showStatusBar': false })
    hidden.service.activateSurface(EDITOR)
    hidden.service.reportUnsupportedKey('x')
    expect(hidden.service.unsupportedKey).toBeUndefined()
    expect(hidden.status.records).toHaveLength(0)

    const empty = create()
    empty.service.activateSurface(EDITOR)
    empty.service.reportUnsupportedKey('')
    expect(empty.service.unsupportedKey).toBeUndefined()
  })

  it('cancels the unsupported-key timer on dispose', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())
    const { service } = create()
    service.activateSurface(EDITOR)
    service.reportUnsupportedKey('x')
    expect(vi.getTimerCount()).toBe(1)
    service.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows a yank summary for ~1.5s and resets the timer on repeated yanks', () => {
    vi.useFakeTimers()
    cleanups.push(() => vi.useRealTimers())
    const { service, status } = create()
    service.activateSurface(EDITOR)
    const yank = () => status.records.filter((record) => record.entry['id'] === 'vim-yank')

    service.reportYank({
      text: 'alpha\n',
      register: null,
      lineCount: 1,
      charCount: 5,
      surfaceKey: EDITOR.surfaceKey,
    })
    expect(yank()[0]?.entry).toMatchObject({
      text: 'Yanked 1 line · 5 chars · "0',
      tooltip: 'alpha',
    })

    vi.advanceTimersByTime(1000)
    service.reportYank({
      text: 'beta\ngamma\n',
      register: 'a',
      lineCount: 2,
      charCount: 9,
      surfaceKey: EDITOR.surfaceKey,
    })
    expect(yank().at(-1)?.entry).toMatchObject({ text: 'Yanked 2 lines · 9 chars · "a' })
    vi.advanceTimersByTime(1499)
    expect(yank().at(-1)?.disposed).toBe(false)
    vi.advanceTimersByTime(1)
    expect(yank().at(-1)?.disposed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores yank summaries when hidden, disabled or for another surface', () => {
    const yankOf = (status: ReturnType<typeof createStatusBar>) =>
      status.records.find((record) => record.entry['id'] === 'vim-yank')

    const hidden = create({ 'vim.enabled': true, 'vim.showStatusBar': false })
    hidden.service.activateSurface(EDITOR)
    hidden.service.reportYank({
      text: 'a',
      register: null,
      lineCount: 1,
      charCount: 1,
      surfaceKey: EDITOR.surfaceKey,
    })
    expect(hidden.status.records).toHaveLength(0)

    const disabled = create({ 'vim.enabled': true, 'vim.yankFeedback': false })
    disabled.service.activateSurface(EDITOR)
    disabled.service.reportYank({
      text: 'a',
      register: null,
      lineCount: 1,
      charCount: 1,
      surfaceKey: EDITOR.surfaceKey,
    })
    expect(yankOf(disabled.status)).toBeUndefined()

    const otherSurface = create()
    otherSurface.service.activateSurface(EDITOR)
    otherSurface.service.reportYank({
      text: 'a',
      register: null,
      lineCount: 1,
      charCount: 1,
      surfaceKey: 'terminal:1',
    })
    expect(yankOf(otherSurface.status)).toBeUndefined()
  })

  it('clears the yank summary when the active surface changes or the config turns it off', () => {
    const { service, status, config } = create()
    service.activateSurface(EDITOR)
    const yank = () => status.records.find((record) => record.entry['id'] === 'vim-yank')
    service.reportYank({
      text: 'alpha\n',
      register: null,
      lineCount: 1,
      charCount: 5,
      surfaceKey: EDITOR.surfaceKey,
    })
    expect(yank()?.disposed).toBe(false)

    service.activateSurface({ ...EDITOR, surfaceKey: 'editor:2:1', id: 'editor:2:1' })
    expect(yank()?.disposed).toBe(true)

    service.activateSurface(EDITOR)
    service.reportYank({
      text: 'alpha\n',
      register: null,
      lineCount: 1,
      charCount: 5,
      surfaceKey: EDITOR.surfaceKey,
    })
    config.set('vim.yankFeedback', false)
    config.fire('vim.yankFeedback')
    expect(yank()?.disposed).toBe(true)
  })

  it('clears feedback and which-key when the active surface changes', () => {
    const { service } = create()
    service.activateSurface(EDITOR)
    service.setSequencePendingKeys('g')
    service.setWhichKey({ prefix: 'g', items: [] })
    const listener = vi.fn()
    service.onDidChangeWhichKey(listener)
    service.activateSurface({ surfaceKey: 'list:1', kind: 'list', id: 'l', defaultMode: 'normal' })
    expect(service.pendingKeys).toBe('')
    expect(service.whichKey).toBeUndefined()
    expect(listener).toHaveBeenCalledWith(undefined)
  })

  it('follows vim.whichKey and clears an open list when turned off', () => {
    const { service, config } = create()
    expect(service.getWhichKeyEnabled()).toBe(true)
    service.activateSurface(EDITOR)
    service.setWhichKey({ prefix: '<Space>', items: [] })
    config.set('vim.whichKey', false)
    config.fire('vim.whichKey')
    expect(service.getWhichKeyEnabled()).toBe(false)
    expect(service.whichKey).toBeUndefined()
  })

  it('hides the status entry when vim.showStatusBar is false', () => {
    const { service, status, config } = create({ 'vim.enabled': true, 'vim.showStatusBar': false })
    service.activateSurface(EDITOR)
    expect(status.records).toHaveLength(0)
    config.set('vim.showStatusBar', true)
    config.fire('vim.showStatusBar')
    expect(status.records).toHaveLength(1)
  })

  it('shows a CAPS entry only in non-insert modes while Caps Lock is on', () => {
    const { service, status } = create()
    service.activateSurface(EDITOR)
    const caps = () => status.records.filter((record) => record.entry['id'] === 'vim-caps').at(-1)
    expect(caps()).toBeUndefined()

    service.reportCapsLock(true)
    expect(caps()?.entry).toMatchObject({
      id: 'vim-caps',
      text: '$(warning) CAPS',
      priority: 4998,
    })
    expect(caps()?.disposed).toBe(false)

    service.setMode(EDITOR.surfaceKey, 'insert')
    expect(caps()?.disposed).toBe(true)

    service.setMode(EDITOR.surfaceKey, 'normal')
    expect(caps()?.disposed).toBe(false)

    service.reportCapsLock(false)
    expect(caps()?.disposed).toBe(true)
  })

  it('shows CAPS for terminal Normal but not terminal Insert', () => {
    const { service, status } = create()
    const terminal = {
      surfaceKey: 'terminal:1',
      kind: 'terminal' as const,
      id: 'terminal:1',
      defaultMode: 'insert' as const,
    }
    service.activateSurface(terminal)
    service.reportCapsLock(true)
    const caps = () => status.records.filter((record) => record.entry['id'] === 'vim-caps').at(-1)
    expect(caps()).toBeUndefined()

    service.setMode(terminal.surfaceKey, 'terminal-normal')
    expect(caps()?.disposed).toBe(false)
  })

  it('hides CAPS when vim is off or the status bar is hidden', () => {
    const hidden = create({ 'vim.enabled': true, 'vim.showStatusBar': false })
    hidden.service.activateSurface(EDITOR)
    hidden.service.reportCapsLock(true)
    expect(hidden.status.records).toHaveLength(0)

    const off = create({ 'vim.enabled': false })
    off.service.activateSurface(EDITOR)
    off.service.reportCapsLock(true)
    expect(off.status.records).toHaveLength(0)
  })

  it('disposes the CAPS entry with the service', () => {
    const { service, status } = create()
    service.activateSurface(EDITOR)
    service.reportCapsLock(true)
    service.dispose()
    expect(status.records.find((record) => record.entry['id'] === 'vim-caps')?.disposed).toBe(true)
  })

  it('turns every context key off when vim is disabled', () => {
    const { service, context, config } = create()
    const setEnabled = (value: boolean) => {
      config.set('vim.enabled', value)
      config.fire('vim.enabled')
    }
    service.activateSurface(EDITOR)
    service.setEditorSubMode('visual')
    expect(context.get('vimNormalMode')).toBe(true)
    expect(context.get('vimVisualMode')).toBe(true)
    setEnabled(false)
    expect(context.get('vimEnabled')).toBe(false)
    expect(context.get('vimMode')).toBe('')
    expect(context.get('vimNormalMode')).toBe(false)
    expect(context.get('vimVisualMode')).toBe(false)
    expect(context.get('vimSurface')).toBe('')
    expect(context.get('vimSurfaceId')).toBe('')
    expect(service.getEnabled()).toBe(false)

    setEnabled(true)
    service.activateSurface({
      surfaceKey: 't:1',
      kind: 'terminal',
      id: 't',
      defaultMode: 'insert',
    })
    service.setMode('t:1', 'terminal-normal')
    expect(context.get('vimTerminalNormalMode')).toBe(true)
    setEnabled(false)
    expect(context.get('vimTerminalNormalMode')).toBe(false)
  })

  it('treats a surface switched off in settings as absent for the context keys', () => {
    const { service, context, config } = create()
    service.activateSurface(EDITOR)
    service.setEditorSubMode('visual')
    config.set('vim.surfaces.editor', false)
    config.fire('vim.surfaces.editor')
    expect(context.get('vimEnabled')).toBe(true)
    expect(context.get('vimMode')).toBe('')
    expect(context.get('vimNormalMode')).toBe(false)
    expect(context.get('vimVisualMode')).toBe(false)
    expect(context.get('vimSurface')).toBe('')

    config.set('vim.surfaces.editor', true)
    config.fire('vim.surfaces.editor')
    expect(context.get('vimNormalMode')).toBe(true)
    expect(context.get('vimSurface')).toBe('editor')

    service.activateSurface({
      surfaceKey: 't:1',
      kind: 'terminal',
      id: 't',
      defaultMode: 'insert',
    })
    service.setMode('t:1', 'terminal-normal')
    config.set('vim.surfaces.terminalNormalMode', false)
    config.fire('vim.surfaces.terminalNormalMode')
    expect(context.get('vimTerminalNormalMode')).toBe(false)
  })

  it('filters the keymap by surface and replaces the leader', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.leader': ',',
    })
    const lists = service.getEffectiveKeymap('list')
    const editor = service.getEffectiveKeymap('editor')
    expect(lists.some((entry) => entry.command === 'list.focusDown')).toBe(true)
    expect(editor.some((entry) => entry.command === 'list.focusDown')).toBe(false)
    const leader = lists.find((entry) => entry.id === 'leader.quickOpen')
    expect(leader?.keys).toEqual([',', 'f'])
  })

  it('keeps Ctrl+D as Vim half-page by default and opts in to add-next', () => {
    const base = create({ 'vim.enabled': true })
    expect(
      base.service
        .getEffectiveKeymap('editor')
        .some((entry) => entry.id === 'editor.multiCursor.addNext'),
    ).toBe(false)

    const { service, config } = create({
      'vim.enabled': true,
      'vim.multiCursor.ctrlD': 'addNext',
    })
    const entry = service
      .getEffectiveKeymap('editor')
      .find((candidate) => candidate.id === 'editor.multiCursor.addNext')
    expect(entry).toMatchObject({
      keys: ['ctrl+d'],
      command: 'editor.action.addSelectionToNextFindMatch',
      surfaces: ['editor'],
      when: 'vimNormalMode && !vimVisualMode',
    })
    expect(
      service
        .getEffectiveKeymap('list')
        .some((candidate) => candidate.id === 'editor.multiCursor.addNext'),
    ).toBe(false)

    config.set('vim.multiCursor.ctrlD', 'scroll')
    config.fire('vim.multiCursor.ctrlD')
    expect(
      service
        .getEffectiveKeymap('editor')
        .some((candidate) => candidate.id === 'editor.multiCursor.addNext'),
    ).toBe(false)
  })

  it('lets a user vim.keymap entry on ctrl+d win over the opt-in', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.multiCursor.ctrlD': 'addNext',
      'vim.keymap': [{ keys: ['ctrl+d'], command: 'user.myAddNext', surfaces: ['editor'] }],
    })
    const withCtrlD = service
      .getEffectiveKeymap('editor')
      .filter((entry) => entry.keys[0] === 'ctrl+d')
    expect(withCtrlD).toHaveLength(1)
    expect(withCtrlD[0]?.command).toBe('user.myAddNext')
  })

  it('lets vim.keymap override the opt-in by id and inherit its command', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.multiCursor.ctrlD': 'addNext',
      'vim.keymap': [{ id: 'editor.multiCursor.addNext', keys: ['ctrl+d'] }],
    })
    const withCtrlD = service
      .getEffectiveKeymap('editor')
      .filter((entry) => entry.keys[0] === 'ctrl+d')
    expect(withCtrlD).toHaveLength(1)
    expect(withCtrlD[0]).toMatchObject({
      id: 'editor.multiCursor.addNext',
      command: 'editor.action.addSelectionToNextFindMatch',
      surfaces: ['editor'],
    })
  })

  it('lets vim.keymap user entries replace defaults by id and append new ones', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.keymap': [
        { id: 'list.focusDown', keys: ['n'], command: 'user.down' },
        { id: 'user.custom', keys: ['<leader>', 'z'], command: 'user.z' },
      ],
    })
    const keymap = service.getEffectiveKeymap('list')
    expect(keymap.find((entry) => entry.id === 'list.focusDown')?.command).toBe('user.down')
    expect(keymap.find((entry) => entry.id === 'user.custom')?.keys).toEqual(['space', 'z'])
  })

  it('accepts core editor ids in vim.keymap without requiring a command', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.keymap': [
        { id: 'editor.nextChange', keys: [']', 'n'] },
        { id: 'editor.previousChange', keys: ['<leader>', 'N'] },
        { id: 'editor.nextDiagnostic', command: '-' },
      ],
    })
    expect(service.getUserKeymapIssues()).toEqual([])
    expect(service.getUserKeymap().map((item) => item.id)).toEqual([
      'editor.nextChange',
      'editor.previousChange',
      'editor.nextDiagnostic',
    ])
  })

  it('keeps the core editor defaults out of the merged keymap but merges aliases', () => {
    const { service } = create({ 'vim.enabled': true })
    const editor = service.getEffectiveKeymap('editor')
    expect(editor.some((entry) => entry.id === 'editor.nextChange')).toBe(false)
    expect(editor.some((entry) => entry.id === 'editor.nextDiagnostic')).toBe(false)

    const { service: overridden } = create({
      'vim.enabled': true,
      'vim.keymap': [{ id: 'editor.nextChange', keys: ['<leader>', 'N'] }],
    })
    const entry = overridden
      .getEffectiveKeymap('editor')
      .find((candidate) => candidate.id === 'editor.nextChange')
    expect(entry?.keys).toEqual(['space', 'N'])
    expect(entry?.command).toBe('workbench.action.editor.nextChange')
  })

  it('replaces the leader token in reserved keys', () => {
    const { service } = create({ 'vim.enabled': true, 'vim.leader': 'space' })
    expect(service.reservedKeys).toContain('space')
    expect(service.reservedKeys).not.toContain('<leader>')
  })

  it('lets an empty vim.reservedKeys clear the reserved set', () => {
    const { service } = create({ 'vim.enabled': true, 'vim.reservedKeys': [] })
    expect(service.reservedKeys).toEqual([])
  })

  it('falls back to the defaults when vim.reservedKeys is not an array', () => {
    const { service } = create({ 'vim.enabled': true, 'vim.reservedKeys': 'escape' })
    expect(service.reservedKeys.length).toBeGreaterThan(0)
  })

  it('caches the effective keymap until configuration changes', () => {
    const { service, config } = create({ 'vim.enabled': true })
    const first = service.getEffectiveKeymap('list')
    expect(service.getEffectiveKeymap('list')).toBe(first)

    config.set('vim.leader', ',')
    config.fire('vim.leader')
    const next = service.getEffectiveKeymap('list')
    expect(next).not.toBe(first)
    expect(next.find((entry) => entry.id === 'leader.quickOpen')?.keys).toEqual([',', 'f'])
  })

  it('honours per-surface switches', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.surfaces.lists': false,
      'vim.surfaces.tabs': false,
      'vim.surfaces.activityBar': false,
      'vim.surfaces.terminalNormalMode': false,
    })
    expect(service.isSurfaceEnabled('list')).toBe(false)
    expect(service.isSurfaceEnabled('tabs')).toBe(false)
    expect(service.isSurfaceEnabled('activityBar')).toBe(false)
    expect(service.isSurfaceEnabled('terminal')).toBe(false)
    expect(service.isSurfaceEnabled('editor')).toBe(true)
  })

  it('follows vim.surfaces.editor for the empty editor area', () => {
    const { service, config } = create({ 'vim.enabled': true })
    expect(service.isSurfaceEnabled('editorArea')).toBe(true)
    config.set('vim.surfaces.editor', false)
    config.fire('vim.surfaces.editor')
    expect(service.isSurfaceEnabled('editorArea')).toBe(false)
  })

  it('follows vim.surfaces.lists for the Quick Pick surface', () => {
    const { service, config } = create({ 'vim.enabled': true })
    expect(service.isSurfaceEnabled('quickPick')).toBe(true)
    config.set('vim.surfaces.lists', false)
    config.fire('vim.surfaces.lists')
    expect(service.isSurfaceEnabled('quickPick')).toBe(false)
    expect(service.isSurfaceEnabled('list')).toBe(false)
    config.set('vim.surfaces.lists', true)
    config.fire('vim.surfaces.lists')
    expect(service.isSurfaceEnabled('quickPick')).toBe(true)
  })

  it('has its own switch for the workbench fallback', () => {
    const { service, config } = create({ 'vim.enabled': true })
    expect(service.isSurfaceEnabled('fallback')).toBe(true)
    config.set('vim.surfaces.editor', false)
    config.fire('vim.surfaces.editor')
    expect(service.isSurfaceEnabled('fallback')).toBe(true)
    config.set('vim.surfaces.fallback', false)
    config.fire('vim.surfaces.fallback')
    expect(service.isSurfaceEnabled('fallback')).toBe(false)
  })

  describe('surface keymaps', () => {
    const SURFACE: readonly IVimKeymapEntry[] = [
      { id: 'x.focusSearch', keys: ['/'], command: 'workbench.action.focusSettingsSearch' },
    ]

    it('merges a surface keymap first and tags it', () => {
      const { service } = create()
      const merged = service.getEffectiveKeymap('list', SURFACE)
      expect(merged[0]).toMatchObject({ id: 'x.focusSearch', scope: 'surface' })
      expect(merged.some((entry) => entry.command === 'list.focusDown')).toBe(true)
      expect(service.getEffectiveKeymap('list').some((entry) => entry.id === 'x.focusSearch')).toBe(
        false,
      )
    })

    it('caches per array identity and per configuration', () => {
      const { service, config } = create()
      const first = service.getEffectiveKeymap('list', SURFACE)
      expect(service.getEffectiveKeymap('list', SURFACE)).toBe(first)
      // an equal-but-new array is a different cache key (surfaces must keep theirs stable)
      expect(service.getEffectiveKeymap('list', [...SURFACE])).not.toBe(first)

      config.set('vim.leader', ',')
      config.fire('vim.leader')
      expect(service.getEffectiveKeymap('list', SURFACE)).not.toBe(first)
    })

    it('treats an empty surface keymap as none', () => {
      const { service } = create()
      expect(service.getEffectiveKeymap('list', [])).toBe(service.getEffectiveKeymap('list'))
    })

    it('isolates the Quick Pick keymap from generic tables, leader and app chords', () => {
      const { service } = create({
        'vim.enabled': true,
        'vim.keymap': [
          { id: 'quickPick.focusDown', keys: ['n'] },
          { keys: ['<leader>', 'z'], command: 'user.leader', surfaces: ['quickPick'] },
          { keys: ['x'], command: 'user.listOnly', surfaces: ['list'] },
          { id: 'quickPick.close.q', command: '-' },
        ],
      })
      const merged = service.getEffectiveKeymap('quickPick', quickPickVimKeymap)
      expect(
        merged.every(
          (entry) =>
            entry.id.startsWith('quickPick.') ||
            entry.id === 'user.leader' ||
            entry.id.startsWith('user.'),
        ),
      ).toBe(true)
      expect(merged.find((entry) => entry.id === 'quickPick.focusDown')).toMatchObject({
        keys: ['n'],
        command: 'list.focusDown',
        scope: 'surface',
      })
      expect(merged.some((entry) => entry.id === 'quickPick.close.q')).toBe(false)
      expect(merged.some((entry) => entry.command === 'user.listOnly')).toBe(false)
      expect(merged.find((entry) => entry.command === 'user.leader')?.keys).toEqual(['space', 'z'])
      // No generic list / menu / overlay keys, leader chords or global navigation.
      for (const id of ['list.focusLeft', 'list.contextMenu', 'leader.quickOpen', 'nav.back']) {
        expect(
          merged.some((entry) => entry.id === id),
          id,
        ).toBe(false)
      }
      expect(merged.some((entry) => entry.keys[0] === 'ctrl+o')).toBe(false)
      // Other kinds keep their full merged table.
      const list = service.getEffectiveKeymap('list')
      expect(list.some((entry) => entry.id === 'list.focusDown')).toBe(true)
      expect(list.some((entry) => entry.id === 'leader.quickOpen')).toBe(true)
      expect(list.some((entry) => entry.id === 'nav.back')).toBe(true)
    })

    it('returns no generic defaults for Quick Pick without a surface keymap', () => {
      const { service } = create()
      expect(service.getEffectiveKeymap('quickPick')).toEqual([])
    })
  })

  describe('vim.keymap problems', () => {
    const spyWarn = () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      cleanups.push(() => warn.mockRestore())
      return warn
    }

    it('warns once per problem across reloads, and keeps listing them', () => {
      const warn = spyWarn()
      const { service, config } = create({
        'vim.enabled': true,
        'vim.keymap': [{ id: 'u', keys: ['ctrl+'], command: 'a.b' }],
      })
      expect(service.getUserKeymapIssues()).toHaveLength(1)
      expect(warn).toHaveBeenCalledTimes(1)

      config.fire('vim.keymap')
      config.fire('vim.keymap')
      expect(service.getUserKeymapIssues()).toHaveLength(1)
      expect(warn).toHaveBeenCalledTimes(1)

      config.set('vim.keymap', [{ id: 'u', keys: ['ctrl+'], command: 'a.b' }, 'oops'])
      config.fire('vim.keymap')
      expect(service.getUserKeymapIssues()).toHaveLength(2)
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('exposes the parsed items for diagnostics', () => {
      const { service } = create({
        'vim.enabled': true,
        'vim.keymap': [
          { id: 'list.focusDown', keys: ['n'] },
          { id: 'list.delete', command: '-' },
        ],
      })
      expect(service.getUserKeymap()).toHaveLength(2)
    })

    it('accepts quickPick in vim.keymap surfaces', () => {
      const { service } = create({
        'vim.enabled': true,
        'vim.keymap': [{ id: 'user.qp', keys: ['x'], command: 'user.qp', surfaces: ['quickPick'] }],
      })
      expect(service.getUserKeymapIssues()).toEqual([])
      expect(service.getUserKeymap().find((item) => item.id === 'user.qp')?.surfaces).toEqual([
        'quickPick',
      ])
    })
  })

  describe('vim.leader', () => {
    const spyWarn = () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      cleanups.push(() => warn.mockRestore())
      return warn
    }

    it.each([
      ['space', 'space'],
      ['Space', 'space'],
      ['<space>', 'space'],
      ['<Space>', 'space'],
      [' ', 'space'],
      [' Space ', 'space'],
      [',', ','],
      ['S', 'S'],
      ['ctrl+x', 'ctrl+x'],
    ])('normalizes %j to %j', (raw, expected) => {
      const warn = spyWarn()
      const { service } = create({ 'vim.enabled': true, 'vim.leader': raw })
      expect(service.getLeader()).toBe(expected)
      expect(warn).not.toHaveBeenCalled()
    })

    it.each([[''], ['   '], ['bogus'], ['<>'], ['ctrl+'], [3], [['space']]])(
      'falls back to space and warns once for %j',
      (raw) => {
        const warn = spyWarn()
        const { service, config } = create({ 'vim.enabled': true, 'vim.leader': raw })
        expect(service.getLeader()).toBe('space')
        expect(warn).toHaveBeenCalledTimes(1)
        config.fire('vim.leader')
        expect(warn).toHaveBeenCalledTimes(1)
      },
    )

    it('uses the default silently when unset', () => {
      const warn = spyWarn()
      const { service } = create({ 'vim.enabled': true })
      expect(service.getLeader()).toBe('space')
      expect(warn).not.toHaveBeenCalled()
    })

    it('feeds the normalized leader into the keymap and the reserved keys', () => {
      const { service } = create({ 'vim.enabled': true, 'vim.leader': '<Space>' })
      expect(
        service.getEffectiveKeymap('list').find((entry) => entry.id === 'leader.quickOpen')?.keys,
      ).toEqual(['space', 'f'])
      expect(service.reservedKeys).toContain('space')
    })
  })
})

describe('VimModeService editor keymap issues', () => {
  it('merges editor-core compile problems with parse issues and dedupes across owners', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.keymap': [{ keys: ['j'], command: 'custom.j', surfaces: ['list'] }],
    })
    const parseIssues = service.getUserKeymapIssues()
    expect(parseIssues).toHaveLength(1)
    expect(parseIssues[0]).toContain('list.focusDown')

    const first = {}
    const second = {}
    service.setEditorKeymapIssues?.(first, ['core issue'])
    service.setEditorKeymapIssues?.(second, ['core issue', 'second issue'])
    expect(service.getUserKeymapIssues()).toEqual([...parseIssues, 'core issue', 'second issue'])

    service.clearEditorKeymapIssues?.(first)
    expect(service.getUserKeymapIssues()).toEqual([...parseIssues, 'core issue', 'second issue'])

    service.setEditorKeymapIssues?.(second, [])
    expect(service.getUserKeymapIssues()).toEqual(parseIssues)
  })

  it('keeps built-in precedence for a colliding new entry and lets an id override replace it', () => {
    const { service } = create({
      'vim.enabled': true,
      'vim.keymap': [{ keys: ['j'], command: 'custom.j', surfaces: ['list'] }],
    })
    const keymap = service.getEffectiveKeymap('list')
    const onJ = keymap.filter((entry) => entry.keys.length === 1 && entry.keys[0] === 'j')
    expect(onJ[0]?.id).toBe('list.focusDown')
    expect(onJ[0]?.command).toBe('list.focusDown')

    const { service: overridden } = create({
      'vim.enabled': true,
      'vim.keymap': [{ id: 'list.focusDown', keys: ['j'], command: 'custom.down' }],
    })
    expect(overridden.getUserKeymapIssues()).toEqual([])
    expect(
      overridden.getEffectiveKeymap('list').find((e) => e.id === 'list.focusDown')?.command,
    ).toBe('custom.down')
  })
})
