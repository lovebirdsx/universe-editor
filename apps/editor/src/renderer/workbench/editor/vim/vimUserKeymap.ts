/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Context model for `vim.keymap` entries the editor Vim core executes. A
 *  mapping may only extend an existing core choice context (`g`, operator
 *  pending, `i`/`a` text objects, `ys` targets…) with one terminal key. The
 *  context is derived from the reducer state so the matcher and the which-key
 *  hint overlay agree on what is pending.
 *--------------------------------------------------------------------------------------------*/

import { getVimOperator } from './vimOperators.js'
import { isVisualMode, type VimMode, type VimOperator, type VimState } from './vimTypes.js'

export interface VimCoreUserMapping {
  readonly id: string
  /** Full sequence after leader replacement. */
  readonly keys: readonly string[]
  readonly mode: VimMode
  /** The existing pending prefix without the terminal key (`['d']`, `['g']`). */
  readonly prefix: readonly string[]
  readonly lastKey: string
  /** Opaque reaction-lookup key for `(mode, prefix)`. */
  readonly contextKey: string
  readonly command: string
  readonly args?: unknown
  readonly when?: string
}

function operatorKeyPath(operator: VimOperator): readonly string[] {
  const def = getVimOperator(operator)
  return def.prefix === undefined ? [def.key] : [def.prefix, def.key]
}

export function vimCoreContextKey(mode: VimMode, path: readonly string[]): string {
  return `${mode}\u0000${path.join('\u0000')}`
}

/**
 * The pending choice context as its typed key tokens, or null when the next
 * stroke is a character argument (`f`, `r`, `"`, surround delimiter…) rather
 * than a command choice. Idle Normal/Visual states have the empty root path.
 */
export function vimCoreContextPath(state: VimState): readonly string[] | null {
  if (state.mode === 'insert') return null
  const pending = state.pending
  if (pending !== null) {
    switch (pending.kind) {
      case 'find':
      case 'replace':
      case 'register':
      case 'surround-find':
      case 'surround-delimiter':
        return null
      case 'textobject': {
        const marker = pending.around ? 'a' : 'i'
        if (isVisualMode(state.mode)) return [marker]
        if (state.pendingOperator !== null) {
          return [...operatorKeyPath(state.pendingOperator), marker]
        }
        return null
      }
      case 'surround-target':
        return ['y', 's']
      case 'surround-object':
        return ['y', 's', pending.around ? 'a' : 'i']
      case 'g':
        if (state.pendingOperator !== null) {
          return [...operatorKeyPath(state.pendingOperator), 'g']
        }
        return ['g']
      case 'z':
      case '[':
      case ']':
        if (state.pendingOperator !== null) {
          return [...operatorKeyPath(state.pendingOperator), pending.kind]
        }
        return [pending.kind]
    }
  }
  if (state.pendingOperator !== null) return operatorKeyPath(state.pendingOperator)
  return []
}

export function findVimCoreUserMapping(
  state: VimState,
  key: string,
  mappings: readonly VimCoreUserMapping[],
): VimCoreUserMapping | undefined {
  if (mappings.length === 0) return undefined
  const path = vimCoreContextPath(state)
  if (path === null) return undefined
  const contextKey = vimCoreContextKey(state.mode, path)
  return mappings.find((mapping) => mapping.contextKey === contextKey && mapping.lastKey === key)
}
