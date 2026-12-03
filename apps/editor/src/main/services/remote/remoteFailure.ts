/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Remote transport failure classification. The keep-alive retry loop must keep
 *  retrying a network outage forever but stop dialling a host that can never
 *  come back (bad credentials, unsupported platform, missing ssh binary). A
 *  remote command's non-zero exit stays `unknown` so a transient shell error is
 *  never mistaken for a permanent one — including exit 255, which OpenSSH also
 *  uses for client failures but which a remote command can return on its own
 *  (e.g. `head` forwarding an error code). Only stderr that names the ssh client
 *  itself is a transport failure; prose like "Connection refused" may equally be
 *  a remote command's own output.
 *--------------------------------------------------------------------------------------------*/

export type RemoteFailureKind =
  | 'transport'
  | 'timeout'
  | 'authentication'
  | 'platform'
  | 'configuration'
  | 'protocol'
  | 'unknown'

/** Failures retrying cannot fix; the user has to change the remote or its config. */
export function isPermanentFailureKind(kind: RemoteFailureKind | undefined): boolean {
  return (
    kind === 'authentication' ||
    kind === 'platform' ||
    kind === 'configuration' ||
    kind === 'protocol'
  )
}

export class RemoteConnectionFailure extends Error {
  override readonly name = 'RemoteConnectionFailure'

  constructor(
    message: string,
    readonly kind: RemoteFailureKind,
  ) {
    super(message)
  }
}

export interface RemoteRunFailureInput {
  readonly code: number | null
  readonly signal?: string | null
  readonly stderr: string
  readonly spawnError?: string
  readonly timedOut?: boolean
  readonly timeoutMs?: number
}

// ssh exits 255 for every client-side failure (refused/auth/DNS/banner); these
// patterns only narrow that bucket, never a remote command's own exit code.
const AUTHENTICATION_PATTERN =
  /permission denied|too many authentication failures|host key verification failed|remote host identification has changed|no such identity|authentication failed|unprotected private key file|load key .*: (invalid format|permission denied)/i

const SPAWN_NOT_FOUND_PATTERN = /ENOENT|not found|cannot find/i

// Error lines the ssh *client* prints about itself instead of running the
// command. Only these count: the same client also prints advisory banners (the
// post-quantum warning) on healthy connections, and remote command output can
// say "Connection refused" on its own. `ssh: ` is not localized, so matching the
// stderr prefix survives a localized ssh while staying free of prose heuristics.
const SSH_CLIENT_PATTERN =
  /^[ \t]*ssh: |^[ \t]*ssh_exchange_identification:|Could not resolve hostname|Bad configuration option|no matching host key type/im

/** Does this stderr come from the local ssh client rather than the remote command? */
export function isSshClientFailure(stderr: string): boolean {
  return SSH_CLIENT_PATTERN.test(stderr)
}

/**
 * Human-readable reason for a failed run. Callers must handle `timedOut`
 * themselves first: a killed process usually has no stderr.
 */
export function describeRunFailure(result: RemoteRunFailureInput): string {
  return (
    result.stderr.trim() || result.spawnError || `exit ${result.code ?? result.signal ?? 'unknown'}`
  )
}

/**
 * Classify one ssh run. `timedOut` is execFile's own budget kill, distinct from
 * ssh's `ConnectTimeout` (a normal exit 255 with stderr): the former still has a
 * chance to answer later, so it is retryable too. Exit 255 is only a transport
 * failure when the ssh client itself reported it — otherwise a login shell that
 * is not POSIX can hit 255 on its own (cmd.exe running `uname -sm; (...)` hands
 * `head` a failing pipeline), and probes must look at the remote shell, not
 * declare the transport dead.
 */
export function classifyProbeFailure(result: RemoteRunFailureInput): RemoteFailureKind {
  if (result.timedOut) return 'timeout'
  if (result.spawnError !== undefined) {
    return SPAWN_NOT_FOUND_PATTERN.test(result.spawnError) ? 'configuration' : 'unknown'
  }
  if (result.code === null) return 'transport'
  if (result.code === 255) {
    if (AUTHENTICATION_PATTERN.test(result.stderr)) return 'authentication'
    return isSshClientFailure(result.stderr) ? 'transport' : 'unknown'
  }
  return 'unknown'
}

export function classifyRunFailure(
  result: RemoteRunFailureInput,
  transport: string,
): { readonly kind: RemoteFailureKind; readonly message: string } {
  return {
    kind: classifyProbeFailure(result),
    message:
      result.stderr.trim() || `${transport} check failed (exit ${result.code ?? result.signal})`,
  }
}
