/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Resolve a short commit hash to a full commit (with metadata) and open it in
 *  the Git Graph. The git extension keeps repo state on module globals, so the
 *  resolve command takes an explicit repo root instead of reusing that state.
 *--------------------------------------------------------------------------------------------*/

import {
  GitGraphCommands,
  type GitGraphCommitResolutionDto,
} from '@universe-editor/extensions-common'
import {
  ICommandService,
  INotificationService,
  IUriIdentityService,
  localize,
  runWithInvocationModifiers,
  Severity,
  type URI,
} from '@universe-editor/platform'
import { resolveGitRepoRoot } from '../acp/commitRef.js'
import type { IScmService } from '../extensions/ScmService.js'

export type CommitResolution =
  | {
      status: 'ok'
      repoRoot: string
      hash: string
      message: string
      author: string
      date: number
    }
  | { status: 'missing' }
  | { status: 'ambiguous' }
  | { status: 'noRepo' }

export interface CommitReferenceDeps {
  readonly commands: ICommandService | undefined
  readonly scm: IScmService | undefined
  readonly uriIdentity: IUriIdentityService | undefined
  readonly notifications?: INotificationService | undefined
}

const MAX_CACHE_ENTRIES = 500
const cache = new Map<string, Extract<CommitResolution, { status: 'ok' }>>()
const inflight = new Map<string, Promise<CommitResolution>>()

function cacheGet(key: string): Extract<CommitResolution, { status: 'ok' }> | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function cacheSet(key: string, value: Extract<CommitResolution, { status: 'ok' }>): void {
  cache.set(key, value)
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function resolveRepoRoot(
  scm: IScmService,
  uriIdentity: IUriIdentityService,
  sourceUri: URI | undefined,
): string | undefined {
  const roots = scm.sourceControls
    .get()
    .filter(
      (control): control is typeof control & { rootUri: string } =>
        control.id === 'git' && typeof control.rootUri === 'string' && control.rootUri.length > 0,
    )
  if (sourceUri?.scheme === 'file' && roots.length > 0) {
    const path = sourceUri.fsPath
    let best: { root: string; depth: number } | undefined
    for (const { rootUri } of roots) {
      const rel = uriIdentity.relativePathUnder(rootUri, path)
      if (rel === null) continue
      const depth = rel === '' ? 0 : rel.split(/[\\/]/).length
      if (!best || depth < best.depth) best = { root: rootUri, depth }
    }
    if (best) return best.root
  }
  return resolveGitRepoRoot(scm)
}

export function _resetCommitReferenceCacheForTests(): void {
  cache.clear()
  inflight.clear()
}

export function resolveCommitReference(
  deps: CommitReferenceDeps,
  sourceUri: URI | undefined,
  ref: string,
): Promise<CommitResolution> {
  const { commands, scm, uriIdentity } = deps
  if (!commands || !scm || !uriIdentity) return Promise.resolve({ status: 'missing' })
  const repoRoot = resolveRepoRoot(scm, uriIdentity, sourceUri)
  if (!repoRoot) return Promise.resolve({ status: 'noRepo' })
  const normalized = ref.trim().toLowerCase()
  const key = `${uriIdentity.getPathComparisonKey(repoRoot)}\0${normalized}`
  const cached = cacheGet(key)
  if (cached) return Promise.resolve(cached)
  const running = inflight.get(key)
  if (running) return running

  const promise = Promise.resolve(
    commands.executeCommand<GitGraphCommitResolutionDto>(GitGraphCommands.resolveCommit, {
      root: repoRoot,
      ref: normalized,
    }),
  )
    .then((result): CommitResolution => {
      const resolution = normalizeResolution(result, repoRoot)
      if (resolution.status === 'ok') cacheSet(key, resolution)
      return resolution
    })
    .catch(() => ({ status: 'missing' }) as const)
    .finally(() => {
      inflight.delete(key)
    })
  inflight.set(key, promise)
  return promise
}

function normalizeResolution(result: unknown, repoRoot: string): CommitResolution {
  if (typeof result !== 'object' || result === null) return { status: 'missing' }
  const status = (result as { status?: unknown }).status
  if (status === 'missing' || status === 'ambiguous') return { status }
  if (status !== 'ok') return { status: 'missing' }
  const hash = (result as { hash?: unknown }).hash
  if (typeof hash !== 'string' || !/^[0-9a-f]{40}$/i.test(hash)) return { status: 'missing' }
  return {
    status: 'ok',
    repoRoot,
    hash,
    message:
      typeof (result as { message?: unknown }).message === 'string'
        ? (result as { message: string }).message
        : '',
    author:
      typeof (result as { author?: unknown }).author === 'string'
        ? (result as { author: string }).author
        : '',
    date:
      typeof (result as { date?: unknown }).date === 'number'
        ? (result as { date: number }).date
        : 0,
  }
}

/** Open/focus the Git Graph at `ref`; reports a warning when it cannot be resolved. */
export async function openCommitInGitGraph(
  deps: CommitReferenceDeps,
  sourceUri: URI | undefined,
  ref: string,
  target: 'default' | 'side' | 'newWindow' = 'default',
): Promise<void> {
  const resolution = await resolveCommitReference(deps, sourceUri, ref)
  if (resolution.status === 'ok') {
    const mods =
      target === 'newWindow' ? { altKey: true } : target === 'side' ? { ctrlKey: true } : undefined
    await runWithInvocationModifiers(mods, () =>
      deps.commands?.executeCommand('_workbench.openGitGraph', {
        hash: resolution.hash,
        repoRoot: resolution.repoRoot,
      }),
    )
    return
  }
  if (!deps.notifications) return
  const hash = ref.trim()
  if (resolution.status === 'ambiguous') {
    deps.notifications.notify({
      severity: Severity.Warning,
      message: localize('markdown.commitAmbiguous', 'Multiple commits match: {hash}', { hash }),
    })
  } else if (resolution.status === 'noRepo') {
    deps.notifications.notify({
      severity: Severity.Warning,
      message: localize('markdown.commitNoRepo', 'No Git repository is open for commit {hash}', {
        hash,
      }),
    })
  } else {
    deps.notifications.notify({
      severity: Severity.Warning,
      message: localize('markdown.commitNotFound', 'No commit found: {hash}', { hash }),
    })
  }
}
