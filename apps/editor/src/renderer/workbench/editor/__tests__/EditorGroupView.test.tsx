/*---------------------------------------------------------------------------------------------
 *  Tests for EditorGroupView — tab activation and re-activation focus.
 *
 *  Regression 1: clicking a tab that was not active did not visually activate it
 *  because useGroupVersion's snapshot only tracked *whether* an active editor
 *  existed, not *which* editor was active. All subsequent snapshots returned the
 *  same number, so React skipped the re-render.
 *
 *  Regression 2: re-activating the editor that was already active (running its
 *  command again from the palette / a keybinding) did not move keyboard focus
 *  back into the editor — the snapshot omitted activationId, so nothing
 *  re-rendered and the focus effect never re-ran.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import type { ComponentType } from 'react'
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
  type IDisposable,
  type IEditorInput,
} from '@universe-editor/platform'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { EditorGroupView } from '../EditorGroupView.js'
import { ServicesContext } from '../../useService.js'
import { focusEditorInput } from '../../../services/editor/editorFocus.js'

vi.mock('../../../services/editor/editorFocus.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/editor/editorFocus.js')>()
  return { ...actual, focusEditorInput: vi.fn(() => true) }
})

const focusEditorInputMock = vi.mocked(focusEditorInput)

// ── Helpers ──────────────────────────────────────────────────────────────────

const TYPE_ID = 'test-tab-switch'
const COMPONENT_KEY = 'testTabSwitchEditor'

class TabTestInput extends EditorInput {
  constructor(
    private readonly _name: string,
    private readonly _uri: URI,
  ) {
    super()
  }

  get typeId() {
    return TYPE_ID
  }
  get resource() {
    return this._uri
  }
  getName() {
    return this._name
  }
}

const FakeEditor: ComponentType<{ input: IEditorInput }> = ({ input }) => (
  <div data-testid="active-editor">{input.label}</div>
)

const componentMap = new Map([[COMPONENT_KEY, FakeEditor]])

function makeFakeInstantiation(): InstantiationService {
  const sc = new ServiceCollection()
  sc.set(IDialogService, {
    _serviceBrand: undefined,
    confirm: () => Promise.resolve({ confirmed: false, choice: 'cancel' as const }),
    prompt: () => Promise.resolve(undefined),
  } as IDialogService)
  sc.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand: () => Promise.resolve(undefined),
  } as ICommandService)
  sc.set(IContextKeyService, new ContextKeyService())
  return new InstantiationService(sc)
}

// ── Setup / teardown ─────────────────────────────────────────────────────────

let providerDisposable: IDisposable

beforeEach(() => {
  providerDisposable = EditorRegistry.registerEditorProvider({
    typeId: TYPE_ID,
    componentKey: COMPONENT_KEY,
  })
})

afterEach(() => {
  vi.useRealTimers()
  providerDisposable.dispose()
})

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('EditorGroupView — tab switching', () => {
  it('clicking a non-active tab sets it as active (aria-selected and content)', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('Alpha', URI.file('/test/a.txt'))
    const b = new TabTestInput('Beta', URI.file('/test/b.txt'))
    const c = new TabTestInput('Gamma', URI.file('/test/c.txt'))
    // Open A, B, C in order — C ends up active.
    group.openEditor(a)
    group.openEditor(b)
    group.openEditor(c)

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )

    const tabs = screen.getAllByRole('tab')
    // Initial state: tabs are [Alpha, Beta, Gamma]; Gamma is active.
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('active-editor').textContent).toBe('Gamma')

    // Click the first tab (Alpha).
    fireEvent.click(tabs[0]!)

    // Alpha must now be active; Gamma must no longer be active.
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('false')
    // The editor content area must also update.
    expect(screen.getByTestId('active-editor').textContent).toBe('Alpha')

    svc.dispose()
  })

  it('active tab updates correctly across multiple successive switches', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('First', URI.file('/test/first.txt'))
    const b = new TabTestInput('Second', URI.file('/test/second.txt'))
    group.openEditor(a)
    group.openEditor(b)
    // Second is active.

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )

    const tabs = screen.getAllByRole('tab')

    // Switch to First.
    fireEvent.click(tabs[0]!)
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByTestId('active-editor').textContent).toBe('First')

    // Switch back to Second.
    fireEvent.click(tabs[1]!)
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByTestId('active-editor').textContent).toBe('Second')

    svc.dispose()
  })

  it('clicking the already-active tab is a no-op (stays active)', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('OnlyOne', URI.file('/test/only.txt'))
    const b = new TabTestInput('Other', URI.file('/test/other.txt'))
    group.openEditor(a)
    group.openEditor(b)
    // b is active

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )

    const tabs = screen.getAllByRole('tab')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')

    // Click the already-active tab.
    fireEvent.click(tabs[1]!)
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')

    svc.dispose()
  })

  it('does not focus the editor when keyboard ownership returns to the window', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const editor = new TabTestInput('Main', URI.file('/test/main.txt'))
    group.openEditor(editor)
    svc.setKeyboardOwnerPart(svc.mainPart)
    svc.createAuxiliaryPart({ activate: true })
    expect(svc.activeGroup).not.toBe(group)

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )
    focusEditorInputMock.mockClear()

    // A plain OS window switch/key press reacquires the keyboard but did not
    // activate any editor; it must leave DOM focus where the window had it
    // (e.g. Explorer), not pull it back into the editor.
    act(() => svc.setKeyboardOwnerPart(svc.mainPart))

    expect(svc.activeGroup).toBe(group)
    expect(group.lastActivationPreservedFocus).toBe(true)
    expect(focusEditorInputMock).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('renders file icons in tabs from the shared resolver', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('Alpha', URI.file('/test/alpha.ts'))
    const b = new TabTestInput('Beta', URI.file('/test/package.json'))
    group.openEditor(a)
    group.openEditor(b)

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )

    const tabs = screen.getAllByRole('tab')
    expect(tabs[0]?.querySelector('[data-file-icon="mi-typescript"]')).toBeTruthy()
    expect(tabs[1]?.querySelector('[data-file-icon="mi-nodejs"]')).toBeTruthy()

    svc.dispose()
  })

  it('shows a hover with full resource path and tab state after the delay', () => {
    vi.useFakeTimers()
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('Alpha', URI.file('/test/a.txt'))
    a.setDirty(true)
    group.openEditor(a, { pinned: false })

    render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={group}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )

    const tab = screen.getByRole('tab')
    fireEvent.mouseEnter(tab, { clientX: 10, clientY: 10 })
    act(() => {
      vi.advanceTimersByTime(400)
    })

    expect(screen.queryByTestId('editor-tab-hover')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(150)
    })

    const hover = screen.getByTestId('editor-tab-hover')
    expect(hover.textContent).toContain('Alpha')
    expect(hover.textContent).toContain('/test/a.txt')
    expect(hover.textContent).toContain('Unsaved changes')
    expect(hover.textContent).toContain('Preview')

    fireEvent.mouseLeave(tab)
    expect(screen.queryByTestId('editor-tab-hover')).toBeNull()

    svc.dispose()
  })
})

describe('EditorGroupView — re-activation focus', () => {
  function renderGroup(svc: EditorGroupsService) {
    return render(
      <ServicesContext.Provider value={makeFakeInstantiation()}>
        <EditorGroupView
          group={svc.activeGroup}
          groupsService={svc}
          resolveComponent={(k) => componentMap.get(k)}
        />
      </ServicesContext.Provider>,
    )
  }

  it('re-activating the already-active editor focuses it again', () => {
    // Regression: "open X" while X was already the active editor was a silent
    // no-op down in EditorGroupModel, so this view never re-ran its focus
    // effect and keyboard focus stayed in the quick input / side bar.
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('Alpha', URI.file('/test/a.txt'))
    group.openEditor(a)
    renderGroup(svc)
    focusEditorInputMock.mockClear()

    act(() => group.setActive(a))

    expect(focusEditorInputMock).toHaveBeenCalledTimes(1)
    expect(focusEditorInputMock).toHaveBeenCalledWith(a, expect.anything(), group.id)

    svc.dispose()
  })

  it('re-activating with preserveFocus leaves focus where it is', () => {
    const svc = new EditorGroupsService()
    const group = svc.activeGroup
    const a = new TabTestInput('Alpha', URI.file('/test/a.txt'))
    group.openEditor(a)
    renderGroup(svc)
    focusEditorInputMock.mockClear()

    act(() => group.setActive(a, { preserveFocus: true }))

    expect(focusEditorInputMock).not.toHaveBeenCalled()

    svc.dispose()
  })
})
