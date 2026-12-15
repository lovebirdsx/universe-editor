import { describe, expect, it } from 'vitest'
import {
  ViewContainerLocation,
  type IViewContainerDescriptor,
  type IViewDescriptor,
  type IViewDescriptorService,
} from '@universe-editor/platform'
import { resolveContainerLabel } from '../resolveContainerLabel.js'

function view(containerId: string, name: string): IViewDescriptor {
  return {
    id: `${containerId}.${name}`,
    name,
    containerId,
    componentKey: 'test',
    order: 0,
  }
}

function fakeService(views: readonly IViewDescriptor[]): IViewDescriptorService {
  return { getViewsByContainer: () => views } as unknown as IViewDescriptorService
}

const generated: IViewContainerDescriptor = {
  id: 'workbench.view.generated.sidebar.1',
  label: 'Custom Views',
  icon: 'window',
  order: 0,
  location: ViewContainerLocation.SideBar,
  generated: true,
}

describe('resolveContainerLabel', () => {
  it('keeps the declared label on non-generated containers', () => {
    const container: IViewContainerDescriptor = { ...generated, generated: false, label: 'SCM' }
    expect(resolveContainerLabel(container, fakeService([view('other', 'Commit Changes')]))).toBe(
      'SCM',
    )
  })

  it('borrows the first view name for a generated container', () => {
    expect(resolveContainerLabel(generated, fakeService([view('scm', 'Commit Changes')]))).toBe(
      'Commit Changes',
    )
  })

  it('uses the first view when a generated container holds several views', () => {
    const views = [view('a', 'Outline'), view('b', 'Timeline')]
    expect(resolveContainerLabel(generated, fakeService(views))).toBe('Outline')
  })

  it('falls back to the declared label when a generated container is empty', () => {
    expect(resolveContainerLabel(generated, fakeService([]))).toBe('Custom Views')
  })
})
