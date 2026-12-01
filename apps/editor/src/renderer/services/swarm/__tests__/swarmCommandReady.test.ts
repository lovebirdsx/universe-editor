import { afterEach, describe, expect, it } from 'vitest'
import { CommandsRegistry, type IDisposable } from '@universe-editor/platform'
import { waitForCommand } from '../swarmCommandReady.js'

const registrations: IDisposable[] = []

function register(id: string): void {
  registrations.push(CommandsRegistry.registerCommand(id, () => undefined))
}

afterEach(() => {
  for (const registration of registrations.splice(0)) registration.dispose()
})

describe('waitForCommand', () => {
  it('resolves immediately when the command is already registered', async () => {
    register('test.ready.existing')
    await expect(waitForCommand('test.ready.existing')).resolves.toBe(true)
  })

  it('resolves as soon as the command registers', async () => {
    const pending = waitForCommand('test.ready.late')
    register('test.ready.late')
    await expect(pending).resolves.toBe(true)
  })

  it('times out when only unrelated commands register', async () => {
    const pending = waitForCommand('test.ready.absent', undefined, 20)
    register('test.ready.unrelated')
    await expect(pending).resolves.toBe(false)
  })

  it('stops waiting when the caller aborts', async () => {
    const controller = new AbortController()
    const pending = waitForCommand('test.ready.aborted', controller.signal)
    controller.abort()
    await expect(pending).resolves.toBe(false)
  })
})
