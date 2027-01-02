/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shared atomic-write helper for the agent-config stores. Writes use a unique
 *  temp name (pid + sequence) then rename so concurrent writers never share a
 *  temp file and a reader / `fs.watch` never observes a half-written file. The
 *  per-path queue serializes read-modify-write operations within one process.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

const queues = new Map<string, Promise<void>>()
let tmpSeq = 0

/** Run `task` serialized against other operations for the same path. */
export function runFileExclusive<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(task)
  const settled = operation.then(
    () => undefined,
    () => undefined,
  )
  queues.set(path, settled)
  void settled.then(() => {
    if (queues.get(path) === settled) queues.delete(path)
  })
  return operation
}

/** Write atomically; the caller must already hold the per-path queue. */
export async function writeFileAtomicUnlocked(path: string, text: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${tmpSeq++}.tmp`
  try {
    await fs.writeFile(tmp, text, 'utf8')
    await fs.rename(tmp, path)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

export function writeFileAtomic(path: string, text: string): Promise<void> {
  return runFileExclusive(path, () => writeFileAtomicUnlocked(path, text))
}
