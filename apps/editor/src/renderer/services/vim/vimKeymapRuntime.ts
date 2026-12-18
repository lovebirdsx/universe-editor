/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Execution semantics shared by the workbench sequence engine and the editor
 *  Vim core: `when` evaluation for `vim.keymap` entries and the `count` / `args`
 *  merge handed to `ICommandService.executeCommand`.
 *--------------------------------------------------------------------------------------------*/

import {
  ContextKeyExpr,
  type ContextKeyExpression,
  type IContextKeyService,
} from '@universe-editor/platform'
import type { IVimKeymapEntry } from '@universe-editor/workbench-ui'

const whenExpressions = new Map<string, ContextKeyExpression | undefined>()
const warnedWhen = new Set<string>()

export function whenExpression(when: string): ContextKeyExpression | undefined {
  if (whenExpressions.has(when)) return whenExpressions.get(when)
  const expression = ContextKeyExpr.deserialize(when)
  whenExpressions.set(when, expression)
  return expression
}

/** A `when` that throws or cannot be parsed simply does not match. */
export function matchesWhen(context: IContextKeyService, when: string | undefined): boolean {
  if (when === undefined) return true
  try {
    return context.contextMatchesRules(whenExpression(when))
  } catch (error) {
    if (!warnedWhen.has(when)) {
      warnedWhen.add(when)
      console.warn(`[vim] invalid "when" expression '${when}'`, error)
    }
    return false
  }
}

/**
 * Entries whose `when` fails never take part in matching: otherwise a gated
 * `]c` would still make a plain `]` a pending prefix (which-key, swallowed next
 * key) while its command can never run. Returns the input when nothing is gated.
 */
export function entriesWithActiveWhen(
  entries: readonly IVimKeymapEntry[],
  context: IContextKeyService,
): readonly IVimKeymapEntry[] {
  if (!entries.some((entry) => entry.when !== undefined)) return entries
  return entries.filter((entry) => matchesWhen(context, entry.when))
}

export function mergeCommandArgs(args: unknown, rawCount: number): Record<string, unknown> {
  // Vim's implicit count is 1; the sequence engine reports 0 when no digits
  // were typed. `hasCount: true` (only sent for typed digits) keeps the two apart
  // for the few commands where `G` and `1G` mean different things.
  const base: Record<string, unknown> = { count: rawCount > 0 ? rawCount : 1 }
  if (rawCount > 0) base['hasCount'] = true
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    return { ...(args as Record<string, unknown>), ...base }
  }
  return base
}
