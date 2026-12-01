/*---------------------------------------------------------------------------------------------
 *  Runtime-only commands are absent until the owning extension activates, and
 *  executing them does not trigger activation (they are not contributed). The
 *  registry's change event is the readiness signal to wait on.
 *--------------------------------------------------------------------------------------------*/

import { CommandsRegistry } from '@universe-editor/platform'

/** Upper bound for an extension that never activates (disabled / not installed). */
const DEFAULT_TIMEOUT_MS = 5000

export function waitForCommand(
  commandId: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (CommandsRegistry.getCommand(commandId)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (ready: boolean): void => {
      subscription.dispose()
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      resolve(ready)
    }
    const onAbort = (): void => done(false)
    const timer = setTimeout(() => done(false), timeoutMs)
    const subscription = CommandsRegistry.onDidChangeCommands(() => {
      // Also fired on unregistration, so re-check rather than assume.
      if (CommandsRegistry.getCommand(commandId)) done(true)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
