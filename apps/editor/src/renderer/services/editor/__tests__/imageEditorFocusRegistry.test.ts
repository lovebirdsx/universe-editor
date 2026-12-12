import { afterEach, describe, expect, it, vi } from 'vitest'
import { URI } from '@universe-editor/platform'
import { ImageEditorFocusRegistry } from '../ImageEditorFocusRegistry.js'

const RESOURCE = URI.file('/workspace/pic.png')
const registrations: { dispose(): void }[] = []

afterEach(() => {
  ImageEditorFocusRegistry._resetForTests()
  for (const registration of registrations.splice(0)) registration.dispose()
})

describe('ImageEditorFocusRegistry', () => {
  it('focuses the requested group’s preview even when another group registered last', () => {
    const mainFocus = vi.fn()
    const auxFocus = vi.fn()
    registrations.push(
      ImageEditorFocusRegistry.register(RESOURCE, { focus: mainFocus }, { groupId: 1 }),
    )
    registrations.push(
      ImageEditorFocusRegistry.register(RESOURCE, { focus: auxFocus }, { groupId: 2 }),
    )

    expect(ImageEditorFocusRegistry.requestFocus(RESOURCE, 1)).toBe(true)
    expect(mainFocus).toHaveBeenCalledTimes(1)
    expect(auxFocus).not.toHaveBeenCalled()
  })

  it('does not fall back to another group’s preview when the requested group is missing', () => {
    const mainFocus = vi.fn()
    const auxFocus = vi.fn()
    registrations.push(
      ImageEditorFocusRegistry.register(RESOURCE, { focus: mainFocus }, { groupId: 1 }),
    )

    expect(ImageEditorFocusRegistry.requestFocus(RESOURCE, 2)).toBe(true)
    expect(mainFocus).not.toHaveBeenCalled()

    registrations.push(
      ImageEditorFocusRegistry.register(RESOURCE, { focus: auxFocus }, { groupId: 2 }),
    )
    expect(auxFocus).toHaveBeenCalledTimes(1)
    expect(mainFocus).not.toHaveBeenCalled()
  })
})
