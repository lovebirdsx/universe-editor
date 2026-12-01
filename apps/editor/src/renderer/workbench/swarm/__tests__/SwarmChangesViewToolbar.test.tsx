import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  IEditorService,
  InstantiationService,
  ServiceCollection,
  type IEditorInput,
  type IEditorService as IEditorServiceType,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import { ChangesReviewEditorInput } from '../../../services/editor/ChangesReviewEditorInput.js'
import { SwarmChangesViewToolbar } from '../SwarmChangesViewToolbar.js'
import { swarmChangesViewState } from '../swarmChangesViewState.js'

function setup() {
  const opened: IEditorInput[] = []
  const services = new ServiceCollection()
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor: (input: IEditorInput) => {
      opened.push(input)
      return Promise.resolve(undefined)
    },
  } as unknown as IEditorServiceType)
  const inst = new InstantiationService(services)
  const result = render(
    <ServicesContext.Provider value={inst}>
      <SwarmChangesViewToolbar />
    </ServicesContext.Provider>,
  )
  return { ...result, opened }
}

afterEach(() => {
  cleanup()
  swarmChangesViewState._resetForTests()
})

describe('SwarmChangesViewToolbar', () => {
  it('renders no actions until a review is selected', () => {
    setup()
    expect(screen.queryByTestId('scm-title-action-swarmChanges.review')).toBeNull()
  })

  it('opens a latest-version review for the selected review', () => {
    swarmChangesViewState.select('42')
    const { opened } = setup()

    fireEvent.click(screen.getByTestId('scm-title-action-swarmChanges.review'))

    expect(opened).toHaveLength(1)
    const input = opened[0]
    expect(input).toBeInstanceOf(ChangesReviewEditorInput)
    expect((input as ChangesReviewEditorInput).id).toBe('changesReview:swarm:42:latest')
  })
})
