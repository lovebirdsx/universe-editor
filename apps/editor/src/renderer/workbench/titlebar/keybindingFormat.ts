/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Render a normalized key string (`ctrl+k`) or chord (`['ctrl+k','ctrl+s']`)
 *  in human-readable form for menus / tooltips / status bar.
 *--------------------------------------------------------------------------------------------*/

import { KeybindingsRegistry, type IKeybindingContext } from '@universe-editor/platform'
import { getMonacoDefaultKeybinding } from '../editor/monaco/monacoActionsBridge.js'

const modifierLabels = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Cmd' }

export function formatKey(key: string): string {
  const parts = key.toLowerCase().split('+')
  const modifiers = Object.entries(modifierLabels).flatMap(([id, label]) =>
    parts.includes(id) ? [label] : [],
  )
  const keys = parts
    .filter((part) => !Object.hasOwn(modifierLabels, part))
    .map((lower) => {
      if (lower.length === 1) return lower.toUpperCase()
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
  return [...modifiers, ...keys].join('+')
}

export function formatChord(chords: readonly string[]): string {
  return chords.map(formatKey).join(' ')
}

/** Resolve against the editor that opened the menu, before the popup takes focus. */
export function resolveActiveShortcut(
  command: string,
  context: IKeybindingContext,
  bindings = KeybindingsRegistry.getAllKeybindings(),
): string | undefined {
  for (let index = bindings.length - 1; index >= 0; index--) {
    const binding = bindings[index]
    if (binding?.command !== command || binding.isNegated) continue
    const first = binding.chords?.[0] ?? binding.key
    if (!first) continue
    const result = KeybindingsRegistry.resolveKeystroke(first, context)
    const second = binding.chords?.[1]
    if (second !== undefined && result.kind === 'enter-chord') {
      const completed = KeybindingsRegistry.resolveKeystroke(second, context, result.pending)
      if (completed.kind === 'execute' && completed.command === command) {
        return formatChord([first, second])
      }
    } else if (second === undefined && result.kind === 'execute' && result.command === command) {
      return formatKey(first)
    }
  }
  return undefined
}

export function resolveShortcut(command: string): string | undefined {
  const all = KeybindingsRegistry.getAllKeybindings()
  // A positive binding is suppressed when a `-command` (negated) entry targets
  // the same (command, chords) — mirrors the registry's removal semantics so a
  // user-disabled default key stops showing up in menus/tooltips.
  const negations = new Set<string>()
  for (const kb of all) {
    if (!kb?.isNegated) continue
    negations.add(`${kb.command}|${kb.chords ? kb.chords.join(' ') : (kb.key ?? '')}`)
  }
  for (let i = all.length - 1; i >= 0; i--) {
    const kb = all[i]
    if (!kb || kb.command !== command || kb.isNegated) continue
    const key = kb.chords ? kb.chords.join(' ') : kb.key
    if (key === undefined || negations.has(`${command}|${key}`)) continue
    return kb.chords ? formatChord(kb.chords) : formatKey(key)
  }
  // Monaco-owned commands (undo/redo/clipboard/selectAll) don't register their
  // defaults with KeybindingsRegistry; fall back to the bridge's side-table.
  const monacoDefault = getMonacoDefaultKeybinding(command)
  if (monacoDefault?.chords) return formatChord(monacoDefault.chords)
  if (monacoDefault?.key !== undefined) return formatKey(monacoDefault.key)
  return undefined
}
