/*---------------------------------------------------------------------------------------------
 *  Keep-alive editor slots (trusted views):
 *  - hidden tabs stay mounted, visibility is forwarded instead of unloading;
 *  - the regular (non keep-alive) rendering path is unchanged.
 *
 *  jsdom has no layout engine, so this file asserts DOM identity / mounting /
 *  visibility only. The slot's real height must be checked in the running
 *  editor (see the A5 report), not here.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import {
  ContextKeyService,
  EditorInput,
  EditorRegistry,
  ICommandService,
  IContextKeyService,
  IDialogService,
  InstantiationService,
  ServiceCollection,
  URI,
  type ICommandService as ICommandServiceType,
  type IConfirmResult,
  type IDialogService as IDialogServiceType,
  type IEditorInput,
} from '@universe-editor/platform'
import { EditorGroupView } from '../EditorGroupView.js'
import { useEditorPresentationId, useEditorSlotVisible } from '../EditorGroupContext.js'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { ServicesContext } from '../../useService.js'

const stubDialog: IDialogServiceType = {
  _serviceBrand: undefined,
  confirm: async (): Promise<IConfirmResult> => ({ confirmed: false, choice: 'cancel' }),
  prompt: async () => undefined,
}

const stubCommand: ICommandServiceType = {
  _serviceBrand: undefined,
  async executeCommand() {
    return undefined
  },
}

function renderWithServices(node: React.ReactNode) {
  const services = new ServiceCollection()
  services.set(IDialogService, stubDialog)
  services.set(ICommandService, stubCommand)
  services.set(IContextKeyService, new ContextKeyService())
  const inst = new InstantiationService(services)
  return render(<ServicesContext.Provider value={inst}>{node}</ServicesContext.Provider>)
}

const mounts = new Map<string, number>()
const unmounts = new Map<string, number>()

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

class FakeEditor extends EditorInput {
  constructor(private readonly _name: string) {
    super()
  }
  get typeId() {
    return 'fake'
  }
  get resource() {
    return URI.file(`D:/${this._name}.txt`)
  }
  getName() {
    return this._name
  }
}

class KeepAliveEditor extends EditorInput {
  readonly visibilityChanges: boolean[] = []
  private _visible = true
  constructor(private readonly _name: string) {
    super()
  }
  get typeId() {
    return 'keepAlive'
  }
  get resource() {
    return URI.from({ scheme: 'trusted-view', path: `/${this._name}` })
  }
  getName() {
    return this._name
  }
  override get keepAliveWhenInactive(): boolean {
    return true
  }
  get isVisible(): boolean {
    return this._visible
  }
  override setVisible(visible: boolean): void {
    if (this._visible === visible) return
    this._visible = visible
    this.visibilityChanges.push(visible)
  }
}

class LazyLayoutEditor extends EditorInput {
  private _visible = true
  constructor(private readonly _name: string) {
    super()
  }
  get typeId() {
    return 'lazyLayout'
  }
  get resource() {
    return URI.from({ scheme: 'acp-session', path: `/${this._name}` })
  }
  getName() {
    return this._name
  }
  override get keepAliveWhenInactive(): boolean {
    return true
  }
  override get lazyKeepAliveMount(): boolean {
    return true
  }
  override get preserveLayoutWhenInactive(): boolean {
    return true
  }
  get isVisible(): boolean {
    return this._visible
  }
  override setVisible(visible: boolean): void {
    this._visible = visible
  }
}

function LazyLayoutComponent({ input }: { input: LazyLayoutEditor }) {
  const presentationId = useEditorPresentationId()
  const visible = useEditorSlotVisible()
  const name = input.getName()
  useEffect(() => {
    bump(mounts, name)
    return () => bump(unmounts, name)
  }, [name])
  return (
    <div
      data-testid={`lazy-${name}`}
      data-presentation-id={presentationId}
      data-slot-visible-context={String(visible)}
    />
  )
}

function FakeComponent({ input }: { input: FakeEditor }) {
  return <div data-testid="fake-editor">{input.label}</div>
}

function KeepAliveComponent({ input }: { input: KeepAliveEditor }) {
  const name = input.getName()
  // Mount/unmount regardless of the hidden attribute: a hidden slot that
  // unloads here would be the regression this test guards against.
  useEffect(() => {
    bump(mounts, name)
    return () => bump(unmounts, name)
  }, [name])
  return (
    <div data-testid={`keep-alive-${name}`} data-visible={String(input.isVisible)}>
      {name}
    </div>
  )
}

const components = new Map<string, React.ComponentType<{ input: IEditorInput }>>([
  ['fake', FakeComponent as unknown as React.ComponentType<{ input: IEditorInput }>],
  ['keepAlive', KeepAliveComponent as unknown as React.ComponentType<{ input: IEditorInput }>],
  ['lazyLayout', LazyLayoutComponent as unknown as React.ComponentType<{ input: IEditorInput }>],
])

function resolveComponent(key: string) {
  return components.get(key)
}

describe('EditorGroupView keep-alive slots', () => {
  it('keeps hidden trusted-view tabs mounted and forwards visibility', () => {
    mounts.clear()
    unmounts.clear()
    const fake = EditorRegistry.registerEditorProvider({ typeId: 'fake', componentKey: 'fake' })
    const alive = EditorRegistry.registerEditorProvider({
      typeId: 'keepAlive',
      componentKey: 'keepAlive',
    })
    try {
      const svc = new EditorGroupsService()
      const a = new KeepAliveEditor('a')
      const b = new KeepAliveEditor('b')
      const c = new FakeEditor('c')
      svc.activeGroup.openEditor(a)
      svc.activeGroup.openEditor(b)
      svc.activeGroup.openEditor(c)

      const { container, unmount } = renderWithServices(
        <EditorGroupView
          group={svc.activeGroup}
          groupsService={svc}
          resolveComponent={resolveComponent}
        />,
      )

      const slotA = container.querySelector<HTMLElement>('[data-editor-slot="trusted-view:/a"]')
      const slotB = container.querySelector<HTMLElement>('[data-editor-slot="trusted-view:/b"]')
      expect(slotA).not.toBeNull()
      expect(slotB).not.toBeNull()
      expect(slotA!.hasAttribute('hidden')).toBe(true)
      expect(slotB!.hasAttribute('hidden')).toBe(true)
      expect(screen.getByTestId('fake-editor').textContent).toBe('c')

      const nodeA = screen.getByTestId('keep-alive-a')
      const nodeB = screen.getByTestId('keep-alive-b')
      // StrictMode runs mount → cleanup → mount once; record that baseline.
      const aMounts = mounts.get('a') ?? 0
      const bMounts = mounts.get('b') ?? 0
      const aUnmounts = unmounts.get('a') ?? 0
      const bUnmounts = unmounts.get('b') ?? 0
      expect(aMounts).toBeGreaterThan(0)
      expect(bMounts).toBeGreaterThan(0)

      // Switch to the first trusted view: the other stays mounted.
      fireEvent.click(screen.getAllByRole('tab')[0]!)
      expect(slotA!.hasAttribute('hidden')).toBe(false)
      expect(slotB!.hasAttribute('hidden')).toBe(true)
      expect(screen.queryByTestId('fake-editor')).toBeNull()
      expect(screen.getByTestId('keep-alive-a')).toBe(nodeA)
      expect(screen.getByTestId('keep-alive-b')).toBe(nodeB)
      expect(unmounts.get('a') ?? 0).toBe(aUnmounts)
      expect(unmounts.get('b') ?? 0).toBe(bUnmounts)

      // Both trusted views visible through their tab sequence; the ordinary
      // editor still renders through the untouched direct-child path.
      fireEvent.click(screen.getAllByRole('tab')[1]!)
      expect(slotA!.hasAttribute('hidden')).toBe(true)
      expect(slotB!.hasAttribute('hidden')).toBe(false)
      expect(screen.getByTestId('keep-alive-a')).toBe(nodeA)
      expect(screen.getByTestId('keep-alive-b')).toBe(nodeB)

      fireEvent.click(screen.getAllByRole('tab')[2]!)
      expect(slotA!.hasAttribute('hidden')).toBe(true)
      expect(slotB!.hasAttribute('hidden')).toBe(true)
      expect(screen.getByTestId('fake-editor').textContent).toBe('c')
      expect(screen.getByTestId('keep-alive-a')).toBe(nodeA)
      expect(screen.getByTestId('keep-alive-b')).toBe(nodeB)
      expect(unmounts.get('a') ?? 0).toBe(aUnmounts)
      expect(unmounts.get('b') ?? 0).toBe(bUnmounts)

      // Initial activation c hid both; switching to a showed it; b then showed
      // b and hid a; returning to c hid both.
      expect(a.visibilityChanges).toEqual([false, true, false])
      expect(b.visibilityChanges).toEqual([false, true, false])

      act(() => unmount())
      expect(mounts.get('a')).toBe(aMounts)
      expect(mounts.get('b')).toBe(bMounts)
      expect(unmounts.get('a')).toBe(aUnmounts + 1)
      expect(unmounts.get('b')).toBe(bUnmounts + 1)
    } finally {
      alive.dispose()
      fake.dispose()
    }
  })

  it('lazily mounts session-style keep-alive slots and hides them without losing layout', () => {
    mounts.clear()
    unmounts.clear()
    const lazy = EditorRegistry.registerEditorProvider({
      typeId: 'lazyLayout',
      componentKey: 'lazyLayout',
    })
    const fake = EditorRegistry.registerEditorProvider({ typeId: 'fake', componentKey: 'fake' })
    try {
      const svc = new EditorGroupsService()
      const a = new LazyLayoutEditor('a')
      const b = new LazyLayoutEditor('b')
      const c = new FakeEditor('c')
      svc.activeGroup.openEditor(a)
      svc.activeGroup.openEditor(b)
      svc.activeGroup.openEditor(c)

      const { container, unmount } = renderWithServices(
        <EditorGroupView
          group={svc.activeGroup}
          groupsService={svc}
          resolveComponent={resolveComponent}
        />,
      )

      const slotA = container.querySelector<HTMLElement>('[data-editor-slot="acp-session:/a"]')
      const slotB = container.querySelector<HTMLElement>('[data-editor-slot="acp-session:/b"]')
      expect(slotA).not.toBeNull()
      expect(slotB).not.toBeNull()
      // Never activated: placeholder slot exists but its component is not mounted.
      expect(screen.queryByTestId('lazy-a')).toBeNull()
      expect(screen.queryByTestId('lazy-b')).toBeNull()
      expect(unmounts.get('a') ?? 0).toBe(0)
      expect(screen.getByTestId('fake-editor').textContent).toBe('c')

      // Activating a mounts it and marks the slot visible.
      fireEvent.click(screen.getAllByRole('tab')[0]!)
      const nodeA = screen.getByTestId('lazy-a')
      expect(nodeA.getAttribute('data-presentation-id')).toBe(a.id)
      expect(nodeA.getAttribute('data-slot-visible-context')).toBe('true')
      expect(slotA!.getAttribute('data-slot-visible')).toBe('true')
      expect(slotA!.hasAttribute('hidden')).toBe(false)
      expect(slotA!.hasAttribute('inert')).toBe(false)
      // Effects may mount → cleanup → mount once under the test StrictMode baseline.
      const aMounts = mounts.get('a') ?? 0
      const aUnmounts = unmounts.get('a') ?? 0
      expect(screen.queryByTestId('lazy-b')).toBeNull()

      // Leaving a hides it in place: layout preserved (no hidden), inert for
      // interaction/a11y, visibility context false, same DOM node kept.
      fireEvent.click(screen.getAllByRole('tab')[1]!)
      const nodeB = screen.getByTestId('lazy-b')
      expect(screen.getByTestId('lazy-a')).toBe(nodeA)
      expect(nodeA.getAttribute('data-slot-visible-context')).toBe('false')
      expect(nodeA.getAttribute('data-presentation-id')).toBe(a.id)
      expect(slotA!.getAttribute('data-slot-visible')).toBe('false')
      expect(slotA!.hasAttribute('hidden')).toBe(false)
      expect(slotA!.getAttribute('aria-hidden')).toBe('true')
      expect(slotA!.hasAttribute('inert')).toBe(true)
      expect(nodeB.getAttribute('data-presentation-id')).toBe(b.id)
      const bMounts = mounts.get('b') ?? 0
      const bUnmounts = unmounts.get('b') ?? 0
      expect(mounts.get('a') ?? 0).toBe(aMounts)
      expect(unmounts.get('a') ?? 0).toBe(aUnmounts)

      // The ordinary editor still uses the direct-child path while both
      // session slots stay mounted offscreen.
      fireEvent.click(screen.getAllByRole('tab')[2]!)
      expect(screen.getByTestId('fake-editor').textContent).toBe('c')
      expect(slotA!.getAttribute('data-slot-visible')).toBe('false')
      expect(slotB!.getAttribute('data-slot-visible')).toBe('false')
      expect(screen.getByTestId('lazy-a')).toBe(nodeA)
      expect(screen.getByTestId('lazy-b')).toBe(nodeB)
      expect(mounts.get('a') ?? 0).toBe(aMounts)
      expect(mounts.get('b') ?? 0).toBe(bMounts)
      expect(unmounts.get('a') ?? 0).toBe(aUnmounts)
      expect(unmounts.get('b') ?? 0).toBe(bUnmounts)
      expect(a.isVisible).toBe(false)
      expect(b.isVisible).toBe(false)

      act(() => unmount())
      expect(unmounts.get('a')).toBe(aUnmounts + 1)
      expect(unmounts.get('b')).toBe(bUnmounts + 1)
    } finally {
      fake.dispose()
      lazy.dispose()
    }
  })

  it('renders a group without keep-alive editors through the plain path', () => {
    const fake = EditorRegistry.registerEditorProvider({ typeId: 'fake', componentKey: 'fake' })
    try {
      const svc = new EditorGroupsService()
      svc.activeGroup.openEditor(new FakeEditor('c'))
      renderWithServices(
        <EditorGroupView
          group={svc.activeGroup}
          groupsService={svc}
          resolveComponent={resolveComponent}
        />,
      )

      // No slot wrapper at all: the provider's component is the body's child.
      const body = screen.getByTestId('editor-group-body')
      expect(body.querySelector('[data-editor-slot]')).toBeNull()
      const rendered = screen.getByTestId('fake-editor')
      expect(rendered.parentElement).toBe(body)
    } finally {
      fake.dispose()
    }
  })
})
