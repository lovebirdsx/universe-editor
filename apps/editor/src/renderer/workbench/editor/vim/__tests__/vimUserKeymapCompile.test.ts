/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { IVimKeymapEntry } from '@universe-editor/workbench-ui'
import {
  resolveUserEditorEntries,
  type IVimResolvedUserEntry,
} from '../../../../services/vim/vimKeymapMerge.js'
import { compileVimCoreUserKeymap, filterVimCoreUserMappings } from '../vimUserKeymapCompile.js'
import { vimCoreContextKey } from '../vimUserKeymap.js'
import type { VimMode } from '../vimTypes.js'

function resolved(
  id: string,
  keys: readonly string[],
  command = 'custom.cmd',
  extra: Partial<IVimKeymapEntry> = {},
): IVimResolvedUserEntry {
  return {
    entry: { id, keys, command, surfaces: ['editor'], ...extra },
    overridesBuiltIn: false,
  }
}

function compile(...entries: readonly IVimResolvedUserEntry[]) {
  return compileVimCoreUserKeymap(entries)
}

function modeContexts(mode: VimMode, path: readonly string[]): string {
  return vimCoreContextKey(mode, path)
}

describe('resolveUserEditorEntries', () => {
  const EDITOR_BASE: readonly IVimKeymapEntry[] = [
    { id: 'list.focusDown', keys: ['j'], command: 'list.focusDown', surfaces: ['list'] },
    {
      id: 'editor.symbols',
      keys: ['<leader>', 'o'],
      command: 'workbench.action.gotoSymbol',
      surfaces: ['editor'],
    },
    {
      id: 'editor.custom',
      keys: ['g', 'd'],
      command: 'custom.old',
      surfaces: ['editor'],
      args: { tag: 1 },
      when: 'editorFocus',
    },
  ]

  it('keeps explicit editor entries and replaces their leader token', () => {
    const items = [
      {
        id: 'mine',
        keys: ['g', 'e'],
        command: 'custom.g',
        unbind: false,
        surfaces: ['editor' as const],
      },
      {
        id: 'leaderEntry',
        keys: ['<leader>', 'q'],
        command: 'custom.q',
        unbind: false,
        surfaces: ['editor' as const],
      },
    ]
    const out = resolveUserEditorEntries(EDITOR_BASE, items, 'space')
    expect(out).toHaveLength(1)
    expect(out[0]?.entry).toMatchObject({ id: 'mine', keys: ['g', 'e'] })
    expect(out[0]?.overridesBuiltIn).toBe(false)
  })

  it('drops entries without editor surfaces and leader / modifier-first entries', () => {
    const items = [
      { id: 'plain', keys: ['Q'], command: 'x.plain', unbind: false },
      { id: 'list', keys: ['Q'], command: 'x.list', unbind: false, surfaces: ['list' as const] },
      {
        id: 'leader',
        keys: ['<leader>', 'x'],
        command: 'x.leader',
        unbind: false,
        surfaces: ['editor' as const],
      },
      {
        id: 'chord',
        keys: ['ctrl+o'],
        command: 'x.chord',
        unbind: false,
        surfaces: ['editor' as const],
      },
    ]
    expect(resolveUserEditorEntries(EDITOR_BASE, items, 'space')).toEqual([])
  })

  it('resolves overrides by id with inherited fields and flags them', () => {
    const items = [
      { id: 'editor.custom', keys: ['g', 'e'], unbind: false, surfaces: ['editor' as const] },
    ]
    const out = resolveUserEditorEntries(EDITOR_BASE, items, 'space')
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      overridesBuiltIn: true,
      entry: {
        id: 'editor.custom',
        keys: ['g', 'e'],
        command: 'custom.old',
        args: { tag: 1 },
        when: 'editorFocus',
        surfaces: ['editor'],
      },
    })
  })

  it('drops an override that moved onto a leader chord', () => {
    const items = [
      {
        id: 'editor.custom',
        keys: ['<leader>', 'g'],
        unbind: false,
        surfaces: ['editor' as const],
      },
    ]
    expect(resolveUserEditorEntries(EDITOR_BASE, items, 'space')).toEqual([])
  })

  it('applies unbinds by id, keys or keys plus command, honoring surfaces', () => {
    const override = {
      id: 'editor.custom',
      keys: ['g', 'e'],
      unbind: false,
      surfaces: ['editor' as const],
    }
    const removedById = resolveUserEditorEntries(
      EDITOR_BASE,
      [override, { id: 'editor.custom', command: '', unbind: true }],
      'space',
    )
    const removedByKeys = resolveUserEditorEntries(
      EDITOR_BASE,
      [override, { keys: ['g', 'e'], command: 'custom.old', unbind: true }],
      'space',
    )
    const wrongCommand = resolveUserEditorEntries(
      EDITOR_BASE,
      [override, { keys: ['g', 'e'], command: 'other.cmd', unbind: true }],
      'space',
    )
    const otherSurface = resolveUserEditorEntries(
      EDITOR_BASE,
      [override, { id: 'editor.custom', command: '', unbind: true, surfaces: ['list'] }],
      'space',
    )
    expect(removedById).toEqual([])
    expect(removedByKeys).toEqual([])
    expect(wrongCommand).toHaveLength(1)
    expect(otherSurface).toHaveLength(1)
  })

  it('unbinds an entry the user added in the same list', () => {
    const items = [
      {
        id: 'mine',
        keys: ['g', 'e'],
        command: 'custom.g',
        unbind: false,
        surfaces: ['editor' as const],
      },
      { id: 'mine', command: '', unbind: true },
    ]
    expect(resolveUserEditorEntries(EDITOR_BASE, items, 'space')).toEqual([])
  })
})

describe('compileVimCoreUserKeymap', () => {
  it('compiles a new key under an existing g prefix for Normal and Visual modes', () => {
    const { mappings, issues } = compile(resolved('u', ['g', 'e']))
    expect(issues).toEqual([])
    expect(mappings.map((m) => m.mode)).toEqual(['normal', 'visual', 'visual-line', 'visual-block'])
    expect(mappings[0]).toMatchObject({
      id: 'u',
      keys: ['g', 'e'],
      prefix: ['g'],
      lastKey: 'e',
      contextKey: modeContexts('normal', ['g']),
      command: 'custom.cmd',
    })
  })

  it('compiles operator-pending, text-object and surround contexts', () => {
    const operator = compile(resolved('op', ['d', 'q']))
    expect(operator.issues).toEqual([])
    expect(operator.mappings[0]?.contextKey).toBe(modeContexts('normal', ['d']))
    expect(operator.mappings.some((m) => m.mode === 'visual')).toBe(false)

    const textObject = compile(resolved('to', ['d', 'i', 'q']))
    expect(textObject.issues).toEqual([])
    expect(textObject.mappings[0]?.contextKey).toBe(modeContexts('normal', ['d', 'i']))

    const surround = compile(resolved('ys', ['y', 's', 'i', 'q']))
    expect(surround.issues).toEqual([])
    expect(surround.mappings[0]?.contextKey).toBe(modeContexts('normal', ['y', 's', 'i']))
  })

  it('lets a prefixed operator context be extended', () => {
    const { mappings, issues } = compile(resolved('gu', ['g', 'u', 'q']))
    expect(issues).toEqual([])
    expect(mappings[0]?.contextKey).toBe(modeContexts('normal', ['g', 'u']))
  })

  it('allows overriding a complete built-in command without an id', () => {
    const { mappings, issues } = compile(resolved('gd', ['g', 'd'], 'custom.def'))
    expect(issues).toEqual([])
    const normal = mappings.find((m) => m.mode === 'normal')
    expect(normal).toMatchObject({
      contextKey: modeContexts('normal', ['g']),
      lastKey: 'd',
      command: 'custom.def',
    })
  })

  it('rejects structural keys but keeps modes where the sequence completes', () => {
    const structural = compile(resolved('di', ['d', 'i']))
    expect(structural.mappings).toEqual([])
    expect(structural.issues[0]).toContain('cannot be overridden')

    const mixed = compile(resolved('g~', ['g', '~']))
    expect(mixed.issues).toEqual([])
    expect(mixed.mappings.map((m) => m.mode)).toEqual(['visual', 'visual-line', 'visual-block'])
  })

  it('rejects sequences that do not extend an existing prefix', () => {
    const root = compile(resolved('bad', ['Q', 'x']))
    expect(root.mappings).toEqual([])
    expect(root.issues[0]).toContain('do not extend an existing editor prefix')

    const deeper = compile(resolved('deep', ['g', 'g', 'x']))
    expect(deeper.mappings).toEqual([])
    expect(deeper.issues[0]).toContain('do not extend an existing editor prefix')
  })

  it('rejects leader, non-single-key tokens and digit keys with readable issues', () => {
    expect(compile(resolved('leader', ['<leader>', 'x'])).issues[0]).toContain('"<leader>"')
    const chord = compile(resolved('chord', ['g', 'ctrl+x']))
    expect(chord.mappings).toEqual([])
    expect(chord.issues[0]).toContain('single printable keys')
    const digit = compile(resolved('digit', ['g', '1']))
    expect(digit.mappings).toEqual([])
    expect(digit.issues[0]).toContain('single printable keys')
  })

  it('carries args and when only when present', () => {
    const plain = compile(resolved('plain', ['g', 'e'])).mappings[0]
    expect(plain).not.toHaveProperty('args')
    expect(plain).not.toHaveProperty('when')
    const gated = compile(
      resolved('gated', ['g', 'e'], 'custom.cmd', { args: { a: 1 }, when: 'editorFocus' }),
    ).mappings[0]
    expect(gated).toMatchObject({ args: { a: 1 }, when: 'editorFocus' })
  })

  it('resolves vim.keymap items before compiling', () => {
    const items = [
      {
        id: 'mine',
        keys: ['g', 'e'],
        command: 'custom.cmd',
        unbind: false,
        surfaces: ['editor' as const],
      },
    ]
    const entries = resolveUserEditorEntries([], items, 'space')
    expect(compileVimCoreUserKeymap(entries).mappings.some((m) => m.lastKey === 'e')).toBe(true)
  })
})

describe('filterVimCoreUserMappings', () => {
  it('returns the compiled array directly when nothing is gated', () => {
    const keymap = compile(resolved('u', ['g', 'e']))
    expect(filterVimCoreUserMappings(keymap, () => false)).toBe(keymap.mappings)
  })

  it('filters gated mappings through the shared when matcher', () => {
    const keymap = compile(
      resolved('gated', ['g', 'e'], 'custom.cmd', { when: 'editorFocus && !inSearch' }),
    )
    expect(filterVimCoreUserMappings(keymap, () => true)).toHaveLength(keymap.mappings.length)
    expect(filterVimCoreUserMappings(keymap, () => false)).toEqual([])
  })
})
