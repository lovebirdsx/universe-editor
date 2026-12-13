/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Controller-level flash flows: the prompt owns pattern keys, direct sessions own
 *  label keys, and each mode falls back to the original behavior when flash does
 *  not apply.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTextEditor, createVimHarness } from './fakeVimEditor.js'
import { resetVimInputMethodForTests } from '../../../../services/inputMethod/vimInputMethod.js'
import { resetVimSessionForTests } from '../vimSession.js'
import type { VimEditorSelection } from '../vimTypes.js'
import type { FlashEditorEntry } from '../flash/flashHost.js'

function caret(line: number, column: number): VimEditorSelection {
  return {
    startLineNumber: line,
    startColumn: column,
    endLineNumber: line,
    endColumn: column,
    selectionStartLineNumber: line,
    selectionStartColumn: column,
    positionLineNumber: line,
    positionColumn: column,
  }
}

function flashOptions(): {
  flash: { getEditors: () => readonly FlashEditorEntry[] }
} {
  return { flash: { getEditors: () => [] } }
}

function makeVisible(editor: { getContainerDomNode(): HTMLElement }): void {
  Object.defineProperty(editor.getContainerDomNode(), 'getBoundingClientRect', {
    value: () => ({ width: 400, height: 300, top: 0, left: 0, right: 400, bottom: 300 }),
  })
}

function patternInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('.vim-flash-input')
  if (input === null) throw new Error('flash prompt input is missing')
  return input
}

function searchInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('.vim-search-input')
  if (input === null) throw new Error('search input is missing')
  return input
}

function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function press(target: EventTarget, key: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

describe('flash in the Vim controller', () => {
  beforeEach(() => {
    resetVimSessionForTests()
    resetVimInputMethodForTests()
  })

  it('suspends the English hold while the s pattern box owns focus', async () => {
    const { fake, keys, inputMethod } = createVimHarness(['foo foo'], {
      controller: flashOptions(),
    })
    keys('s')

    // The prompt focuses a real <input>; the fake editor reports the text blur itself.
    fake.blur()
    await vi.waitFor(() => expect(inputMethod.suspend).toHaveBeenCalledTimes(1))
    expect(inputMethod.restore).not.toHaveBeenCalled()

    // Back on the Normal surface, English is held again without touching the restore target.
    fake.focus()
    await vi.waitFor(() => expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(2))
  })

  it('releases English when the box is clicked away without returning focus', async () => {
    const { fake, keys, inputMethod } = createVimHarness(['foo foo'], {
      controller: flashOptions(),
    })
    keys('s')
    fake.blur()
    await vi.waitFor(() => expect(inputMethod.suspend).toHaveBeenCalledTimes(1))

    // Clicking another surface blurs the input: the session is cancelled and the
    // editor never gets focus back, so the suspended English must be returned.
    const input = patternInput(fake.editor.getContainerDomNode())
    input.dispatchEvent(new Event('blur'))
    await vi.waitFor(() => expect(inputMethod.restore).toHaveBeenCalledTimes(1))

    fake.focus()
    await vi.waitFor(() => expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(2))
  })

  it('keeps the pre-Normal input method in the s pattern box when the setting is off', async () => {
    const { fake, keys, inputMethod } = createVimHarness(['foo foo'], {
      controller: flashOptions(),
      config: { 'vim.flash.englishInputMethod': false },
    })
    keys('s')
    fake.blur()
    await vi.waitFor(() => expect(inputMethod.restore).toHaveBeenCalledTimes(1))
    expect(inputMethod.suspend).not.toHaveBeenCalled()
  })

  it('restores the input method when the setting is turned off while the box is open', async () => {
    const { fake, keys, inputMethod, config } = createVimHarness(['foo foo'], {
      controller: flashOptions(),
    })
    keys('s')
    fake.blur()
    await vi.waitFor(() => expect(inputMethod.suspend).toHaveBeenCalledTimes(1))

    config.set('vim.flash.englishInputMethod', false)
    config.fire('vim.flash.englishInputMethod')
    await vi.waitFor(() => expect(inputMethod.restore).toHaveBeenCalledTimes(1))
  })

  it('jumps to the picked s target', () => {
    const { fake, keys } = createVimHarness(['foo bar foo', 'baz foo'], {
      controller: flashOptions(),
    })
    keys('s')
    const input = patternInput(fake.editor.getContainerDomNode())
    typeInto(input, 'foo')
    press(input, 'Tab')
    press(input, 'd')

    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
    expect(input.isConnected).toBe(false)
    expect(fake.decorationCollections().at(-1)?.clearCalls).toBe(1)
  })

  it('applies an operator from the cursor to the picked match', () => {
    const { fake, keys } = createVimHarness(['a b c d e', 'x'], {
      controller: flashOptions(),
    })
    keys('dr')
    const input = patternInput(fake.editor.getContainerDomNode())
    typeInto(input, 'e')
    press(input, 'Tab')
    press(input, 'a')

    expect(fake.lines()).toEqual(['', 'x'])
  })

  it('labels f when several matches are visible, jumping to the first', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('fa')

    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    keys('a')
    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
    keys(';')
    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
  })

  it('records f even when the label session is cancelled, so ; still repeats it', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('fa')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    keys('<Esc>')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    keys(';')

    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
  })

  it('Enter keeps the first target after the automatic jump', () => {
    const { fake, keys } = createVimHarness(['axxaxxa'], { controller: flashOptions() })
    keys('$')
    keys('Fa')
    expect(fake.cursor()).toEqual({ line: 1, column: 4 })
    keys('<CR>')

    expect(fake.cursor()).toEqual({ line: 1, column: 4 })
  })

  it('labels * word matches and records the search', () => {
    const { fake, keys } = createVimHarness(['foo foo foo'], { controller: flashOptions() })
    keys('*')
    keys('s')

    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
  })

  it('does not label the word under the cursor', () => {
    const { fake, keys } = createVimHarness(['foo foo foo'], { controller: flashOptions() })
    keys('*')

    // The origin word is not a target: the first label already lands on the next match.
    const labels = [
      ...fake.editor.getContainerDomNode().querySelectorAll<HTMLElement>('.vim-flash-label'),
    ]
    expect(labels.map((label) => label.style.left)).toEqual(['32px', '64px'])
    keys('a')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
  })

  it('jumps to the only other occurrence of the word under the cursor with #', () => {
    const { fake, keys } = createVimHarness(
      [
        "import { app } from 'electron'",
        '',
        'declare const __APP_VERSION__: string',
        '',
        'export function getAppVersion(): string {',
        '  return app.isPackaged ? app.getVersion() : __APP_VERSION__',
        '}',
      ],
      { controller: flashOptions() },
    )
    fake.setCursor(3, 21)

    // A single other match is not worth labels: flash steps aside and `#` jumps there.
    keys('#')
    expect(fake.cursor()).toEqual({ line: 6, column: 46 })
    expect(fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label')).toHaveLength(0)
  })

  it('jumps into another visible split', () => {
    const second = createTextEditor(['foo foo'], document)
    makeVisible(second.editor)
    const options = {
      flash: {
        getEditors: (): readonly FlashEditorEntry[] => [{ editor: second.editor }],
      },
    }
    const { fake, keys } = createVimHarness(['foo'], { controller: options })
    makeVisible(fake.editor)
    keys('s')
    const input = patternInput(fake.editor.getContainerDomNode())
    typeInto(input, 'foo')
    press(input, 'Tab')
    press(input, 's')

    expect(second.cursor()).toEqual({ line: 1, column: 5 })
    expect(fake.cursor()).toEqual({ line: 1, column: 1 })
  })

  it('enters the label stage from the search box and commits the pick', () => {
    const { fake, keys } = createVimHarness(['foo foo'], { controller: flashOptions() })
    keys('/')
    const input = searchInput(fake.editor.getContainerDomNode())
    typeInto(input, 'foo')
    press(input, 'Tab')
    press(input, 's')

    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    expect((input.closest('.vim-search-widget') as HTMLElement | null)?.hidden).toBe(true)

    // The picked pattern becomes the last search, so `n` keeps walking matches.
    keys('n')
    expect(fake.cursor()).toEqual({ line: 1, column: 1 })
  })

  it('ignores an invalid label in the search box instead of dropping the session', () => {
    const { fake, keys } = createVimHarness(['foo foo'], { controller: flashOptions() })
    keys('/')
    const input = searchInput(fake.editor.getContainerDomNode())
    typeInto(input, 'foo')
    press(input, 'Tab')
    press(input, 'z')
    press(input, 's')

    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
  })

  it('clears match decorations and the overlay when a session is cancelled', () => {
    const { fake, keys } = createVimHarness(['foo foo foo'], { controller: flashOptions() })
    keys('s')
    const container = fake.editor.getContainerDomNode()
    const input = patternInput(container)
    typeInto(input, 'foo')
    press(input, 'Tab')

    const collection = fake.decorationCollections().at(-1)
    expect(collection).toBeDefined()
    expect(collection!.setCalls.length).toBeGreaterThan(0)
    expect(collection!.clearCalls).toBe(0)

    press(input, 'Escape')

    expect(collection!.clearCalls).toBe(1)
    expect(container.querySelector('.vim-flash-overlay')).toBeNull()
  })

  it('covers each match with its label', () => {
    const { fake, keys } = createVimHarness(['foo foo', 'foo foo'], {
      controller: flashOptions(),
    })
    keys('s')
    const container = fake.editor.getContainerDomNode()
    const input = patternInput(container)
    typeInto(input, 'foo')
    press(input, 'Tab')

    // Fake geometry: top = (line - 1) * 20, height = 20, left = (column - 1) * 8.
    const labels = [...container.querySelectorAll<HTMLElement>('.vim-flash-label')]
    expect(labels.map((label) => label.style.top)).toEqual(['0px', '0px', '20px', '20px'])
    expect(labels.map((label) => label.style.height)).toEqual(['20px', '20px', '20px', '20px'])
    expect(labels.map((label) => label.style.left)).toEqual(['0px', '32px', '0px', '32px'])
  })

  it('anchors t labels to the matched character, not the landing cell', () => {
    const { fake, keys } = createVimHarness(['xa xa xa'], { controller: flashOptions() })
    keys('ta')

    // The nearest match is adjacent to the cursor, so native `t` is a no-op.
    expect(fake.cursor()).toEqual({ line: 1, column: 1 })
    const labels = [
      ...fake.editor.getContainerDomNode().querySelectorAll<HTMLElement>('.vim-flash-label'),
    ]
    expect(labels).toHaveLength(2)
    expect(labels.map((label) => label.style.left)).toEqual(['32px', '56px'])
  })

  it('passes a non-label key to Vim after the automatic jump', () => {
    const { fake, keys, callbacks, vim } = createVimHarness(['a x a x a'], {
      controller: flashOptions(),
    })
    keys('fa')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })

    keys('i')
    expect(vim.getMode('editor:test', 'normal')).toBe('insert')
    expect(callbacks.onUnsupportedKey).not.toHaveBeenCalled()

    keys('<Esc>')
  })

  it('recalculates the labels for the remaining matches', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('fa')

    const container = fake.editor.getContainerDomNode()
    expect(container.querySelectorAll('.vim-flash-label').length).toBe(1)
    expect(container.querySelector('.vim-flash-label')?.textContent).toBe('a')

    // The single remaining match takes the canonical first label, so `a` picks it.
    keys('a')
    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
  })

  it('passes ; to Vim so the find repeats right away', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('fa')
    keys(';')

    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
    expect(fake.editor.getContainerDomNode().querySelector('.vim-flash-overlay')).toBeNull()
  })

  it('keeps the cursor on the first target after Escape', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('fa')
    keys('<Esc>')

    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    expect(fake.editor.getContainerDomNode().querySelector('.vim-flash-overlay')).toBeNull()
  })

  it('lets the workbench engine take a leader stroke after the automatic jump', () => {
    const { fake, keys, controller } = createVimHarness(['a x a x a'], {
      controller: flashOptions(),
    })
    keys('fa')
    // The land happened and no label was typed: the next stroke may be a command.
    expect(controller.isAwaitingCharArg()).toBe(false)

    controller.releaseForEngine()
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    expect(fake.editor.getContainerDomNode().querySelector('.vim-flash-overlay')).toBeNull()
  })

  it('keeps the keys when the jump is off or a label was typed', () => {
    const waiting = createVimHarness(['a x a x a'], {
      controller: flashOptions(),
      config: { 'vim.flash.find.jumpToFirst': false },
    })
    waiting.keys('fa')
    expect(waiting.controller.isAwaitingCharArg()).toBe(true)

    const typing = createVimHarness(['a x a x a x a x a'], {
      controller: flashOptions(),
      config: { 'vim.flash.labelChars': 'ab' },
    })
    typing.keys('fa')
    typing.keys('a')
    expect(typing.controller.isAwaitingCharArg()).toBe(true)
  })

  it('still swallows an invalid key after a label prefix was typed', () => {
    const { fake, keys, vim } = createVimHarness(['a x a x a x a x a'], {
      controller: flashOptions(),
      config: { 'vim.flash.labelChars': 'ab' },
    })
    keys('fa')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
    // The landed target is gone; the three alternatives get fresh labels and `a`
    // is only a prefix of some of them.
    expect(fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length).toBe(3)

    keys('a')
    keys('i')
    expect(vim.getMode('editor:test', 'normal')).toBe('normal')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })

    keys('i')
    expect(vim.getMode('editor:test', 'normal')).toBe('insert')
    keys('<Esc>')
  })

  it('restores the waiting-label behaviour when jumpToFirst is off', () => {
    const { fake, keys, vim } = createVimHarness(['a x a x a'], {
      controller: flashOptions(),
      config: { 'vim.flash.find.jumpToFirst': false },
    })
    keys('fa')

    expect(fake.cursor()).toEqual({ line: 1, column: 1 })
    expect(fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length).toBe(2)

    keys('i')
    expect(vim.getMode('editor:test', 'normal')).toBe('normal')
    expect(fake.cursor()).toEqual({ line: 1, column: 1 })

    keys(';')
    expect(fake.cursor()).toEqual({ line: 1, column: 5 })
  })

  it('still picks a label when jumpToFirst is off', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], {
      controller: flashOptions(),
      config: { 'vim.flash.find.jumpToFirst': false },
    })
    keys('fa')
    keys('s')

    expect(fake.cursor()).toEqual({ line: 1, column: 9 })
  })

  it('leaves single matches, counts and operators on the native path', () => {
    const single = createVimHarness(['a x a'], { controller: flashOptions() })
    single.keys('fa')
    expect(single.fake.cursor()).toEqual({ line: 1, column: 5 })
    expect(
      single.fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length,
    ).toBe(0)

    const counted = createVimHarness(['a x a x a'], { controller: flashOptions() })
    counted.keys('2fa')
    expect(counted.fake.cursor()).toEqual({ line: 1, column: 9 })
    expect(
      counted.fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length,
    ).toBe(0)

    const operator = createVimHarness(['a x a x a'], { controller: flashOptions() })
    operator.keys('dfa')
    expect(operator.fake.lines()).toEqual([' x a'])
    expect(
      operator.fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length,
    ).toBe(0)
  })

  it('leaves multi-cursor find motions on the native path', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    fake.editor.setSelections([caret(1, 1), caret(1, 5)])

    keys('fa')

    expect(fake.cursors()).toEqual([
      { line: 1, column: 5 },
      { line: 1, column: 9 },
    ])
    expect(fake.editor.getContainerDomNode().querySelectorAll('.vim-flash-label').length).toBe(0)
  })

  it('extends the Visual selection to the first target', () => {
    const { fake, keys } = createVimHarness(['a x a x a'], { controller: flashOptions() })
    keys('vfa')

    expect(fake.selection()).toEqual({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 6,
    })
    keys('<Esc>')
    expect(fake.selection()).toEqual({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 6,
    })
  })

  it('jumps backwards for F and lands before T targets', () => {
    const backward = createVimHarness(['XaXaX'], { controller: flashOptions() })
    backward.keys('$')
    backward.keys('FX')
    expect(backward.fake.cursor()).toEqual({ line: 1, column: 3 })
    backward.keys('a')
    expect(backward.fake.cursor()).toEqual({ line: 1, column: 1 })

    const till = createVimHarness(['XaXaX'], { controller: flashOptions() })
    till.keys('$')
    till.keys('TX')
    expect(till.fake.cursor()).toEqual({ line: 1, column: 4 })

    const forwardTill = createVimHarness(['abXcdXe'], { controller: flashOptions() })
    forwardTill.keys('tX')
    expect(forwardTill.fake.cursor()).toEqual({ line: 1, column: 2 })
  })
})
