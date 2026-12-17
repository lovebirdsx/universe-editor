/*---------------------------------------------------------------------------------------------
 *  Interaction inside an editor area makes its part the open target; window
 *  focus elsewhere (main sidebar) does not.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import {
  ContextKeyService,
  ICommandService,
  IContextKeyService,
  IDialogService,
  IEditorGroupsService,
  InstantiationService,
  ServiceCollection,
} from '@universe-editor/platform'
import { EditorArea } from '../EditorArea.js'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../../services/windows/workbenchDocuments.js'
import { ServicesContext } from '../../useService.js'

vi.mock('../WelcomeEditor.js', () => ({ WelcomeEditor: () => null }))

function setup() {
  const groups = new EditorGroupsService()
  const aux = groups.createAuxiliaryPart({ activate: true })
  const services = new ServiceCollection()
  services.set(IDialogService, {} as never)
  services.set(ICommandService, { executeCommand: async () => undefined } as never)
  services.set(IContextKeyService, new ContextKeyService())
  services.set(IEditorGroupsService, groups)
  render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <EditorArea />
    </ServicesContext.Provider>,
  )
  return { groups, aux, area: screen.getByTestId('part-editorArea') }
}

describe('EditorArea part activation', () => {
  it('focus entering the main editor area activates the main part and retargets opens', () => {
    const { groups, aux, area } = setup()
    expect(groups.activePart).toBe(aux)
    expect(groups.openTargetPart).toBe(aux)
    fireEvent.focusIn(area)
    expect(groups.activePart).toBe(groups.mainPart)
    expect(groups.openTargetPart).toBe(groups.mainPart)
    expect(groups.mainPart.activeGroup.lastActivationPreservedFocus).toBe(true)
  })

  it('focus in a background document does not retarget its part', () => {
    const { groups, aux, area } = setup()
    const auxDoc = document.implementation.createHTMLDocument('aux')
    const mainRegistration = registerWorkbenchDocument(document)
    const auxRegistration = registerWorkbenchDocument(auxDoc)
    try {
      setActiveWorkbenchDocument(auxDoc)
      fireEvent.focusIn(area)
      expect(groups.activePart).toBe(aux)
      expect(groups.openTargetPart).toBe(aux)
    } finally {
      auxRegistration.dispose()
      mainRegistration.dispose()
    }
  })

  it('pointerdown in the main editor area activates the main part', () => {
    const { groups, area } = setup()
    fireEvent.pointerDown(area)
    expect(groups.activePart).toBe(groups.mainPart)
    expect(groups.openTargetPart).toBe(groups.mainPart)
  })
})
