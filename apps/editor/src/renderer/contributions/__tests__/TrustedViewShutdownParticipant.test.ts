/*---------------------------------------------------------------------------------------------
 *  Tests for TrustedViewShutdownParticipant
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  IDialogService,
  IEditorGroupsService,
  LifecycleService,
  ShutdownReason,
} from '@universe-editor/platform'
import { TrustedViewShutdownParticipant } from '../TrustedViewShutdownParticipant.js'
import type { ITrustedViewEditorController } from '../../services/editor/TrustedViewEditorInput.js'
import { TrustedViewEditorInput } from '../../services/editor/TrustedViewEditorInput.js'

function makeInput(dirty: boolean): TrustedViewEditorInput {
  const input = new TrustedViewEditorInput({
    extensionId: 'acme.ext',
    viewId: 'acme.status',
    key: 'k1',
  })
  input.setDirty(dirty)
  return input
}

function makeGroups(inputs: TrustedViewEditorInput[]): IEditorGroupsService {
  return {
    groups: [{ editors: inputs }],
  } as unknown as IEditorGroupsService
}

function makeDialog(choice: 'primary' | 'secondary' | 'cancel'): IDialogService {
  return { confirm: vi.fn().mockResolvedValue({ choice }) } as unknown as IDialogService
}

function makeParticipant(
  inputs: TrustedViewEditorInput[],
  dialog: IDialogService = makeDialog('secondary'),
): { lifecycle: LifecycleService; participant: TrustedViewShutdownParticipant } {
  const lifecycle = new LifecycleService()
  const participant = new TrustedViewShutdownParticipant(lifecycle, makeGroups(inputs), dialog)
  return { lifecycle, participant }
}

const controller = (
  requestClose: ITrustedViewEditorController['requestClose'],
): ITrustedViewEditorController => ({
  requestSave: async () => true,
  requestRevert: async () => undefined,
  requestClose,
  setVisible: () => undefined,
})

describe('TrustedViewShutdownParticipant', () => {
  it('does not veto or prompt when no trusted view is dirty', async () => {
    const dialog = makeDialog('secondary')
    const { lifecycle } = makeParticipant([makeInput(false)], dialog)

    await expect(lifecycle.confirmBeforeShutdown(ShutdownReason.Quit)).resolves.toBe(false)
    expect(dialog.confirm).not.toHaveBeenCalled()
  })

  it('lets shutdown proceed when the extension allows the close', async () => {
    const input = makeInput(true)
    input.attachController(controller(async () => true))
    const dialog = makeDialog('secondary')
    const { lifecycle } = makeParticipant([input], dialog)

    await expect(lifecycle.confirmBeforeShutdown(ShutdownReason.Quit)).resolves.toBe(false)
    expect(dialog.confirm).not.toHaveBeenCalled()
    expect(input.consumeDisposeReason()).toBe('shutdown')
  })

  it('vetoes shutdown when the extension keeps the document open', async () => {
    const input = makeInput(true)
    input.attachController(controller(async () => false))
    const { lifecycle } = makeParticipant([input])

    await expect(lifecycle.confirmBeforeShutdown(ShutdownReason.CloseWindow)).resolves.toBe(true)
    expect(input.isDirty).toBe(true)
    expect(input.consumeDisposeReason()).toBeUndefined()
  })

  it('falls back to the dialog and vetoes on cancel', async () => {
    const input = makeInput(true)
    const dialog = makeDialog('cancel')
    const { lifecycle } = makeParticipant([input], dialog)

    await expect(lifecycle.confirmBeforeShutdown(ShutdownReason.Reload)).resolves.toBe(true)
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
  })
})
