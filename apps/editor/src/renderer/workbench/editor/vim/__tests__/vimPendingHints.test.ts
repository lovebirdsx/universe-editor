/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { resolveUserEditorEntries } from '../../../../services/vim/vimKeymapMerge.js'
import { buildPrefixTables, reduceVimKey } from '../vimKeymap.js'
import { PREFIX_TABLES } from '../vimKeymap.js'
import { computeVimPendingHint } from '../vimPendingHints.js'
import { vimCoreContextKey, type VimCoreUserMapping } from '../vimUserKeymap.js'
import { compileVimCoreUserKeymap } from '../vimUserKeymapCompile.js'
import { INITIAL_VIM_STATE, type VimKeyInput, type VimState } from '../vimTypes.js'

function press(state: VimState, key: string): VimState {
  const input: VimKeyInput = { key, ctrl: false, alt: false, meta: false, shift: false }
  return reduceVimKey(state, input).state
}

function after(keys: string): VimState {
  let state = INITIAL_VIM_STATE
  for (const key of keys) state = press(state, key)
  return state
}

function keysOf(state: VimState): string[] {
  return computeVimPendingHint(state)?.items.map((item) => item.key) ?? []
}

describe('computeVimPendingHint', () => {
  it('has nothing to list while idle, in Insert, or for a bare count / register / char argument', () => {
    expect(computeVimPendingHint(INITIAL_VIM_STATE)).toBeUndefined()
    expect(computeVimPendingHint({ ...INITIAL_VIM_STATE, mode: 'insert' })).toBeUndefined()
    expect(computeVimPendingHint(after('3'))).toBeUndefined()
    expect(computeVimPendingHint(after('"a'))).toBeUndefined()
    expect(computeVimPendingHint(after('f'))).toBeUndefined()
    expect(computeVimPendingHint(after('r'))).toBeUndefined()
  })

  it('lists the whole Normal g table with registry descriptions', () => {
    const hint = computeVimPendingHint(after('g'))
    expect(hint?.prefix).toBe('g')
    expect(hint?.items).toHaveLength(17)
    expect(hint?.items.find((item) => item.key === 'g')?.title).toBe('First line (or line N)')
    expect(hint?.items.find((item) => item.key === '~')?.title).toBe('Toggle case')
    expect(hint?.items.find((item) => item.key === 'h')?.title).toBe('Show hover')
    expect(hint?.items.find((item) => item.key === 'b')?.title).toBe(
      'Add a cursor at the next match',
    )
  })

  it('keeps the count in the prefix', () => {
    expect(computeVimPendingHint(after('2g'))?.prefix).toBe('2g')
  })

  it('lists z and the bracket tables', () => {
    const z = computeVimPendingHint(after('z'))
    expect(z?.items).toHaveLength(13)
    expect(z?.items[0]).toEqual({
      key: 'z',
      title: 'Center the cursor line in the window',
      isGroup: false,
    })
    const next = computeVimPendingHint(after(']'))
    expect(next?.items.map((item) => item.key)).toEqual(['d', 'c', 'z'])
    expect(next?.items[0]?.title).toBe('Next diagnostic')
    const previous = computeVimPendingHint(after('['))
    expect(previous?.items[0]?.title).toBe('Previous diagnostic')
  })

  it('follows vim.keymap core remaps when given the effective tables', () => {
    const tables = buildPrefixTables({
      disabled: new Set(),
      remapped: new Map([['editor.nextChange', { kind: ']', key: 'n' }]]),
    })
    const keys = computeVimPendingHint(after(']'), tables)?.items.map((item) => item.key) ?? []
    expect(keys).toContain('n')
    expect(keys).not.toContain('c')
  })

  it('uses the Visual actions for g, without the Normal-only operators', () => {
    const hint = computeVimPendingHint(after('vg'))
    expect(hint?.prefix).toBe('g')
    const keys = hint?.items.map((item) => item.key) ?? []
    expect(keys).toEqual([...new Set(keys)])
    expect(keys).toHaveLength(16)
    expect(hint?.items.find((item) => item.key === 'J')?.title).toBe(
      'Join the selected lines without spaces',
    )
    expect(hint?.items.find((item) => item.key === 'u')?.title).toBe('Lowercase the selection')
    expect(hint?.items.find((item) => item.key === 'U')?.title).toBe('Uppercase the selection')
    expect(keys).not.toContain('b')
  })

  it('lists a linewise repeat, text-object groups, motions and the g group after an operator', () => {
    const hint = computeVimPendingHint(after('d'))
    expect(hint?.prefix).toBe('d')
    expect(hint?.items[0]).toEqual({ key: 'd', title: 'Delete (whole line)', isGroup: false })
    expect(hint?.items.find((item) => item.key === 'i')).toEqual({
      key: 'i',
      title: 'Inner text object',
      isGroup: true,
    })
    expect(hint?.items.find((item) => item.key === 'a')).toEqual({
      key: 'a',
      title: 'Around text object',
      isGroup: true,
    })
    expect(hint?.items.find((item) => item.key === 'w')?.title).toBe('Next word')
    expect(hint?.items.find((item) => item.key === 'g')).toEqual({
      key: 'g',
      title: '+3',
      isGroup: true,
    })
    // `z` is rejected after an operator; the bracket commands would drop it silently.
    const keys = keysOf(after('d'))
    expect(keys).not.toContain('z')
    expect(keys).not.toContain('[')
    expect(keys).not.toContain(']')
    expect(computeVimPendingHint(after('2d'))?.prefix).toBe('2d')
  })

  it('only keeps motions inside g while an operator is pending', () => {
    const hint = computeVimPendingHint(after('dg'))
    expect(hint?.prefix).toBe('dg')
    expect(hint?.items.map((item) => item.key)).toEqual(['g', 'j', 'k'])
    expect(hint?.items[0]?.title).toBe('First line (or line N)')
  })

  it('keeps the current g operator as a linewise repeat', () => {
    const hint = computeVimPendingHint(after('g~g'))
    expect(hint?.prefix).toBe('g~g')
    expect(hint?.items.find((item) => item.key === '~')).toEqual({
      key: '~',
      title: 'Toggle case (whole line)',
      isGroup: false,
    })
    expect(hint?.items.map((item) => item.key)).not.toContain('u')
  })

  it('lists every text-object alias with the cheat-sheet wording', () => {
    const inner = computeVimPendingHint(after('di'))
    expect(inner?.prefix).toBe('di')
    expect(inner?.items).toHaveLength(17)
    expect(inner?.items.find((item) => item.key === 'w')?.title).toBe('Inner word')
    expect(inner?.items.find((item) => item.key === '(')?.title).toBe('Inner parenthesis block')
    expect(inner?.items.find((item) => item.key === 'b')?.title).toBe('Inner parenthesis block')
    const around = computeVimPendingHint(after('da'))
    expect(around?.items.find((item) => item.key === 'w')?.title).toBe('Around word')
  })

  it('names the linewise form after > and <', () => {
    expect(computeVimPendingHint(after('>'))?.items[0]).toEqual({
      key: '>',
      title: 'Indent (whole line)',
      isGroup: false,
    })
    expect(computeVimPendingHint(after('<'))?.items[0]?.title).toBe('Outdent (whole line)')
  })
})

describe('computeVimPendingHint: surround', () => {
  it('lists the line, the text-object groups and the motions after ys', () => {
    const hint = computeVimPendingHint(after('ys'))
    expect(hint?.prefix).toBe('ys')
    const items = hint?.items ?? []
    expect(items[0]).toEqual({ key: 's', title: 'Surround the current line', isGroup: false })
    expect(items.find((item) => item.key === 'i')).toEqual({
      key: 'i',
      title: 'Inner text object',
      isGroup: true,
    })
    expect(items.find((item) => item.key === 'w')?.title).toBe('Next word')
    // `g` is not accepted after `ys`: it only opens double-key motions.
    expect(items.map((item) => item.key)).not.toContain('g')
  })

  it('reuses the text-object list after ysi / ysa', () => {
    expect(computeVimPendingHint(after('ysi'))?.prefix).toBe('ysi')
    expect(computeVimPendingHint(after('ysi'))?.items).toHaveLength(17)
    expect(computeVimPendingHint(after('ysa'))?.items.find((item) => item.key === 'w')?.title).toBe(
      'Around word',
    )
  })

  it('shows nothing for the delimiter / character argument', () => {
    expect(computeVimPendingHint(after('ysf'))).toBeUndefined()
    expect(computeVimPendingHint(after('ysiw'))).toBeUndefined()
    expect(computeVimPendingHint(after('cs'))).toBeUndefined()
    expect(computeVimPendingHint(after('cs"'))).toBeUndefined()
    expect(computeVimPendingHint(after('ds'))).toBeUndefined()
  })

  it('keeps the count in the prefix', () => {
    expect(computeVimPendingHint(after('2ys'))?.prefix).toBe('2ys')
  })
})

describe('computeVimPendingHint user mappings', () => {
  const mapping = (
    mode: VimState['mode'],
    path: readonly string[],
    lastKey: string,
    command: string,
  ) => ({
    id: `user:${command}`,
    keys: [...path, lastKey],
    mode,
    prefix: path,
    lastKey,
    contextKey: vimCoreContextKey(mode, path),
    command,
  })

  it('appends a new user key to an existing prefix without touching the cached base list', () => {
    const base = computeVimPendingHint(after('g'))!
    const hint = computeVimPendingHint(after('g'), PREFIX_TABLES, [
      mapping('normal', ['g'], 'e', 'custom.run'),
    ])!
    expect(hint.items).toHaveLength(base.items.length + 1)
    expect(hint.items.find((item) => item.key === 'e')).toEqual({
      key: 'e',
      title: 'Run',
      isGroup: false,
    })
    expect(base.items.some((item) => item.key === 'e')).toBe(false)
    expect(computeVimPendingHint(after('g'))!.items).toBe(base.items)
  })

  it('replaces the title of an existing key and keeps the first duplicate', () => {
    const base = computeVimPendingHint(after('g'))!
    const hint = computeVimPendingHint(after('g'), PREFIX_TABLES, [
      mapping('normal', ['g'], 'd', 'custom.first'),
      mapping('normal', ['g'], 'd', 'custom.second'),
    ])!
    expect(hint.items).toHaveLength(base.items.length)
    expect(hint.items.find((item) => item.key === 'd')).toEqual({
      key: 'd',
      title: 'First',
      isGroup: false,
    })
  })

  it('only applies mappings whose mode and pending context match', () => {
    const mappings = [
      mapping('normal', ['d'], 'q', 'custom.operator'),
      mapping('normal', ['d', 'i'], 'q', 'custom.textobject'),
      mapping('visual', ['g'], 'q', 'custom.visual'),
    ]
    expect(keysAfter('d', mappings)).toContain('q')
    expect(keysAfter('g', mappings)).not.toContain('q')
    expect(keysAfter('di', mappings)).toContain('q')
    expect(keysAfter('vg', mappings)).toContain('q')
    expect(keysAfter('g', [mappings[2]!])).not.toContain('q')
  })

  it('respects mode-specific compiled mappings on an existing key', () => {
    const compiled = compileVimCoreUserKeymap(
      resolveUserEditorEntries(
        [],
        [
          {
            id: 'mine',
            keys: ['g', '~'],
            command: 'custom.toggle',
            unbind: false,
            surfaces: ['editor'],
          },
        ],
        'space',
      ),
    )
    expect(compiled.issues).toEqual([])
    expect(keysAfter('g', compiled.mappings)).toContain('~')
    expect(
      computeVimPendingHint(after('g'), PREFIX_TABLES, compiled.mappings)!.items.find(
        (item) => item.key === '~',
      )?.title,
    ).toBe('Toggle case')
    expect(
      computeVimPendingHint(after('vg'), PREFIX_TABLES, compiled.mappings)!.items.find(
        (item) => item.key === '~',
      )?.title,
    ).toBe('Toggle')
  })

  it('keeps returning undefined for character-argument states', () => {
    expect(
      computeVimPendingHint(after('f'), PREFIX_TABLES, [mapping('normal', [], 'e', 'custom.run')]),
    ).toBeUndefined()
  })
})

function keysAfter(keys: string, mappings: readonly VimCoreUserMapping[]): string[] {
  const state = after(keys)
  return computeVimPendingHint(state, PREFIX_TABLES, mappings)?.items.map((item) => item.key) ?? []
}
