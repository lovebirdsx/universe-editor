/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Compile `vim.keymap` entries into editor-core mappings. Each candidate is
 *  replayed through the built-in reducer to prove it extends an existing prefix
 *  and that its terminal key does not swallow a structural key (`di`, `g~`,
 *  `ys i`…). Structural keys stay reserved; a complete built-in command may be
 *  overridden because most core commands exist only as table sequences without
 *  a `vim.keymap` id.
 *--------------------------------------------------------------------------------------------*/

import type { IVimResolvedUserEntry } from '../../../services/vim/vimKeymapMerge.js'
import { PREFIX_TABLES, reduceVimKey, type VimPrefixTable } from './vimKeymap.js'
import { vimCoreContextKey, vimCoreContextPath, type VimCoreUserMapping } from './vimUserKeymap.js'
import {
  INITIAL_VIM_STATE,
  type VimKeyContext,
  type VimKeyInput,
  type VimKeyResult,
  type VimMode,
  type VimPendingKind,
  type VimState,
} from './vimTypes.js'

const CORE_MODES: readonly VimMode[] = ['normal', 'visual', 'visual-line', 'visual-block']

const PROBE_CONTEXT: VimKeyContext = {
  multiCursor: 'none',
  selectionCount: 1,
  flashEnabled: false,
}

function keyInput(key: string): VimKeyInput {
  return { key, ctrl: false, alt: false, meta: false, shift: false }
}

function isCoreKeyToken(token: string): boolean {
  if (Array.from(token).length !== 1) return false
  const code = token.codePointAt(0)!
  if (code < 0x21 || code === 0x7f) return false
  return token < '0' || token > '9'
}

function sameTokens(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((token, index) => token === b[index])
}

function awaitsMoreInput(result: VimKeyResult): boolean {
  const next = result.state
  return (
    next.pending !== null ||
    next.pendingOperator !== null ||
    next.count > 0 ||
    next.operatorCount > 0 ||
    next.register !== null ||
    next.mode === 'insert'
  )
}

type ModeRejection = 'prefix' | 'structural'

interface PrefixProbe {
  readonly state: VimState
  readonly contextKey: string
}

function probePrefix(
  mode: VimMode,
  prefix: readonly string[],
  tables: Record<VimPendingKind, VimPrefixTable>,
): PrefixProbe | null {
  let state: VimState = { ...INITIAL_VIM_STATE, mode }
  for (let index = 0; index < prefix.length; index++) {
    state = reduceVimKey(state, keyInput(prefix[index]!), tables, PROBE_CONTEXT).state
    const path = vimCoreContextPath(state)
    if (path === null || !sameTokens(path, prefix.slice(0, index + 1))) return null
  }
  const path = vimCoreContextPath(state)
  if (path === null || !sameTokens(path, prefix)) return null
  return { state, contextKey: vimCoreContextKey(mode, path) }
}

export interface VimCoreUserKeymap {
  readonly mappings: readonly VimCoreUserMapping[]
  readonly issues: readonly string[]
}

export function compileVimCoreUserKeymap(
  entries: readonly IVimResolvedUserEntry[],
  tables: Record<VimPendingKind, VimPrefixTable> = PREFIX_TABLES,
): VimCoreUserKeymap {
  const mappings: VimCoreUserMapping[] = []
  const issues: string[] = []

  for (const { entry } of entries) {
    const keys = entry.keys
    const label = `vim.keymap (${entry.id})`
    if (keys.length === 0) continue
    if (keys.includes('<leader>')) {
      issues.push(
        `${label}: "<leader>" is only supported at the start of a workbench mapping; editor core mappings use plain keys`,
      )
      continue
    }
    const invalid = keys.find((key) => !isCoreKeyToken(key))
    if (invalid !== undefined) {
      issues.push(
        `${label}: editor core mappings accept only single printable keys without a count prefix (got '${invalid}')`,
      )
      continue
    }

    const prefix = keys.slice(0, -1)
    const lastKey = keys[keys.length - 1]!
    const allowedModes: VimMode[] = []
    const rejections = new Set<ModeRejection>()
    for (const mode of CORE_MODES) {
      const probe = probePrefix(mode, prefix, tables)
      if (probe === null) {
        rejections.add('prefix')
        continue
      }
      const result = reduceVimKey(probe.state, keyInput(lastKey), tables, PROBE_CONTEXT)
      if (awaitsMoreInput(result)) {
        rejections.add('structural')
        continue
      }
      allowedModes.push(mode)
    }

    if (allowedModes.length === 0) {
      const keysLabel = keys.join(' ')
      if (rejections.has('structural')) {
        issues.push(
          `${label}: keys "${keysLabel}" start or continue a longer Vim command and cannot be overridden`,
        )
      } else {
        issues.push(
          `${label}: keys "${keysLabel}" do not extend an existing editor prefix; only one key may follow an existing prefix`,
        )
      }
      continue
    }

    for (const mode of allowedModes) {
      const contextKey = vimCoreContextKey(mode, prefix)
      mappings.push({
        id: entry.id,
        keys,
        mode,
        prefix,
        lastKey,
        contextKey,
        command: entry.command,
        ...(entry.args === undefined ? {} : { args: entry.args }),
        ...(entry.when === undefined ? {} : { when: entry.when }),
      })
    }
  }

  return { mappings, issues }
}

export function filterVimCoreUserMappings(
  keymap: VimCoreUserKeymap,
  matchesWhen: (when: string | undefined) => boolean,
): readonly VimCoreUserMapping[] {
  if (!keymap.mappings.some((mapping) => mapping.when !== undefined)) return keymap.mappings
  return keymap.mappings.filter((mapping) => matchesWhen(mapping.when))
}
