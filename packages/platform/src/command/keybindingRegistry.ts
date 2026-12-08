/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Keybinding registry. Supports single-stroke and 2-stroke "chord" bindings
 *  (e.g. `Ctrl+K Ctrl+S`), with context-key when-clauses.
 *--------------------------------------------------------------------------------------------*/

import { IDisposable, toDisposable } from '../base/lifecycle.js'
import { IContextKeyService } from './contextKey.js'
import { ContextKeyExpr, ContextKeyExpression } from './contextKeyExpr.js'

/** The resolver only reads keys. A DOM target can provide its own scoped values. */
export type IKeybindingContext = Pick<IContextKeyService, 'get' | 'contextMatchesRules'>

/**
 * Layered priority for keybindings, mirroring VSCode's KeybindingWeight. Higher
 * wins when several bindings match the same keystroke; within one weight, the
 * most-recently-registered binding wins (newest-first).
 */
export enum KeybindingWeight {
  EditorCore = 0,
  /**
   * Monaco's own built-in editor-action default keys, mirrored into this
   * registry by monacoActionsBridge. Sits below every project/extension
   * binding so any of those wins the same keystroke; the dispatcher *defers*
   * (does not preventDefault) when a binding at this weight wins, letting
   * Monaco's native dispatch run the key with its full internal context.
   */
  MonacoDefault = 50,
  EditorContrib = 100,
  WorkbenchContrib = 200,
  BuiltinExtension = 300,
  ExternalExtension = 400,
  User = 1000,
}

/**
 * Simplified keybinding descriptor. Uses a platform-neutral string format:
 * e.g. "ctrl+k", "meta+shift+p", "f1". A `chords` tuple expresses a 2-stroke
 * chord; `key` (legacy single-stroke) is still accepted and stored as a
 * 1-element chord internally.
 */
export interface IKeybindingItem {
  /**
   * Platform-neutral key combination string for a single-stroke binding.
   * Mutually exclusive with `chords`.
   */
  key?: string
  /**
   * 2-stroke chord, e.g. ['ctrl+k', 'ctrl+s']. Mutually exclusive with `key`.
   */
  chords?: readonly [string, string]
  /** The command to execute. */
  command: string
  /**
   * Optional context-key expression for when this binding is active.
   * Accepts either a serialized when-clause string or a pre-built AST node.
   */
  when?: ContextKeyExpression | string
  /** When set, pressing the key removes the binding rather than invoking the command. */
  isNegated?: boolean
  /**
   * Optional argument forwarded to the command handler when the binding fires
   * (VSCode-style `args`). Enables e.g. `quickOpen` with a prefix like `@:`.
   */
  args?: unknown
  /**
   * Layered priority. Higher wins on conflict; defaults to
   * {@link KeybindingWeight.WorkbenchContrib} when omitted.
   */
  weight?: number
}

interface IResolvedKeybindingItem {
  chords: readonly string[]
  command: string
  when: ContextKeyExpression | undefined
  isNegated: boolean
  weight: number
  args?: unknown
}

/**
 * Result of feeding one keystroke to {@link KeybindingsRegistryImpl.resolveKeystroke}.
 * - `execute`  → command fully resolved, fire it.
 * - `enter-chord` → first half of a 2-stroke chord matched, caller should hold
 *   `pending` and feed the next keystroke alongside it.
 * - `no-match` → nothing matched.
 */
export type KeystrokeResolution =
  | { kind: 'execute'; command: string; weight: number; args?: unknown }
  | { kind: 'enter-chord'; pending: readonly string[]; weight: number }
  | { kind: 'no-match' }

/** Why a candidate binding did or did not match a keystroke. */
export type BindingSkipReason =
  | 'matched'
  | 'wrong-chord-length'
  | 'key-mismatch'
  | 'is-negated'
  | 'when-failed'
  /** Matched on its own, but a negation entry (a `-command` rule) removed it. */
  | 'removed-by-negation'

/** Snapshot of a single context key referenced by a binding's when-clause. */
export interface IKeybindingWhenKeyState {
  readonly key: string
  readonly value: unknown
}

/**
 * One candidate binding examined while resolving a keystroke, with the reason
 * it matched or was skipped — the core data for "why did my key do nothing".
 */
export interface IKeybindingTraceCandidate {
  readonly chords: readonly string[]
  readonly command: string
  readonly isNegated: boolean
  /** Binding weight — higher wins when several bindings match the keystroke. */
  readonly weight: number
  /** Serialized when-clause, or undefined when the binding has none. */
  readonly when: string | undefined
  /** Current value of every context key the when-clause references. */
  readonly whenKeys: readonly IKeybindingWhenKeyState[]
  readonly whenMatched: boolean
  readonly outcomeReason: BindingSkipReason
  /** True for the single candidate that won (at most one per trace). */
  readonly selected: boolean
}

/**
 * Structured diagnostics mirroring {@link KeybindingsRegistryImpl.resolveKeystroke},
 * but recording every key-matching candidate and why it was kept or skipped.
 */
export type KeystrokeTrace =
  | {
      readonly kind: 'execute'
      readonly normalizedKey: string
      readonly pending: readonly string[] | undefined
      readonly command: string
      readonly candidates: readonly IKeybindingTraceCandidate[]
    }
  | {
      readonly kind: 'enter-chord'
      readonly normalizedKey: string
      readonly pending: readonly string[] | undefined
      readonly chordPending: readonly string[]
      readonly candidates: readonly IKeybindingTraceCandidate[]
    }
  | {
      readonly kind: 'no-match'
      readonly normalizedKey: string
      readonly pending: readonly string[] | undefined
      readonly candidates: readonly IKeybindingTraceCandidate[]
    }

/**
 * Normalizes a key string to lowercase with sorted modifier order.
 * Canonical form: ctrl+alt+shift+meta+<key>
 */
export function normalizeKeybindingString(key: string): string {
  const parts = key
    .toLowerCase()
    .split('+')
    .map((s) => s.trim())
  const modifiers = new Set(['ctrl', 'alt', 'shift', 'meta'])
  const mods = parts.filter((p) => modifiers.has(p)).sort()
  const rest = parts.filter((p) => !modifiers.has(p))
  return [...mods, ...rest].join('+')
}

function resolveWhen(when: IKeybindingItem['when']): ContextKeyExpression | undefined {
  if (when === undefined) return undefined
  if (typeof when === 'string') return ContextKeyExpr.deserialize(when)
  return when
}

function itemChords(item: IKeybindingItem): readonly string[] {
  if (item.chords)
    return [normalizeKeybindingString(item.chords[0]), normalizeKeybindingString(item.chords[1])]
  if (item.key !== undefined) return [normalizeKeybindingString(item.key)]
  throw new Error('Keybinding item requires either `key` or `chords`.')
}

/** Matching mode for {@link evaluateBinding}. */
type BindingMatchMode = 'single' | 'chord-prefix' | 'chord-complete'

/**
 * Single source of truth for "does this binding match this stroke", shared by
 * the resolve and trace paths so the two can never disagree. Checks run in the
 * order: chord length → key → isNegated → when-clause.
 */
function evaluateBinding(
  binding: IResolvedKeybindingItem,
  mode: BindingMatchMode,
  strokeNormalized: string,
  pendingFirstNormalized: string | undefined,
  contextKeyService: IKeybindingContext | undefined,
): { matched: boolean; reason: BindingSkipReason } {
  const expectedLength = mode === 'single' ? 1 : 2
  if (binding.chords.length !== expectedLength) {
    return { matched: false, reason: 'wrong-chord-length' }
  }
  if (mode === 'chord-complete') {
    if (binding.chords[0] !== pendingFirstNormalized || binding.chords[1] !== strokeNormalized) {
      return { matched: false, reason: 'key-mismatch' }
    }
  } else if (binding.chords[0] !== strokeNormalized) {
    return { matched: false, reason: 'key-mismatch' }
  }
  if (binding.isNegated) {
    return { matched: false, reason: 'is-negated' }
  }
  if (binding.when !== undefined && contextKeyService) {
    if (!contextKeyService.contextMatchesRules(binding.when)) {
      return { matched: false, reason: 'when-failed' }
    }
  }
  return { matched: true, reason: 'matched' }
}

function sameChords(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * VSCode-style removal: a positive binding is suppressed when an active
 * `-command` (negated) entry targets the same command on the same chords. The
 * negation is "active" when its own when-clause currently holds. This is what
 * makes "disable a default key" actually free the key for a lower-priority
 * binding — without it, a negated entry would only fail to fire itself while
 * the original binding still won.
 */
function isRemovedByNegation(
  positive: IResolvedKeybindingItem,
  items: readonly IResolvedKeybindingItem[],
  contextKeyService: IKeybindingContext | undefined,
): boolean {
  for (const other of items) {
    if (!other.isNegated) continue
    if (other.command !== positive.command) continue
    if (!sameChords(other.chords, positive.chords)) continue
    if (other.when !== undefined && contextKeyService) {
      if (!contextKeyService.contextMatchesRules(other.when)) continue
    }
    return true
  }
  return false
}

class KeybindingsRegistryImpl {
  private readonly _items: IResolvedKeybindingItem[] = []
  /**
   * First-stroke index. `hasBindingAtOrAbove` runs on every Vim Normal-mode
   * stroke, so scanning every registered binding (thousands once Monaco is
   * bridged) would put a linear cost on each key.
   */
  private readonly _byFirstKey = new Map<string, Set<IResolvedKeybindingItem>>()

  registerKeybinding(item: IKeybindingItem): IDisposable {
    const resolved: IResolvedKeybindingItem = {
      chords: itemChords(item),
      command: item.command,
      when: resolveWhen(item.when),
      isNegated: item.isNegated ?? false,
      weight: item.weight ?? KeybindingWeight.WorkbenchContrib,
      ...(item.args !== undefined ? { args: item.args } : {}),
    }
    // Sorted insertion by ascending weight; within equal weight, append so the
    // reverse (newest-first) resolve traversal yields highest-weight, then
    // most-recently-registered. When every binding shares the default weight
    // this degenerates to a plain push (registration order preserved).
    let idx = this._items.length
    for (let i = 0; i < this._items.length; i++) {
      if (this._items[i]!.weight > resolved.weight) {
        idx = i
        break
      }
    }
    this._items.splice(idx, 0, resolved)
    const first = resolved.chords[0]!
    let bucket = this._byFirstKey.get(first)
    if (bucket === undefined) {
      bucket = new Set()
      this._byFirstKey.set(first, bucket)
    }
    bucket.add(resolved)

    return toDisposable(() => {
      const i = this._items.indexOf(resolved)
      if (i !== -1) {
        this._items.splice(i, 1)
      }
      const entries = this._byFirstKey.get(first)
      if (entries !== undefined) {
        entries.delete(resolved)
        if (entries.size === 0) this._byFirstKey.delete(first)
      }
    })
  }

  /**
   * Whether a binding at or above `minWeight` claims the stroke. Used by the
   * Vim dispatcher to yield to user bindings without paying for a full trace.
   * Negated (`-command`) entries never count; a positive entry removed by one
   * does not either. Chord first strokes count as bindings.
   */
  hasBindingAtOrAbove(
    key: string,
    minWeight: number,
    contextKeyService?: IKeybindingContext,
    pending?: readonly string[],
  ): boolean {
    const normalized = normalizeKeybindingString(key)
    const bucket =
      pending && pending.length > 0
        ? this._byFirstKey.get(normalizeKeybindingString(pending[0]!))
        : this._byFirstKey.get(normalized)
    if (bucket === undefined) return false
    for (const binding of bucket) {
      if (binding.isNegated) continue
      if (binding.weight < minWeight) continue
      if (pending && pending.length > 0) {
        if (binding.chords.length !== 2 || binding.chords[1] !== normalized) continue
      } else if (binding.chords[0] !== normalized) {
        continue
      }
      if (binding.when !== undefined && contextKeyService) {
        if (!contextKeyService.contextMatchesRules(binding.when)) continue
      }
      if (isRemovedByNegation(binding, this._items, contextKeyService)) continue
      return true
    }
    return false
  }

  /**
   * Returns all bindings whose key matches, sorted newest-first. Single-stroke
   * bindings only — chord items are excluded for legacy callers.
   */
  getBindingsForKey(key: string): IKeybindingItem[] {
    const normalized = normalizeKeybindingString(key)
    return [...this._items]
      .reverse()
      .filter((item) => item.chords.length === 1 && item.chords[0] === normalized)
      .map((it) => ({
        key: it.chords[0]!,
        command: it.command,
        ...(it.when !== undefined ? { when: it.when } : {}),
        ...(it.isNegated ? { isNegated: it.isNegated } : {}),
        ...(it.args !== undefined ? { args: it.args } : {}),
      }))
  }

  /**
   * Returns the command bound to the given single key, or undefined if none.
   * Backward-compatible single-stroke lookup; chord items are not considered.
   * Use {@link resolveKeystroke} for chord-aware state-machine resolution.
   */
  resolveKeybinding(key: string, contextKeyService?: IKeybindingContext): string | undefined {
    const normalized = normalizeKeybindingString(key)
    // Iterate in reverse (newest first) so later registrations win.
    for (let i = this._items.length - 1; i >= 0; i--) {
      const binding = this._items[i]!
      if (evaluateBinding(binding, 'single', normalized, undefined, contextKeyService).matched) {
        if (isRemovedByNegation(binding, this._items, contextKeyService)) continue
        return binding.command
      }
    }
    return undefined
  }

  /**
   * Feed a keystroke through the chord state machine.
   * Caller passes `pending = [firstChord]` when continuing a chord, undefined
   * (or empty) for a fresh keystroke. Behaviour:
   * - **Chord-first**: if any 2-stroke chord starts with `key` and its
   *   when-clause passes, returns `enter-chord` — even when a single-stroke
   *   binding shares the same key. This matches VSCode's behaviour: a chord
   *   prefix shadows the single-stroke binding so the chord remains reachable.
   * - If no active chord prefix exists, a single-stroke binding is executed.
   * - When `pending` is supplied: matches against 2-stroke chords whose
   *   `chords[0] === pending[0] && chords[1] === key`.
   */
  resolveKeystroke(
    key: string,
    contextKeyService?: IKeybindingContext,
    pending?: readonly string[],
  ): KeystrokeResolution {
    const normalized = normalizeKeybindingString(key)

    if (pending && pending.length > 0) {
      const first = normalizeKeybindingString(pending[0]!)
      for (let i = this._items.length - 1; i >= 0; i--) {
        const binding = this._items[i]!
        if (
          evaluateBinding(binding, 'chord-complete', normalized, first, contextKeyService).matched
        ) {
          if (isRemovedByNegation(binding, this._items, contextKeyService)) continue
          return {
            kind: 'execute',
            command: binding.command,
            weight: binding.weight,
            ...(binding.args !== undefined ? { args: binding.args } : {}),
          }
        }
      }
      return { kind: 'no-match' }
    }

    // Chord-first: if any 2-stroke chord starts with this key and its
    // when-clause is satisfied, enter chord mode. This prevents a competing
    // single-stroke binding on the same key from swallowing the chord's
    // first stroke.
    for (let i = this._items.length - 1; i >= 0; i--) {
      const binding = this._items[i]!
      if (
        evaluateBinding(binding, 'chord-prefix', normalized, undefined, contextKeyService).matched
      ) {
        if (isRemovedByNegation(binding, this._items, contextKeyService)) continue
        return { kind: 'enter-chord', pending: [normalized], weight: binding.weight }
      }
    }

    // No active chord prefix — fall through to single-stroke.
    for (let i = this._items.length - 1; i >= 0; i--) {
      const binding = this._items[i]!
      if (evaluateBinding(binding, 'single', normalized, undefined, contextKeyService).matched) {
        if (isRemovedByNegation(binding, this._items, contextKeyService)) continue
        return {
          kind: 'execute',
          command: binding.command,
          weight: binding.weight,
          ...(binding.args !== undefined ? { args: binding.args } : {}),
        }
      }
    }

    return { kind: 'no-match' }
  }

  /**
   * Diagnostic counterpart to {@link resolveKeystroke}: returns the same
   * decision plus every binding whose physical key matched the stroke and why
   * it was kept or skipped. Intended for keyboard-shortcut troubleshooting; not
   * on the hot dispatch path.
   */
  traceKeystroke(
    key: string,
    contextKeyService?: IKeybindingContext,
    pending?: readonly string[],
  ): KeystrokeTrace {
    const normalized = normalizeKeybindingString(key)
    const pendingNormalized = pending && pending.length > 0 ? pending : undefined
    const candidates: IKeybindingTraceCandidate[] = []

    const describe = (
      binding: IResolvedKeybindingItem,
      reason: BindingSkipReason,
      selected: boolean,
    ): IKeybindingTraceCandidate => {
      const whenSerialized = binding.when?.serialize()
      const whenKeys: IKeybindingWhenKeyState[] =
        binding.when?.keys().map((k) => ({ key: k, value: contextKeyService?.get(k) })) ?? []
      return {
        chords: binding.chords,
        command: binding.command,
        isNegated: binding.isNegated,
        weight: binding.weight,
        when: whenSerialized,
        whenKeys,
        whenMatched: reason !== 'when-failed',
        outcomeReason: reason,
        selected,
      }
    }

    // Mirror resolveKeystroke's branch selection and newest-first traversal.
    if (pendingNormalized) {
      const first = normalizeKeybindingString(pendingNormalized[0]!)
      let winner: IResolvedKeybindingItem | undefined
      for (let i = this._items.length - 1; i >= 0; i--) {
        const binding = this._items[i]!
        const evaluated = evaluateBinding(
          binding,
          'chord-complete',
          normalized,
          first,
          contextKeyService,
        )
        // Only the second-stroke key matters here; skip unrelated bindings.
        if (evaluated.reason === 'wrong-chord-length' || evaluated.reason === 'key-mismatch')
          continue
        const removed =
          evaluated.matched && isRemovedByNegation(binding, this._items, contextKeyService)
        const reason: BindingSkipReason = removed ? 'removed-by-negation' : evaluated.reason
        const selected = evaluated.matched && !removed && winner === undefined
        if (selected) winner = binding
        candidates.push(describe(binding, reason, selected))
      }
      if (winner) {
        return {
          kind: 'execute',
          normalizedKey: normalized,
          pending: pendingNormalized,
          command: winner.command,
          candidates,
        }
      }
      return { kind: 'no-match', normalizedKey: normalized, pending: pendingNormalized, candidates }
    }

    // Chord-first prefix pass.
    let chordWinner: IResolvedKeybindingItem | undefined
    for (let i = this._items.length - 1; i >= 0; i--) {
      const binding = this._items[i]!
      const evaluated = evaluateBinding(
        binding,
        'chord-prefix',
        normalized,
        undefined,
        contextKeyService,
      )
      if (evaluated.reason === 'wrong-chord-length' || evaluated.reason === 'key-mismatch') continue
      const removed =
        evaluated.matched && isRemovedByNegation(binding, this._items, contextKeyService)
      const reason: BindingSkipReason = removed ? 'removed-by-negation' : evaluated.reason
      const selected = evaluated.matched && !removed && chordWinner === undefined
      if (selected) chordWinner = binding
      candidates.push(describe(binding, reason, selected))
    }
    if (chordWinner) {
      return {
        kind: 'enter-chord',
        normalizedKey: normalized,
        pending: undefined,
        chordPending: [normalized],
        candidates,
      }
    }

    // Single-stroke pass.
    let singleWinner: IResolvedKeybindingItem | undefined
    for (let i = this._items.length - 1; i >= 0; i--) {
      const binding = this._items[i]!
      const evaluated = evaluateBinding(binding, 'single', normalized, undefined, contextKeyService)
      if (evaluated.reason === 'wrong-chord-length' || evaluated.reason === 'key-mismatch') continue
      const removed =
        evaluated.matched && isRemovedByNegation(binding, this._items, contextKeyService)
      const reason: BindingSkipReason = removed ? 'removed-by-negation' : evaluated.reason
      const selected = evaluated.matched && !removed && singleWinner === undefined
      if (selected) singleWinner = binding
      candidates.push(describe(binding, reason, selected))
    }
    if (singleWinner) {
      return {
        kind: 'execute',
        normalizedKey: normalized,
        pending: undefined,
        command: singleWinner.command,
        candidates,
      }
    }

    return { kind: 'no-match', normalizedKey: normalized, pending: undefined, candidates }
  }

  getAllKeybindings(): readonly IKeybindingItem[] {
    return this._items.map((it) => {
      const base = {
        command: it.command,
        weight: it.weight,
        ...(it.when !== undefined ? { when: it.when } : {}),
        ...(it.isNegated ? { isNegated: it.isNegated } : {}),
        ...(it.args !== undefined ? { args: it.args } : {}),
      }
      if (it.chords.length === 2) {
        return { ...base, chords: [it.chords[0]!, it.chords[1]!] as [string, string] }
      }
      return { ...base, key: it.chords[0]! }
    })
  }
}

export const KeybindingsRegistry: KeybindingsRegistryImpl = new KeybindingsRegistryImpl()
