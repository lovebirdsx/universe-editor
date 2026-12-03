import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  ConfigurationService,
  ConfigurationTarget,
  DisposableStore,
  IConfigurationService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IFileService,
} from '@universe-editor/platform'
import { afterEach, describe, expect, it } from 'vitest'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../../services/editor/DiffEditorRegistry.js'
import { DIFF_EDITOR_LAYOUT_KEY } from '../../../services/editor/diffEditorLayout.js'
import { ServicesContext } from '../../useService.js'
import { DiffEditorLayoutPicker } from '../DiffEditorLayoutPicker.js'
import type { monaco } from '../monaco/MonacoLoader.js'

const store = new DisposableStore()
const groupId = 7

function renderPicker() {
  const config = store.add(new ConfigurationService())
  const input = store.add(
    new DiffEditorInput(
      URI.file('/ws/a.txt'),
      'before',
      'after',
      undefined,
      undefined,
      false,
      {} as IFileService,
    ),
  )
  const services = new ServiceCollection()
  services.set(IConfigurationService, config)
  render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <DiffEditorLayoutPicker input={input} groupId={groupId} />
    </ServicesContext.Provider>,
  )
  return { config, input, trigger: screen.getByRole('button', { name: 'Diff View Layout' }) }
}

function makeDiffWidget(sideBySide: boolean) {
  const host = document.createElement('div')
  const root = host.appendChild(document.createElement('div'))
  root.className = 'monaco-diff-editor'
  root.classList.toggle('side-by-side', sideBySide)
  const widget = {
    getContainerDomNode: () => host,
  } as unknown as monaco.editor.IStandaloneDiffEditor
  return { root, widget }
}

function option(name: string) {
  return screen.getByRole('menuitemradio', { name })
}

afterEach(() => {
  cleanup()
  DiffEditorRegistry._resetForTests()
  store.clear()
})

describe('DiffEditorLayoutPicker', () => {
  it('checks the effective mode and persists a keyboard selection in user settings', () => {
    const { config, trigger } = renderPicker()
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    expect(document.activeElement).toBe(menu)
    expect(option('Automatic').getAttribute('aria-checked')).toBe('true')

    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    const sideBySide = option('Side by Side')
    expect(menu.getAttribute('aria-activedescendant')).toBe(sideBySide.id)
    expect(sideBySide.getAttribute('aria-checked')).toBe('false')
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(config.getLayerSnapshot(ConfigurationTarget.User)[DIFF_EDITOR_LAYOUT_KEY]).toBe(
      'sideBySide',
    )

    fireEvent.click(trigger)
    expect(option('Side by Side').getAttribute('aria-checked')).toBe('true')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('reports the actual automatic layout from this group as the diff changes', async () => {
    const { input, trigger } = renderPicker()
    const { root, widget } = makeDiffWidget(false)
    DiffEditorRegistry.register(input, makeDiffWidget(true).widget, groupId + 1)

    fireEvent.click(trigger)
    expect(option('Automatic').getAttribute('aria-checked')).toBe('true')
    act(() => DiffEditorRegistry.register(input, widget, groupId))
    expect(option('Automatic (Currently Inline)').getAttribute('aria-checked')).toBe('true')
    expect(option('Inline').getAttribute('aria-checked')).toBe('false')

    root.classList.add('side-by-side')
    await waitFor(() => expect(option('Automatic (Currently Side by Side)')).toBeTruthy())
    act(() => DiffEditorRegistry.unregister(input, widget))
    expect(option('Automatic').getAttribute('aria-checked')).toBe('true')
  })
})
