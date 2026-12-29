/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Window-wide input-method ownership for Vim mode. Renderer keystrokes cannot
 *  suppress IME composition, so Normal mode leaves the input method instead: main
 *  switches the focused window to English there and Insert mode restores it.
 *
 *  Main shares the saved input method and the English lock across all windows
 *  (Windows keeps the input language per UI thread), so ownership is tracked once
 *  per renderer — a per-controller copy would let a newly mounted editor group
 *  restore Chinese under the focused group's feet. Every caller identifies itself
 *  with an `owner` token: only the current holder of English can hand it back, so
 *  a background editor reacting to a config change cannot cancel the focused
 *  surface's English.
 *--------------------------------------------------------------------------------------------*/

import type {
  IVimInputMethodService,
  SuspendInputMethodOptions,
} from '../../../shared/ipc/vimInputMethodService.js'

export type VimInputMethodTarget = 'english' | 'native'

/** Identity of a surface asking for the input method (the controller / coordinator instance). */
export type VimInputMethodOwner = object

type InputMethodState = VimInputMethodTarget | 'suspended' | null

let inputMethodState: InputMethodState = null
let englishOwner: VimInputMethodOwner | null = null
/** The owner whose English was suspended for a Vim-owned text input. */
let suspendedBy: VimInputMethodOwner | null = null
/** Whether this suspension should skip restoring if the user switched by hand. */
let suspendedPreserveUserChoice = false
let reassertQueued = false
let inputMethodChain: Promise<void> = Promise.resolve()
/** Surfaces (currently Quick Pick) that borrow English without owning the lock. */
const borrowers = new Set<VimInputMethodOwner>()
let borrowSession: {
  readonly previousOwner: VimInputMethodOwner | null
  readonly previousState: InputMethodState
  readonly previousSuspender: VimInputMethodOwner | null
  readonly previousPreserveUserChoice: boolean
} | null = null

interface EnglishOverrideSnapshot {
  readonly state: InputMethodState
  readonly owner: VimInputMethodOwner | null
  readonly suspender: VimInputMethodOwner | null
  readonly preserveUserChoice: boolean
}

/**
 * Temporary English locks layered on top of the base owner state (Quick Pick
 * browse). Each owner captures the state underneath so releasing restores it
 * verbatim without touching the borrow session or main's suspension policy.
 */
const englishOverrides = new Map<VimInputMethodOwner, EnglishOverrideSnapshot>()

/**
 * Ask main for `desired` on behalf of `owner`. `english` takes the window-wide
 * ownership (a surface gaining focus replaces the previous holder); `native` is
 * honored only when `owner` holds English or nobody does, so a surface that never
 * switched cannot undo someone else's switch. Only transitions reach main — this
 * runs on every keystroke, and the guard collapses the no-ops. Calls are
 * serialized so a fast Esc → i pair cannot reorder the two IPC calls.
 */
export function requestInputMethod(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
  desired: VimInputMethodTarget,
): void {
  if (desired === 'english') {
    englishOwner = owner
  } else {
    if (englishOwner !== null && englishOwner !== owner) return
    englishOwner = null
  }
  if (desired === inputMethodState) return
  inputMethodState = desired
  suspendedBy = null
  suspendedPreserveUserChoice = false
  enqueueSwitch(desired, owner, service)
}

/**
 * Release the English hold while a Vim-owned text input (the flash pattern box)
 * owns focus, so the user may switch by hand. Main keeps the input method saved
 * for Insert; the next `english` request re-holds English without replacing it.
 */
export function suspendInputMethod(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
  options?: SuspendInputMethodOptions,
): void {
  if (englishOwner !== owner || inputMethodState !== 'english') return
  inputMethodState = 'suspended'
  englishOwner = null
  suspendedBy = owner
  suspendedPreserveUserChoice = options?.preserveUserChoice === true
  const preserveUserChoice = suspendedPreserveUserChoice
  inputMethodChain = inputMethodChain
    .then(async () => {
      if (inputMethodState !== 'suspended') return
      if (preserveUserChoice) await service.suspend({ preserveUserChoice: true })
      else await service.suspend()
    })
    .catch((error: unknown) => {
      console.debug('[vim] input method suspend failed; restoring', error)
      // A newer request (Esc back to Normal) may already have replaced the
      // suspended state; only fall back when this suspend is still current.
      if (inputMethodState !== 'suspended' || suspendedBy !== owner) return
      inputMethodState = 'native'
      suspendedBy = null
      suspendedPreserveUserChoice = false
      // Main may have applied the suspend before the call failed; restore so
      // both sides agree on native instead of leaving Insert in English.
      inputMethodChain = inputMethodChain
        .then(async () => {
          await service.restore()
        })
        .catch((restoreError: unknown) => {
          console.debug('[vim] input method restore failed', restoreError)
        })
    })
}

/**
 * Take English for a surface that only needs it while it is open (Quick Pick).
 * Unlike `requestInputMethod('english')`, the lock is dropped right away so the
 * user can still switch to Chinese by hand. The input method active before the
 * first borrow is remembered for {@link returnInputMethod}.
 */
export function borrowInputMethod(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  if (borrowers.has(owner)) return
  if (borrowers.size === 0) {
    borrowSession = {
      previousOwner: englishOwner,
      previousState: inputMethodState,
      previousSuspender: suspendedBy,
      previousPreserveUserChoice: suspendedPreserveUserChoice,
    }
  }
  borrowers.add(owner)
  // Another surface (the flash pattern box, terminal Insert) already has English
  // active without the lock. Take the suspension over: otherwise that surface's
  // focus-out release would restore Chinese while the picker is open.
  if (inputMethodState === 'suspended' && suspendedBy !== null && !borrowers.has(suspendedBy)) {
    const preserveUserChoice = suspendedPreserveUserChoice
    requestInputMethod(owner, service, 'english')
    suspendInputMethod(
      owner,
      service,
      preserveUserChoice ? { preserveUserChoice: true } : undefined,
    )
    return
  }
  // Nested borrower: the outermost one already claimed and suspended English.
  if (inputMethodState === 'suspended') return
  // Claim English first (no IPC when it already is), then suspend to release
  // the lock while keeping main's saved method for the eventual return.
  requestInputMethod(owner, service, 'english')
  suspendInputMethod(owner, service)
}

/**
 * Give back what {@link borrowInputMethod} took. Only the last borrower
 * restores, so nested surfaces do not fight over the saved input method.
 */
export function returnInputMethod(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  if (!borrowers.delete(owner)) return
  if (borrowers.size > 0) return
  const session = borrowSession
  borrowSession = null
  if (session === null) return
  // We borrowed from a suspension owned by another surface. Hand it back so that
  // surface's own release restores exactly as if the picker had never opened.
  if (session.previousState === 'suspended') {
    if (session.previousSuspender !== null) {
      inputMethodState = 'suspended'
      suspendedBy = session.previousSuspender
      suspendedPreserveUserChoice = session.previousPreserveUserChoice
      englishOwner = null
      return
    }
    requestInputMethod(owner, service, 'native')
    return
  }
  if (session.previousOwner !== null) {
    requestInputMethod(session.previousOwner, service, 'english')
    return
  }
  requestInputMethod(owner, service, 'native')
}

/**
 * Force English on top of whatever the owner model is currently doing (Quick
 * Pick browse). Unlike {@link requestInputMethod} this is an explicit override
 * layer: it snapshots the base state (owner, suspension, preserveUserChoice)
 * and holds the English lock. Nested overrides are supported; the same owner
 * calling twice keeps its original snapshot. Release with
 * {@link releaseEnglishOverride}.
 */
export function acquireEnglishOverride(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  if (englishOverrides.has(owner)) return
  englishOverrides.set(owner, {
    state: inputMethodState,
    owner: englishOwner,
    suspender: suspendedBy,
    preserveUserChoice: suspendedPreserveUserChoice,
  })
  requestInputMethod(owner, service, 'english')
}

/**
 * Remove the override held by `owner`, restoring the base state captured by
 * {@link acquireEnglishOverride}. A borrowed picker underneath stays borrowed
 * (with its suspended session and preserveUserChoice policy untouched); a base
 * with no English goes back to native. No-op when `owner` holds no override.
 */
export function releaseEnglishOverride(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  const snapshot = englishOverrides.get(owner)
  if (snapshot === undefined) return
  englishOverrides.delete(owner)
  if (snapshot.state === 'suspended' && snapshot.suspender !== null) {
    const suspender = snapshot.suspender
    const preserveUserChoice = snapshot.preserveUserChoice
    inputMethodState = 'suspended'
    englishOwner = null
    suspendedBy = suspender
    suspendedPreserveUserChoice = preserveUserChoice
    // Main was holding English for the override; hand it back to the suspended
    // session without restoring the saved method or losing its policy. Checking
    // only the state lets a same-tick borrow return hand the suspension to the
    // original surface (terminal/flash) before this queued call runs.
    inputMethodChain = inputMethodChain
      .then(async () => {
        if (inputMethodState !== 'suspended') return
        if (preserveUserChoice) await service.suspend({ preserveUserChoice: true })
        else await service.suspend()
      })
      .catch((error: unknown) => {
        console.debug('[vim] input method suspend failed; restoring', error)
        if (inputMethodState !== 'suspended') return
        inputMethodState = 'native'
        suspendedBy = null
        suspendedPreserveUserChoice = false
        inputMethodChain = inputMethodChain
          .then(async () => {
            await service.restore()
          })
          .catch((restoreError: unknown) => {
            console.debug('[vim] input method restore failed', restoreError)
          })
      })
    return
  }
  if (snapshot.state === 'english' && snapshot.owner !== null) {
    // The base surface was already holding English; give ownership back without
    // another switch (requestInputMethod only sends IPC on a state transition).
    requestInputMethod(snapshot.owner, service, 'english')
    return
  }
  requestInputMethod(owner, service, 'native')
}

/**
 * Re-check that the OS input method is still English while `owner` (or any
 * current owner when `owner` is `null`) holds it. Used when an in-IME toggle
 * such as a bare `Shift` tap or a stray Normal-mode `compositionstart` flips
 * Chinese back on without a surface/mode transition.
 */
export function reassertInputMethod(
  owner: VimInputMethodOwner | null,
  service: IVimInputMethodService,
): void {
  if (inputMethodState !== 'english' || englishOwner === null) return
  if (owner !== null && englishOwner !== owner) return
  if (reassertQueued) return
  reassertQueued = true
  const holder = englishOwner
  inputMethodChain = inputMethodChain
    .then(async () => {
      reassertQueued = false
      if (inputMethodState !== 'english') return
      if (!(await service.switchToEnglish()) && inputMethodState === 'english') {
        inputMethodState = 'native'
        if (englishOwner === holder) englishOwner = null
      }
    })
    .catch((error: unknown) => {
      reassertQueued = false
      console.debug('[vim] input method re-assert failed; assuming native', error)
      inputMethodState = 'native'
      if (englishOwner === holder) englishOwner = null
    })
}

function enqueueSwitch(
  desired: VimInputMethodTarget,
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  inputMethodChain = inputMethodChain
    .then(async () => {
      if (desired === 'native') {
        await service.restore()
        return
      }
      // `switchToEnglish` reports whether English is active, not whether it
      // switched, so an already-English IME stays deduped; a refusal (null
      // HWND, no IME context) falls back to `native` and retries next stroke.
      if (!(await service.switchToEnglish()) && inputMethodState === 'english') {
        inputMethodState = 'native'
        if (englishOwner === owner) englishOwner = null
      }
    })
    .catch((error: unknown) => {
      console.debug('[vim] input method switch failed; assuming native', error)
      inputMethodState = 'native'
      if (englishOwner === owner) englishOwner = null
    })
}

/**
 * Give English back when `owner` goes away or loses focus. A no-op unless `owner`
 * is the one holding English, so a background group's disposal never yanks
 * Chinese back under the focused group.
 */
export function releaseInputMethod(
  owner: VimInputMethodOwner,
  service: IVimInputMethodService,
): void {
  if (englishOwner !== owner && !(inputMethodState === 'suspended' && suspendedBy === owner)) {
    return
  }
  requestInputMethod(owner, service, 'native')
}

/** Window-level state is module-global; tests settle it between cases. */
export function resetVimInputMethodForTests(): void {
  inputMethodState = null
  englishOwner = null
  suspendedBy = null
  suspendedPreserveUserChoice = false
  reassertQueued = false
  inputMethodChain = Promise.resolve()
  borrowers.clear()
  borrowSession = null
  englishOverrides.clear()
}
