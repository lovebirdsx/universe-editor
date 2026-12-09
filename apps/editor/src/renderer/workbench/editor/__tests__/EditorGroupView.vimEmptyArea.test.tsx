/*---------------------------------------------------------------------------------------------
 *  Vim on an empty editor group: the group body registers an `editorArea` surface
 *  only while no editor is active, and closing the last editor hands focus to the
 *  body when focus was in the editor area (never when it was elsewhere).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ComponentType } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import {
  ContextKeyService,
  EditorInput,
  ICommandService,
  IContextKeyService,
  IDialogService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IEditorGroup,
} from '@universe-editor/platform'
import { __resetVimSurfacesForTests, getActiveVimSurface } from '@universe-editor/workbench-ui'
import { EditorGroupView } from '../EditorGroupView.js'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { ServicesContext } from '../../useService.js'

const stubDialog = {
  _serviceBrand: undefined,
  confirm: async () => ({ confirmed: false, choice: 'cancel' as const }),
  prompt: async () => undefined,
}

const stubCommand = {
  _serviceBrand: undefined,
  async executeCommand() {
    return undefined
  },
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

function FakeComponent() {
  return (
    <div data-testid="fake-editor" tabIndex={0}>
      editor
    </div>
  )
}

const components = new Map<string, ComponentType<unknown>>([['fake', FakeComponent]])

function renderGroup(group: IEditorGroup, groupsService: EditorGroupsService) {
  const services = new ServiceCollection()
  services.set(IDialogService, stubDialog)
  services.set(ICommandService, stubCommand)
  services.set(IContextKeyService, new ContextKeyService())
  const instantiation = new InstantiationService(services)
  return render(
    <ServicesContext.Provider value={instantiation}>
      <EditorGroupView
        group={group}
        groupsService={groupsService}
        resolveComponent={((key: string) => components.get(key)) as never}
      />
    </ServicesContext.Provider>,
  )
}

describe('EditorGroupView empty area vim surface', () => {
  beforeEach(() => {
    __resetVimSurfacesForTests()
  })
  afterEach(() => {
    cleanup()
    __resetVimSurfacesForTests()
  })

  it('registers an editorArea surface when the group has no editor', () => {
    const svc = new EditorGroupsService()
    const view = renderGroup(svc.activeGroup, svc)
    const body = view.getByTestId('editor-group-body')
    body.focus()

    const active = getActiveVimSurface(document)
    expect(active?.surface.kind).toBe('editorArea')
    expect(active?.surfaceKey).toBe(`editorArea:${svc.activeGroup.id}`)
  })

  it('keeps the surface inactive while an editor is open', () => {
    const svc = new EditorGroupsService()
    svc.activeGroup.openEditor(new FakeEditor('a'))
    const view = renderGroup(svc.activeGroup, svc)
    view.getByTestId('editor-group-body').focus()

    expect(getActiveVimSurface(document)?.surface.kind).not.toBe('editorArea')
  })

  it('yields Space and Enter to a focused control in the empty area', () => {
    const svc = new EditorGroupsService()
    const view = renderGroup(svc.activeGroup, svc)
    const body = view.getByTestId('editor-group-body')
    const button = document.createElement('button')
    body.appendChild(button)
    button.focus()

    expect(getActiveVimSurface(document)).toBeUndefined()

    button.remove()
  })

  it('moves focus to the blank body when the last editor closes', () => {
    const svc = new EditorGroupsService()
    const input = new FakeEditor('a')
    svc.activeGroup.openEditor(input)
    const view = renderGroup(svc.activeGroup, svc)
    const body = view.getByTestId('editor-group-body')
    // The removed editor takes DOM focus with it; the browser parks focus on <body>.
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)

    act(() => {
      svc.activeGroup.closeEditor(input)
    })

    expect(document.activeElement).toBe(body)
    expect(getActiveVimSurface(document)?.surface.kind).toBe('editorArea')
  })

  it('leaves focus alone when the last editor closes from elsewhere', () => {
    const svc = new EditorGroupsService()
    const input = new FakeEditor('a')
    svc.activeGroup.openEditor(input)
    renderGroup(svc.activeGroup, svc)
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()

    act(() => {
      svc.activeGroup.closeEditor(input)
    })

    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})
