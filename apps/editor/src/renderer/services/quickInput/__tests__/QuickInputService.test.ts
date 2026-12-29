/*---------------------------------------------------------------------------------------------
 *  Tests for QuickInputService — quickInputVisible ContextKey lifecycle and
 *  onDidChangeState emitter. The ContextKey is what gates which ESC keybinding
 *  the global handler picks, so its correctness across show / accept / hide /
 *  input commit is load-bearing for the ESC routing refactor.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ContextKeyService,
  Event,
  IContextKeyService,
  IStorageService,
  InstantiationService,
  ServiceCollection,
  type IQuickPickItemButtonEvent,
} from '@universe-editor/platform'
import { QuickInputService, type QuickPickState } from '../QuickInputService.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../windows/workbenchDocuments.js'

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  private readonly _map = new Map<string, unknown>()
  readonly onDidChangeWorkspaceScope = Event.None
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this._map.get(key) as T | undefined
  }
  async set(key: string, value: unknown): Promise<void> {
    this._map.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this._map.delete(key)
  }
}

class PendingStorage extends FakeStorage {
  private readonly _pending: Promise<unknown>
  private _resolve!: (value: unknown) => void
  constructor() {
    super()
    this._pending = new Promise((resolve) => {
      this._resolve = resolve
    })
  }
  override async get<T = unknown>(): Promise<T | undefined> {
    return (await this._pending) as T | undefined
  }
  release(value: unknown): void {
    this._resolve(value)
  }
}

function createService(storage: IStorageService = new FakeStorage()): {
  svc: QuickInputService
  ctx: ContextKeyService
} {
  const ctx = new ContextKeyService()
  const services = new ServiceCollection()
  services.set(IStorageService, storage)
  services.set(IContextKeyService, ctx)
  const instantiation = new InstantiationService(services)
  const svc = instantiation.createInstance(QuickInputService)
  return { svc, ctx }
}

describe('QuickInputService — quickInputVisible ContextKey', () => {
  let svc: QuickInputService
  let ctx: ContextKeyService

  beforeEach(() => {
    ;({ svc, ctx } = createService())
  })

  afterEach(() => {
    svc.hide()
  })

  it('initial value is false', () => {
    expect(ctx.get('quickInputVisible')).toBe(false)
  })

  it('pick() shows panel → true; accept → false', async () => {
    let acceptFn: ((items: { id: string; label: string }[]) => void) | undefined
    const captureAcceptHandler = svc.onDidChangeState((state) => {
      if (state?.type === 'pick') acceptFn = state.onAccept
    })

    const promise = svc.pick([{ id: 'a', label: 'A' }])

    expect(ctx.get('quickInputVisible')).toBe(true)

    acceptFn?.([{ id: 'a', label: 'A' }])
    await promise

    expect(ctx.get('quickInputVisible')).toBe(false)
    captureAcceptHandler.dispose()
  })

  it('pick() shows panel → true; hide() → false', async () => {
    const promise = svc.pick([{ id: 'a', label: 'A' }])

    expect(ctx.get('quickInputVisible')).toBe(true)

    svc.hide()
    await promise

    expect(ctx.get('quickInputVisible')).toBe(false)
  })

  it('input() shows panel → true; commit → false', async () => {
    let inputFn: ((value: string) => void) | undefined
    const sub = svc.onDidChangeState((state) => {
      if (state?.type === 'input') inputFn = state.onInput
    })

    const promise = svc.input()

    expect(ctx.get('quickInputVisible')).toBe(true)

    inputFn?.('hello')
    await promise

    expect(ctx.get('quickInputVisible')).toBe(false)
    sub.dispose()
  })

  it('input() shows panel → true; hide() → false', async () => {
    const promise = svc.input()

    expect(ctx.get('quickInputVisible')).toBe(true)

    svc.hide()
    await promise

    expect(ctx.get('quickInputVisible')).toBe(false)
  })

  it('createQuickPick().show() → true; .hide() → false', () => {
    const qp = svc.createQuickPick()
    qp.show()
    expect(ctx.get('quickInputVisible')).toBe(true)

    qp.hide()
    expect(ctx.get('quickInputVisible')).toBe(false)

    qp.dispose()
  })

  it('hide() is a no-op when nothing is visible', () => {
    expect(ctx.get('quickInputVisible')).toBe(false)
    svc.hide()
    expect(ctx.get('quickInputVisible')).toBe(false)
  })

  it('hide() fires the onHide callback (createQuickPick path)', () => {
    const qp = svc.createQuickPick()
    const onHide = vi.fn()
    qp.onDidHide(onHide)

    qp.show()
    expect(onHide).not.toHaveBeenCalled()

    svc.hide()
    expect(onHide).toHaveBeenCalledOnce()

    qp.dispose()
  })

  it('hide() resolves an outstanding pick() with undefined', async () => {
    const promise = svc.pick([{ id: 'a', label: 'A' }])
    svc.hide()
    const result = await promise
    expect(result).toBeUndefined()
  })

  it('hide() resolves an outstanding input() with undefined', async () => {
    const promise = svc.input()
    svc.hide()
    const result = await promise
    expect(result).toBeUndefined()
  })
})

describe('QuickInputService — onDidChangeState', () => {
  it('fires on each state transition', () => {
    const { svc } = createService()
    const states: (QuickPickState | null)[] = []
    const sub = svc.onDidChangeState((s) => states.push(s))

    const qp = svc.createQuickPick()
    qp.show()
    qp.hide()

    expect(states).toHaveLength(2)
    expect(states[0]?.type).toBe('pick')
    expect(states[1]).toBeNull()

    qp.dispose()
    sub.dispose()
  })

  it('currentState reflects the latest state', () => {
    const { svc } = createService()
    expect(svc.currentState).toBeNull()

    const qp = svc.createQuickPick()
    qp.show()
    expect(svc.currentState?.type).toBe('pick')

    qp.hide()
    expect(svc.currentState).toBeNull()

    qp.dispose()
  })

  it('width / preserveDescription flow into the pushed pick state', () => {
    const { svc } = createService()
    const qp = svc.createQuickPick()
    qp.show()

    expect(svc.currentState?.width).toBeUndefined()
    expect(svc.currentState?.preserveDescription).toBe(false)

    qp.width = 760
    qp.preserveDescription = true
    expect(svc.currentState?.width).toBe(760)
    expect(svc.currentState?.preserveDescription).toBe(true)

    qp.dispose()
  })

  it('itemNavigation defaults to false and flows through createQuickPick / pick()', async () => {
    const { svc } = createService()
    const qp = svc.createQuickPick()
    qp.show()
    expect(qp.itemNavigation).toBe(false)
    expect(svc.currentState?.itemNavigation).toBe(false)

    qp.itemNavigation = true
    expect(qp.itemNavigation).toBe(true)
    expect(svc.currentState?.itemNavigation).toBe(true)

    qp.itemNavigation = false
    expect(svc.currentState?.itemNavigation).toBe(false)
    qp.dispose()

    const withOption = svc.pick([{ id: 'a', label: 'A' }], { itemNavigation: true })
    expect(svc.currentState?.itemNavigation).toBe(true)
    svc.hide()
    await expect(withOption).resolves.toBeUndefined()

    const defaultPick = svc.pick([{ id: 'a', label: 'A' }])
    expect(svc.currentState?.itemNavigation).toBe(false)
    svc.hide()
    await expect(defaultPick).resolves.toBeUndefined()
  })

  it('keyMods snapshots the modifiers of the most recent accept (createQuickPick path)', () => {
    const { svc } = createService()
    const qp = svc.createQuickPick<{ id: string; label: string }>()
    qp.show()

    expect(qp.keyMods).toEqual({ ctrl: false, alt: false })

    let accepted: { id: string; label: string }[] | undefined
    qp.onDidAccept((items) => (accepted = items))
    svc.currentState?.onAccept?.([{ id: 'a', label: 'A' }], { ctrl: true, alt: false })

    expect(accepted).toEqual([{ id: 'a', label: 'A' }])
    expect(qp.keyMods).toEqual({ ctrl: true, alt: false })

    qp.dispose()
  })

  it('state.onTriggerItemButton forwards item, button and modifiers to onDidTriggerItemButton', () => {
    const { svc } = createService()
    const qp = svc.createQuickPick<{ id: string; label: string }>()
    qp.show()

    let fired: IQuickPickItemButtonEvent<{ id: string; label: string }> | undefined
    qp.onDidTriggerItemButton((e) => (fired = e))
    const button = { iconId: 'settings-gear' }
    svc.currentState?.onTriggerItemButton?.({ id: 'a', label: 'A' }, button, {
      ctrl: false,
      alt: true,
    })

    expect(fired).toEqual({
      item: { id: 'a', label: 'A' },
      button,
      keyMods: { ctrl: false, alt: true },
    })
    // Triggering an item button does not dismiss the picker.
    expect(svc.currentState).not.toBeNull()

    qp.dispose()
  })

  it('pick() forwards options.onDidTriggerItemButton', async () => {
    const { svc } = createService()
    const spy = vi.fn()
    const promise = svc.pick([{ id: 'a', label: 'A' }], { onDidTriggerItemButton: spy })

    const button = { iconId: 'settings-gear' }
    svc.currentState?.onTriggerItemButton?.({ id: 'a', label: 'A' }, button, {
      ctrl: true,
      alt: false,
    })
    expect(spy).toHaveBeenCalledWith({
      item: { id: 'a', label: 'A' },
      button,
      keyMods: { ctrl: true, alt: false },
    })

    svc.hide()
    await expect(promise).resolves.toBeUndefined()
  })
})

describe('QuickInputService — currentSessionId', () => {
  it('increments when a panel opens from no panel and stays stable across panel updates', () => {
    const { svc } = createService()
    const initial = svc.currentSessionId
    const qp = svc.createQuickPick()

    qp.show()
    const first = svc.currentSessionId
    expect(first).toBe(initial + 1)

    qp.items = [{ id: 'a', label: 'A' }]
    qp.placeholder = 'Search…'
    qp.busy = true
    qp.value = 'x'
    expect(svc.currentSessionId).toBe(first)

    // Re-showing the same panel is a state push, not a new session.
    qp.show()
    expect(svc.currentSessionId).toBe(first)

    qp.dispose()
  })

  it('increments again after hide and reopen', () => {
    const { svc } = createService()
    const qp = svc.createQuickPick()
    qp.show()
    const first = svc.currentSessionId

    qp.hide()
    qp.show()
    expect(svc.currentSessionId).toBe(first + 1)

    svc.hide()
    qp.show()
    expect(svc.currentSessionId).toBe(first + 2)

    qp.dispose()
  })

  it('increments when a new picker displaces the current one', () => {
    const { svc } = createService()
    const first = svc.createQuickPick()
    first.show()
    const id1 = svc.currentSessionId

    const second = svc.createQuickPick()
    second.show()
    const id2 = svc.currentSessionId
    expect(id2).toBe(id1 + 1)

    second.hide()
    const input = svc.input()
    const id3 = svc.currentSessionId
    expect(id3).toBe(id2 + 1)

    svc.hide()
    void input
    second.dispose()
    first.dispose()
  })

  it('increments for pick() and ignores repeated hide() when already hidden', async () => {
    const { svc } = createService()
    const before = svc.currentSessionId
    const pending = svc.pick([{ id: 'a', label: 'A' }])
    expect(svc.currentSessionId).toBe(before + 1)

    svc.hide()
    await expect(pending).resolves.toBeUndefined()
    expect(svc.currentSessionId).toBe(before + 1)

    svc.hide()
    expect(svc.currentSessionId).toBe(before + 1)
  })
})

describe('QuickInputService — document origin', () => {
  it('hides the panel when the window it was opened in closes', async () => {
    const doc = { name: 'aux' } as unknown as Document
    const registration = registerWorkbenchDocument(doc)
    setActiveWorkbenchDocument(doc)
    const { svc } = createService()

    const promise = svc.pick([{ id: 'a', label: 'A' }])
    expect(svc.currentDocument).toBe(doc)

    registration.dispose()

    await expect(promise).resolves.toBeUndefined()
    expect(svc.currentState).toBeNull()
    expect(svc.currentDocument).toBeUndefined()
    svc.dispose()
  })

  it('scopes quickInputVisible to the window the panel is portalled into', async () => {
    const auxDocument = { name: 'aux' } as unknown as Document
    const mainDocument = { name: 'main' } as unknown as Document
    const auxRegistration = registerWorkbenchDocument(auxDocument)
    const mainRegistration = registerWorkbenchDocument(mainDocument)
    setActiveWorkbenchDocument(auxDocument)
    const { svc, ctx } = createService()

    try {
      const promise = svc.pick([{ id: 'a', label: 'A' }])
      await vi.waitFor(() => expect(svc.currentState).not.toBeNull())
      expect(ctx.get('quickInputVisible')).toBe(true)

      setActiveWorkbenchDocument(mainDocument)
      expect(ctx.get('quickInputVisible')).toBe(false)
      // The panel is not migrated or dismissed; only its key visibility is scoped.
      expect(svc.currentState).not.toBeNull()
      expect(svc.currentDocument).toBe(auxDocument)

      setActiveWorkbenchDocument(auxDocument)
      expect(ctx.get('quickInputVisible')).toBe(true)

      svc.hide()
      await expect(promise).resolves.toBeUndefined()
    } finally {
      svc.dispose()
      mainRegistration.dispose()
      auxRegistration.dispose()
    }
  })

  it('keeps the invoking window when the active document changes during the storage read', async () => {
    const auxDocument = { name: 'aux' } as unknown as Document
    const mainDocument = { name: 'main' } as unknown as Document
    const auxRegistration = registerWorkbenchDocument(auxDocument)
    const mainRegistration = registerWorkbenchDocument(mainDocument)
    setActiveWorkbenchDocument(auxDocument)
    const storage = new PendingStorage()
    const { svc } = createService(storage)

    try {
      const promise = svc.pick([{ id: 'a', label: 'A' }], { id: 'recent' })
      setActiveWorkbenchDocument(mainDocument)
      storage.release([])
      await vi.waitFor(() => expect(svc.currentState).not.toBeNull())

      expect(svc.currentDocument).toBe(auxDocument)
      svc.hide()
      await expect(promise).resolves.toBeUndefined()
    } finally {
      svc.dispose()
      mainRegistration.dispose()
      auxRegistration.dispose()
    }
  })

  it('falls back to the main window when the origin window closes during the storage read', async () => {
    const auxDocument = { name: 'aux' } as unknown as Document
    const auxRegistration = registerWorkbenchDocument(auxDocument)
    setActiveWorkbenchDocument(auxDocument)
    const globalDocument = { name: 'main-global' } as unknown as Document
    vi.stubGlobal('document', globalDocument)
    const storage = new PendingStorage()
    const { svc } = createService(storage)

    try {
      const promise = svc.input({ id: 'recent' })
      auxRegistration.dispose()
      storage.release('')
      await vi.waitFor(() => expect(svc.currentState).not.toBeNull())

      expect(svc.currentDocument).toBe(globalDocument)
      svc.hide()
      await expect(promise).resolves.toBeUndefined()
    } finally {
      svc.dispose()
      vi.unstubAllGlobals()
    }
  })
})

describe('QuickInputService — one panel slot, one waiter', () => {
  let svc: QuickInputService
  let ctx: ContextKeyService

  beforeEach(() => {
    ;({ svc, ctx } = createService())
  })

  afterEach(() => {
    svc.hide()
  })

  // A displaced panel used to silently drop its hide callback, leaving whoever
  // was awaiting it hanging forever — for an extension's async showQuickPick
  // that hang crosses RPC back into the extension.
  it('settles a displaced pick() as dismissed instead of stranding it', async () => {
    const first = svc.pick([{ id: 'a', label: 'A' }])
    const second = svc.pick([{ id: 'b', label: 'B' }])
    second.catch(() => undefined)

    await expect(first).resolves.toBeUndefined()
    expect(ctx.get('quickInputVisible')).toBe(true)
  })

  it('settles a displaced showInputBox the same way', async () => {
    const first = svc.input({ value: 'x' })
    const qp = svc.createQuickPick()
    qp.show()

    await expect(first).resolves.toBeUndefined()
    qp.hide()
  })

  it('does not cancel a panel that re-shows itself', async () => {
    const qp = svc.createQuickPick()
    qp.show()
    qp.busy = true
    qp.show()

    expect(ctx.get('quickInputVisible')).toBe(true)
    let hidden = false
    qp.onDidHide(() => {
      hidden = true
    })
    expect(hidden).toBe(false)
    qp.hide()
    expect(hidden).toBe(true)
  })

  it('displacing a createQuickPick() panel fires its onDidHide', () => {
    const qp = svc.createQuickPick()
    const hidden = vi.fn()
    qp.onDidHide(hidden)
    qp.show()
    expect(hidden).not.toHaveBeenCalled()

    const other = svc.createQuickPick()
    other.show()
    expect(hidden).toHaveBeenCalledTimes(1)
    other.hide()
  })

  // SimpleFileDialog hides its own picker from inside onDidHide (`finish` calls
  // qp.hide()). If that synchronous call lands while the slot already belongs to
  // the *new* panel, it fires the newcomer's callback and the newcomer is
  // settled before it ever shows — Ctrl+P would silently do nothing.
  it('does not let a self-hiding panel take the replacing panel down with it', () => {
    const outgoing = svc.createQuickPick()
    outgoing.onDidHide(() => outgoing.hide())
    outgoing.show()

    const incoming = svc.createQuickPick()
    const incomingHidden = vi.fn()
    incoming.onDidHide(incomingHidden)
    incoming.show()

    expect(incomingHidden).not.toHaveBeenCalled()
    expect(ctx.get('quickInputVisible')).toBe(true)

    incoming.busy = true
    expect(ctx.get('quickInputVisible')).toBe(true)

    incoming.hide()
    expect(incomingHidden).toHaveBeenCalledTimes(1)
  })

  it('keeps a pick() dispatched during a self-hiding teardown alive', async () => {
    const outgoing = svc.createQuickPick()
    outgoing.onDidHide(() => outgoing.hide())
    outgoing.show()

    let settled = false
    const picked = svc.pick([{ id: 'b', label: 'B' }]).then((item) => {
      settled = true
      return item
    })
    // Flush the async wrapper's adoption chain before asserting the panel is
    // still open — one microtask is not enough to tell the two apart.
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(settled).toBe(false)

    svc.hide()
    await expect(picked).resolves.toBeUndefined()
  })
})
