/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  remoteTree — pure builder for the merged Remote Explorer "Targets" tree.
 *  Folds the three former data sources (SSH targets / WSL distros / live
 *  connections) plus remote-ssh recent workspaces into a group -> target ->
 *  recent structure. Component-free so it runs in the renderer-node test
 *  project; the view only renders + folds + wires events.
 *--------------------------------------------------------------------------------------------*/

import {
  REMOTE_SCHEME,
  WSL_AUTHORITY_PREFIX,
  isWslAuthority,
  normalizeRemoteAuthority,
  toDisplayPath,
  wslAuthorityForDistro,
  type IRecentWorkspace,
  type URI,
} from '@universe-editor/platform'
import type {
  RemoteConnectionStateDto,
  RemoteConnectionStatusDto,
  WslDistroDto,
} from '../../../shared/ipc/remoteStatusService.js'
import type { RemoteSshTarget } from '../../services/remote/RemoteExplorerService.js'

export type RemoteTargetKind = 'sshTarget' | 'wslTarget' | 'connection'

export interface RemoteTreeRecent {
  readonly folder: URI
  readonly label: string
  /** Remote parent directory (POSIX dirname of `folder.path`). */
  readonly description: string
  readonly lastOpened: number
}

export interface RemoteTreeTarget {
  readonly kind: RemoteTargetKind
  /** Canonical (normalized) authority — the row's identity + command argument. */
  readonly authority: string
  readonly label: string
  readonly state: RemoteConnectionStateDto | undefined
  /** Why the connection failed (tooltip only; undefined unless `failed`). */
  readonly errorMessage?: string
  /**
   * The user explicitly paused this host (Close Connection / Stop Remote
   * Server). Persisted across restarts; keep-alive does not dial it.
   */
  readonly ignored?: boolean
  readonly manual: boolean
  /** WSL only: the distro is the WSL default. */
  readonly isDefault?: boolean
  /** WSL only: the distro is currently running. */
  readonly isRunning?: boolean
  readonly recents: readonly RemoteTreeRecent[]
}

export interface RemoteTreeGroup {
  readonly id: 'ssh' | 'wsl'
  readonly targets: readonly RemoteTreeTarget[]
}

export interface RemoteTree {
  readonly groups: readonly RemoteTreeGroup[]
}

export interface BuildRemoteTreeInput {
  readonly sshTargets: readonly RemoteSshTarget[]
  readonly wslDistros: readonly WslDistroDto[]
  readonly connections: readonly RemoteConnectionStatusDto[]
  readonly recents: readonly IRecentWorkspace[]
  /** Persisted user pause list; authoritative even without an ssh/WSL target. */
  readonly ignoredAuthorities?: readonly string[]
}

/** Connections the old ConnectionsView surfaced: anything but idle/disposed. */
function isActiveConnection(state: RemoteConnectionStateDto): boolean {
  return state !== 'idle' && state !== 'disposed'
}

/** POSIX dirname of a remote folder path (`/a/b` -> `/a`, root stays `/`). */
function remoteParentPath(path: string): string {
  const segments = path.split('/').filter((s) => s !== '')
  if (segments.length <= 1) return '/'
  return `/${segments.slice(0, -1).join('/')}`
}

function wslDistroLabel(authority: string): string {
  return authority.slice(WSL_AUTHORITY_PREFIX.length)
}

export function buildRemoteTree(input: BuildRemoteTreeInput): RemoteTree {
  const { sshTargets, wslDistros, connections, recents } = input
  const ignored = new Set<string>()
  for (const authority of input.ignoredAuthorities ?? []) {
    ignored.add(normalizeRemoteAuthority(authority))
  }

  const connectionByAuthority = new Map<string, RemoteConnectionStatusDto>()
  for (const c of connections) {
    connectionByAuthority.set(normalizeRemoteAuthority(c.authority), c)
  }

  const recentsByAuthority = new Map<string, RemoteTreeRecent[]>()
  for (const entry of recents) {
    if (entry.folder.scheme !== REMOTE_SCHEME) continue
    const authority = normalizeRemoteAuthority(entry.folder.authority)
    const row: RemoteTreeRecent = {
      folder: entry.folder,
      label: entry.name,
      description: toDisplayPath(remoteParentPath(entry.folder.path)),
      lastOpened: entry.lastOpened,
    }
    const list = recentsByAuthority.get(authority)
    if (list) list.push(row)
    else recentsByAuthority.set(authority, [row])
  }

  const recentsFor = (authority: string): readonly RemoteTreeRecent[] => {
    const list = recentsByAuthority.get(authority)
    if (!list || list.length === 0) return []
    return [...list].sort((a, b) => b.lastOpened - a.lastOpened || a.label.localeCompare(b.label))
  }

  const sshTargetRows: RemoteTreeTarget[] = []
  const wslTargetRows: RemoteTreeTarget[] = []
  const covered = new Set<string>()

  for (const t of sshTargets) {
    const authority = normalizeRemoteAuthority(t.host)
    covered.add(authority)
    const connection = connectionByAuthority.get(authority)
    sshTargetRows.push({
      kind: 'sshTarget',
      authority,
      label: t.host,
      state: connection?.state,
      ...(connection?.errorMessage !== undefined ? { errorMessage: connection.errorMessage } : {}),
      ...(ignored.has(authority) ? { ignored: true } : {}),
      manual: t.manual,
      recents: recentsFor(authority),
    })
  }

  for (const d of wslDistros) {
    const authority = wslAuthorityForDistro(d.name)
    covered.add(authority)
    const connection = connectionByAuthority.get(authority)
    wslTargetRows.push({
      kind: 'wslTarget',
      authority,
      label: d.name,
      state: connection?.state,
      ...(connection?.errorMessage !== undefined ? { errorMessage: connection.errorMessage } : {}),
      ...(ignored.has(authority) ? { ignored: true } : {}),
      manual: false,
      ...(d.isDefault ? { isDefault: true } : {}),
      ...(d.isRunning ? { isRunning: true } : {}),
      recents: recentsFor(authority),
    })
  }

  // Synthesize a target for authorities known only via an active connection,
  // a remote recent workspace, or the persisted pause list (so a host closed
  // from the connection view stays visible + resumable).
  const syntheticAuthorities = new Set<string>()
  for (const authority of connectionByAuthority.keys()) {
    const state = connectionByAuthority.get(authority)?.state
    if (state !== undefined && isActiveConnection(state)) syntheticAuthorities.add(authority)
  }
  for (const authority of recentsByAuthority.keys()) syntheticAuthorities.add(authority)
  for (const authority of ignored) syntheticAuthorities.add(authority)

  for (const authority of syntheticAuthorities) {
    if (covered.has(authority)) continue
    const connection = connectionByAuthority.get(authority)
    const state = connection?.state
    const hasActive = state !== undefined && isActiveConnection(state)
    const hasRecents = (recentsByAuthority.get(authority)?.length ?? 0) > 0
    const isIgnored = ignored.has(authority)
    if (!hasActive && !hasRecents && !isIgnored) continue
    covered.add(authority)
    const wsl = isWslAuthority(authority)
    // An ignored-only row has no other source left; expose Forget so the pause
    // entry can be removed without a successful reconnect.
    const ignoredOnly = !hasActive && !hasRecents
    const kind: RemoteTargetKind = hasActive ? 'connection' : wsl ? 'wslTarget' : 'sshTarget'
    const target: RemoteTreeTarget = {
      kind,
      authority,
      label: wsl ? wslDistroLabel(authority) : authority,
      state,
      ...(connection?.errorMessage !== undefined ? { errorMessage: connection.errorMessage } : {}),
      ...(isIgnored ? { ignored: true } : {}),
      manual: ignoredOnly,
      recents: recentsFor(authority),
    }
    if (wsl) wslTargetRows.push(target)
    else sshTargetRows.push(target)
  }

  sshTargetRows.sort((a, b) => a.label.localeCompare(b.label))
  wslTargetRows.sort((a, b) => a.label.localeCompare(b.label))

  return {
    groups: [
      { id: 'ssh', targets: sshTargetRows },
      { id: 'wsl', targets: wslTargetRows },
    ],
  }
}
