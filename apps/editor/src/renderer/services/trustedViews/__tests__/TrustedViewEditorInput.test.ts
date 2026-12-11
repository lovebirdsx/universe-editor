import { describe, expect, it, vi } from 'vitest'
import { URI, type IDialogService } from '@universe-editor/platform'
import type { ITrustedViewContribution } from '@universe-editor/extensions-common'
import {
  TrustedViewEditorInput,
  type ITrustedViewEditorController,
} from '../../editor/TrustedViewEditorInput.js'

const contribution: ITrustedViewContribution = {
  id: 'acme.status',
  name: 'Editor Service',
  location: 'editor',
  entry: './dist/renderer/status.js',
}

describe('TrustedViewEditorInput', () => {
  it('derives identity from extension + view + key', () => {
    const a = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: 'acme.status',
      key: 'main',
    })
    const b = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: 'acme.status',
      key: 'main',
    })
    const c = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: 'acme.status',
      key: 'other',
    })
    expect(a.id).toBe(b.id)
    expect(a.id).not.toBe(c.id)
    expect(a.getName()).toBe('acme.status')
  })

  it('round-trips state, title and key', () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
      state: { job: 7 },
    })
    const revived = TrustedViewEditorInput.deserialize(input.serialize())
    expect(revived?.id).toBe(input.id)
    expect(revived?.state).toEqual({ job: 7 })
  })

  it('rejects malformed persisted data', () => {
    expect(TrustedViewEditorInput.deserialize(null)).toBeNull()
    expect(TrustedViewEditorInput.deserialize({})).toBeNull()
    expect(TrustedViewEditorInput.deserialize({ viewId: 'x', key: 'k' })).toBeNull()
  })

  it('updates the label through setTitle / setContributionName and fires once', () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    const labels: string[] = []
    input.onDidChangeLabel(() => labels.push(input.getName()))
    input.setContributionName(contribution.name)
    expect(input.getName()).toBe(contribution.name)
    input.setTitle('Server')
    expect(input.getName()).toBe('Server')
    input.setTitle('Server')
    expect(labels).toEqual([contribution.name, 'Server'])
    expect(TrustedViewEditorInput.deserialize(input.serialize())?.getName()).toBe('Server')
  })

  it('exposes a namespaced resource so it cannot collide with a real file', () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    expect(input.resource.scheme).toBe('trusted-view')
    expect(URI.revive(input.resource.toJSON())?.toString()).toBe(input.resource.toString())
  })

  it('keeps hidden tabs alive and forwards visibility to the session bridge', () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    const setVisible = vi.fn()
    const controller: ITrustedViewEditorController = {
      requestSave: async () => true,
      requestRevert: async () => undefined,
      requestClose: async () => true,
      setVisible,
    }
    input.attachController(controller)
    const events: boolean[] = []
    input.onDidChangeVisibility((visible) => events.push(visible))

    expect(input.keepAliveWhenInactive).toBe(true)
    expect(input.isVisible).toBe(true)
    input.setVisible(false)
    input.setVisible(false)
    expect(input.isVisible).toBe(false)
    expect(events).toEqual([false])
    expect(setVisible).toHaveBeenCalledWith(false)
  })

  it('routes save / revert / close through the attached controller', async () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    const controller: ITrustedViewEditorController = {
      requestSave: vi.fn(async () => true),
      requestRevert: vi.fn(async () => undefined),
      requestClose: vi.fn(async () => true),
      setVisible: vi.fn(),
    }
    input.attachController(controller)
    const dialog = { confirm: vi.fn() } as unknown as IDialogService

    input.setDirty(true)
    await expect(input.save()).resolves.toBe(true)
    await input.revert()
    await expect(input.confirmClose(dialog, 'shutdown')).resolves.toBe(true)
    expect(controller.requestClose).toHaveBeenCalledWith('shutdown')
    // An allowed close records the matching teardown reason.
    expect(input.consumeDisposeReason()).toBe('shutdown')
    expect(dialog.confirm).not.toHaveBeenCalled()
  })

  it('keeps a dirty tab open when the controller vetoes the close', async () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    input.attachController({
      requestSave: async () => false,
      requestRevert: async () => undefined,
      requestClose: async () => false,
      setVisible: () => undefined,
    })
    input.setDirty(true)
    await expect(
      input.confirmClose({ confirm: vi.fn() } as unknown as IDialogService),
    ).resolves.toBe(false)
    expect(input.isDirty).toBe(true)
    expect(input.consumeDisposeReason()).toBeUndefined()
  })

  it('never clears dirty optimistically: save() only reports the surface result', async () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    const requestSave = vi.fn(async () => true)
    const controller: ITrustedViewEditorController = {
      requestSave,
      requestRevert: async () => undefined,
      requestClose: async () => true,
      setVisible: vi.fn(),
    }
    input.attachController(controller)
    input.setDirty(true)

    // Success does NOT clear the flag here — the plugin clears it only after the
    // host reports the backing document clean (dirty event / setDirty(false)).
    await expect(input.save()).resolves.toBe(true)
    expect(input.isDirty).toBe(true)

    // A surface that refuses to save (e.g. a mirror tab) must stay dirty.
    requestSave.mockResolvedValue(false)
    await expect(input.save()).resolves.toBe(false)
    expect(input.isDirty).toBe(true)
  })

  it('treats a missing save handler as a failed save while dirty', async () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    // Old core / component registered no save handler: requestSave resolves undefined.
    input.attachController({
      requestSave: async () => undefined,
      requestRevert: async () => undefined,
      requestClose: async () => undefined,
      setVisible: () => undefined,
    })
    input.setDirty(true)
    await expect(input.save()).resolves.toBe(false)
    expect(input.isDirty).toBe(true)

    // Without any bridge (component not mounted yet) the same rule applies.
    const detached = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k2',
    })
    detached.setDirty(true)
    await expect(detached.save()).resolves.toBe(false)
    expect(detached.isDirty).toBe(true)
  })

  it('falls back to the default dialog when no controller closed handler exists', async () => {
    const input = new TrustedViewEditorInput({
      extensionId: 'acme.ext',
      viewId: contribution.id,
      key: 'k1',
    })
    input.setDirty(true)
    const confirm = vi.fn().mockResolvedValue({ choice: 'secondary' })
    const dialog = { confirm } as unknown as IDialogService

    await expect(input.confirmClose(dialog, 'user')).resolves.toBe(true)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(input.isDirty).toBe(false)
    expect(input.consumeDisposeReason()).toBe('close')
  })
})
