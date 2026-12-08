import { afterEach, describe, expect, it } from 'vitest'
import { ContextKeyService, KeybindingsRegistry, type IDisposable } from '@universe-editor/platform'
import {
  formatChord,
  formatKey,
  resolveActiveShortcut,
  resolveShortcut,
} from '../keybindingFormat.js'

describe('keybindingFormat', () => {
  it('formats simple key with capitalized modifiers', () => {
    expect(formatKey('ctrl+s')).toBe('Ctrl+S')
    expect(formatKey('ctrl+shift+p')).toBe('Ctrl+Shift+P')
    expect(formatKey('alt+ctrl+g')).toBe('Ctrl+Alt+G')
  })

  it('maps meta to Cmd for mac display', () => {
    expect(formatKey('meta+k')).toBe('Cmd+K')
  })

  it('formats multi-letter key names (Enter / Escape / F1)', () => {
    expect(formatKey('enter')).toBe('Enter')
    expect(formatKey('f1')).toBe('F1')
  })

  it('formats a 2-stroke chord with space separator', () => {
    expect(formatChord(['ctrl+k', 'ctrl+s'])).toBe('Ctrl+K Ctrl+S')
  })

  it('formats a single-element chord like a plain key', () => {
    expect(formatChord(['ctrl+,'])).toBe('Ctrl+,')
  })
})

describe('resolveShortcut', () => {
  const disposables: IDisposable[] = []
  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
  })

  it('returns formatted key for a registered single-key binding', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+k', command: 'test.single' }),
    )
    expect(resolveShortcut('test.single')).toBe('Ctrl+K')
  })

  it('labels only a shortcut that would actually dispatch in the supplied editor context', () => {
    const context = new ContextKeyService()
    const command = 'test.scopedShortcut'
    const when = 'editorTextFocus'
    disposables.push(context)
    disposables.push(KeybindingsRegistry.registerKeybinding({ command, key: 'f12' }))
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ command, chords: ['ctrl+k', 'g'], when }),
    )
    expect(resolveActiveShortcut(command, context)).toBe('F12')
    context.set('editorTextFocus', true)
    expect(resolveActiveShortcut(command, context)).toBe('Ctrl+K G')
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        command: 'test.other',
        chords: ['ctrl+k', 'g'],
        when,
      }),
    )
    expect(resolveActiveShortcut(command, context)).toBe('F12')
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ command, key: 'f12', isNegated: true }),
    )
    expect(resolveActiveShortcut(command, context)).toBeUndefined()
  })

  it('returns formatted chord for a chord binding', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        chords: ['ctrl+k', 'ctrl+s'],
        command: 'test.chord',
      }),
    )
    expect(resolveShortcut('test.chord')).toBe('Ctrl+K Ctrl+S')
  })

  it('returns undefined for an unregistered command', () => {
    expect(resolveShortcut('test.notexist')).toBeUndefined()
  })

  it('ignores negated bindings', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+k',
        command: 'test.neg',
        isNegated: true,
      }),
    )
    expect(resolveShortcut('test.neg')).toBeUndefined()
  })

  it('suppresses a positive binding removed by a same-key negation', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+k', command: 'test.removed' }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+k',
        command: 'test.removed',
        isNegated: true,
      }),
    )
    expect(resolveShortcut('test.removed')).toBeUndefined()
  })

  it('keeps a positive binding when the negation targets a different key', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+k', command: 'test.partial' }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({
        key: 'ctrl+j',
        command: 'test.partial',
        isNegated: true,
      }),
    )
    expect(resolveShortcut('test.partial')).toBe('Ctrl+K')
  })

  it('prefers the most recently registered binding when there are multiple', () => {
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+1', command: 'test.multi' }),
    )
    disposables.push(
      KeybindingsRegistry.registerKeybinding({ key: 'ctrl+2', command: 'test.multi' }),
    )
    expect(resolveShortcut('test.multi')).toBe('Ctrl+2')
  })
})
