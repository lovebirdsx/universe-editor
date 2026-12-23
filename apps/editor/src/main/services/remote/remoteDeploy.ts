/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SSH orchestration for the remote server daemon. Every local spawn uses an argv
 *  array + shell:false (never the cmd.exe wrapper): the remote command is passed to
 *  ssh as a single argument and interpreted by the remote shell. The daemon lives
 *  at `~/.universe-editor-server/<version>/` on the remote host; `~` is expanded
 *  remotely. All functions log liberally — this chain is the lifeline for
 *  WSL/real-machine debugging.
 *
 *  Windows remotes: plain exec creates a console that Windows Terminal takes over,
 *  so probes and control commands run in a PTY with their output/exit status
 *  returned through SFTP (see remoteTransport.ts). The default shell may be
 *  cmd.exe or PowerShell 5.1, so a Windows command body still contains no double
 *  quotes, no `$` and no backticks (PowerShell would expand the latter two inside
 *  its double quotes) and starts with `cd /d %USERPROFILE%`. git-bash/MSYS as
 *  DefaultShell is rejected at probe time: its runtime rewrites `/d /s /c` argv
 *  entries into drive paths when spawning cmd.exe (vscode remote-ssh shares this
 *  limit). All paths stay relative to the profile under `.universe-editor-server`
 *  (never `~`, which cmd/powershell leave literal; never absolute, which would
 *  need quotes when the profile path has spaces). SFTP targets are bare filenames:
 *  the subsystem starts in the profile dir independent of the shell rule above.
 *
 *  Control-plane ssh calls (probe/check/start/stop) always carry an explicit
 *  timeoutMs: a hung ssh to an unresponsive tunnel backend must surface as a
 *  failure, never as an indefinitely spinning "connecting…" window. A timeout is
 *  NOT the same as "not deployed" — it is reported as `error` so the reconnect
 *  logic keeps the transparent path instead of redeploying. Probe/check
 *  timeouts throw RemoteControlTimeoutError so bring-up can retry after a pause;
 *  mutating calls never retry.
 *--------------------------------------------------------------------------------------------*/

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { APP_OWNER, ManagedChildProcess } from '@universe-editor/node-services'
import { processLifecycle } from '../process/processLifecycle.js'
import { getTempRoot } from '@universe-editor/temp-root'
import {
  NullLogger,
  type IDisposable,
  type ILogger,
  type IRemoteDaemonInfo,
} from '@universe-editor/platform'
import { buildChildEnv } from '../process/env.js'
import { decodeDiagnostic } from '../process/decode.js'
import {
  RemoteConnectionFailure,
  classifyProbeFailure,
  classifyRunFailure,
  describeRunFailure,
  type RemoteFailureKind,
} from './remoteFailure.js'
import {
  RemoteCommandTransport,
  type HiddenRunResult,
  type ProbeFileNames,
} from './remoteTransport.js'

const DATA_DIR = '~/.universe-editor-server'
const DEFAULT_SERVER_VERSION = '0.0.0'
const DAEMON_INFO_PREFIX = 'UNIVERSE_REMOTE_DAEMON_INFO='
const BUNDLE_HASH_PREFIX = 'UNIVERSE_REMOTE_BUNDLE_HASH='
// Reserved exit code for "node not on the remote PATH" — kept clear of the shell
// codes the probe collides with (127 command-not-found, 3 check not-running, 2/1).
const NODE_MISSING_EXIT_CODE = 40
export const NODE_RUNTIME_VERSION = '24.19.0'
const NODE_RUNTIME_DIR = `$HOME/.universe-editor-server/node/v${NODE_RUNTIME_VERSION}`
const WINDOWS_DATA_DIR = '.universe-editor-server'
const WINDOWS_NODE_DIR = `${WINDOWS_DATA_DIR}\\node\\v${NODE_RUNTIME_VERSION}`
const SSH_BATCH_MODE = 'BatchMode=yes'
const SSH_STRICT_HOST_KEY = 'StrictHostKeyChecking=accept-new'
// Covers DNS + TCP + key exchange only; an established-but-silent tunnel is
// bounded by the REMOTE_*_TIMEOUT_MS budgets below instead.
export const SSH_CONNECT_TIMEOUT_OPTION = 'ConnectTimeout=10'
export const REMOTE_PROBE_TIMEOUT_MS = 30_000
export const REMOTE_CHECK_TIMEOUT_MS = 30_000
export const REMOTE_START_TIMEOUT_MS = 60_000
export const REMOTE_STOP_TIMEOUT_MS = 30_000
// Data-plane fallback (tar/sftp and scripted installs); control-plane calls must
// pass their own bounded timeoutMs.
const LONG_COMMAND_TIMEOUT_MS = 600_000

// ------------------------- authority parsing -------------------------

const AUTHORITY_PATTERN = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?(:\d+)?$/

export interface ParsedAuthority {
  readonly host: string
  readonly user?: string
  readonly port?: number
}

export function validateAuthority(authority: string): void {
  // A leading `-` would be parsed by ssh/sftp as an option even in an argv array.
  if (!AUTHORITY_PATTERN.test(authority) || authority.startsWith('-')) {
    throw new Error(
      `invalid remote authority '${authority}'; expected user@host[:port] or host[:port]`,
    )
  }
}

export function parseAuthority(authority: string): ParsedAuthority {
  validateAuthority(authority)
  const at = authority.lastIndexOf('@')
  const user = at >= 0 ? authority.slice(0, at) : undefined
  const rest = at >= 0 ? authority.slice(at + 1) : authority
  const colon = rest.lastIndexOf(':')
  let host = rest
  let port: number | undefined
  if (colon >= 0) {
    host = rest.slice(0, colon)
    port = Number(rest.slice(colon + 1))
  }
  return {
    host,
    ...(user !== undefined ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
  }
}

function destination(authority: string): string {
  const { host, user } = parseAuthority(authority)
  return user ? `${user}@${host}` : host
}

// ------------------------- argv assembly (exported for snapshot tests) -------------------------

export function sshBaseArgs(authority: string): string[] {
  const { port } = parseAuthority(authority)
  return [
    '-o',
    SSH_BATCH_MODE,
    '-o',
    SSH_STRICT_HOST_KEY,
    '-o',
    SSH_CONNECT_TIMEOUT_OPTION,
    ...(port !== undefined ? ['-p', String(port)] : []),
    destination(authority),
  ]
}

export function sshCommandArgs(
  authority: string,
  remoteCommand: string,
  options?: { readonly pty?: boolean },
): string[] {
  const base = sshBaseArgs(authority)
  const destinationIndex = base.length - 1
  const destinationHost = base[destinationIndex]
  return [
    ...base.slice(0, destinationIndex),
    ...(options?.pty ? ['-tt'] : []),
    destinationHost ?? authority,
    remoteCommand,
  ]
}

export function sftpArgs(authority: string, batchFile: string): string[] {
  const { port } = parseAuthority(authority)
  return [
    '-o',
    SSH_BATCH_MODE,
    '-o',
    SSH_STRICT_HOST_KEY,
    '-o',
    SSH_CONNECT_TIMEOUT_OPTION,
    ...(port !== undefined ? ['-P', String(port)] : []),
    '-b',
    batchFile,
    destination(authority),
  ]
}

export function forwardArgs(authority: string, localPort: number, remotePort: number): string[] {
  const { port } = parseAuthority(authority)
  return [
    '-N',
    '-L',
    `${localPort}:127.0.0.1:${remotePort}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    SSH_BATCH_MODE,
    '-o',
    SSH_STRICT_HOST_KEY,
    '-o',
    SSH_CONNECT_TIMEOUT_OPTION,
    '-o',
    'ExitOnForwardFailure=yes',
    ...(port !== undefined ? ['-p', String(port)] : []),
    destination(authority),
  ]
}

function serverBootstrapPath(version: string): string {
  return `${DATA_DIR}/${version}/bootstrap.js`
}

/**
 * Tail-append the private node runtime bin dir to PATH: a system node (when
 * present) keeps winning, and the fallback only resolves when `command -v node`
 * would otherwise fail. `$HOME` (not `~`) so the assignment expands in the
 * remote shell; no single quotes so it survives the `sh -c '...'` wrapper.
 */
function nodePathPrelude(): string {
  return `PATH="$PATH:${NODE_RUNTIME_DIR}/bin"; `
}

export function buildCheckCommand(version: string): string {
  return `${nodePathPrelude()}command -v node >/dev/null 2>&1 || exit ${NODE_MISSING_EXIT_CODE}; node ${serverBootstrapPath(version)} check`
}

export function buildStartCommand(version: string): string {
  return `${nodePathPrelude()}node ${serverBootstrapPath(version)} start`
}

export function buildStopCommand(version: string): string {
  return `${nodePathPrelude()}node ${serverBootstrapPath(version)} stop`
}

export function buildDeployScriptBody(
  version: string,
  tmpName: string,
  bundleHash: string,
): string {
  const dir = `${DATA_DIR}/${version}`
  // Dependency install (npm install + vendor npm ci + the bundle.hash success
  // marker) lives in the bundled install.js — the single source shared with the
  // Windows deploy path.
  return `${nodePathPrelude()}mkdir -p ${dir} && tar xzf /tmp/${tmpName} -C ${dir} && node ${dir}/install.js --bundle-hash ${bundleHash} && rm /tmp/${tmpName}`
}

export function buildDeployRemoteScript(
  version: string,
  tmpName: string,
  bundleHash: string,
): string {
  return `sh -c '${buildDeployScriptBody(version, tmpName, bundleHash)}'`
}

// ------------------------- Windows command family -------------------------

export type RemotePlatform = 'posix' | 'windows'

export type WindowsNodeArch = 'x64' | 'arm64'

type ResolvedRemotePlatform =
  | { readonly platform: 'posix'; readonly uname: string }
  | { readonly platform: 'windows'; readonly arch: WindowsNodeArch }

/**
 * `cd /d %USERPROFILE%` pins the cwd (cmd's `cd` takes the rest of the segment
 * verbatim, so a profile path with spaces needs no quotes), then tail-appends
 * the private node runtime to PATH. `%USERPROFILE%` (not `%CD%`) in the PATH
 * entry: cmd expands the whole line before the `cd` runs.
 */
function windowsPathPrelude(): string {
  return `cd /d %USERPROFILE%&set PATH=%PATH%;%USERPROFILE%\\${WINDOWS_NODE_DIR}&`
}

export function buildWindowsCheckCommand(version: string): string {
  return `${windowsPathPrelude()}(where node >nul 2>&1||exit /b ${NODE_MISSING_EXIT_CODE})&node ${WINDOWS_DATA_DIR}\\${version}\\bootstrap.js check`
}

export function buildWindowsStartCommand(version: string): string {
  return `${windowsPathPrelude()}node ${WINDOWS_DATA_DIR}\\${version}\\bootstrap.js start`
}

export function buildWindowsStopCommand(version: string): string {
  return `${windowsPathPrelude()}node ${WINDOWS_DATA_DIR}\\${version}\\bootstrap.js stop`
}

export function buildWindowsNodeInstallCommand(zipName: string): string {
  const tmp = `${WINDOWS_NODE_DIR}.tmp`
  const tar = '%SystemRoot%\\System32\\tar.exe'
  return `cd /d %USERPROFILE%&(rmdir /s /q ${tmp} 2>nul)&(mkdir ${tmp} 2>nul)&${tar} -xf ${zipName} --strip-components=1 -C ${tmp}&&(rmdir /s /q ${WINDOWS_NODE_DIR} 2>nul)&move /y ${tmp} ${WINDOWS_NODE_DIR} >nul&&del ${zipName}&&${WINDOWS_NODE_DIR}\\node.exe --version`
}

export function buildWindowsDeployCommand(
  version: string,
  tgzName: string,
  bundleHash: string,
): string {
  const dir = `${WINDOWS_DATA_DIR}\\${version}`
  const tar = '%SystemRoot%\\System32\\tar.exe'
  return `cd /d %USERPROFILE%&(rmdir /s /q ${dir} 2>nul)&mkdir ${dir}&&${tar} -xzf ${tgzName} -C ${dir}&&del ${tgzName}&&set PATH=%PATH%;%USERPROFILE%\\${WINDOWS_NODE_DIR}&node ${dir}\\install.js --bundle-hash ${bundleHash}`
}

// ------------------------- node runtime provisioning -------------------------

export type NodeArtifactResolution =
  | { readonly platformKey: string; readonly fileName: string }
  | { readonly error: string }

export function buildUnameCommand(): string {
  return 'uname -sm; (ldd --version 2>&1 || true) | head -n 1'
}

export function buildPosixProbeCommand(files: ProbeFileNames): string {
  const target = (name: string): string => `"$HOME/${name}"`
  return (
    `{ ${buildUnameCommand()}; } > ${target(files.out)} 2> ${target(files.err)}; ` +
    `printf '%s\\n' "$?" > ${target(files.rc)}`
  )
}

/**
 * `%OS%`/`%PROCESSOR_ARCHITECTURE%` expand under cmd.exe (and via cmd.exe when
 * PowerShell is the sshd shell) but stay literal under a POSIX shell — run after
 * a failed uname probe to tell a Windows remote apart from a broken POSIX shell.
 * The redirection keeps the answer off the terminal stream.
 */
export function buildWindowsProbeCommand(files: ProbeFileNames): string {
  return (
    'cmd /d /s /c "cd /d %USERPROFILE%&' +
    `echo UNIVERSE_REMOTE_OS=%OS%.%PROCESSOR_ARCHITECTURE%>${files.out} 2>${files.err}"`
  )
}

/** Map `uname -sm` + the first `ldd --version` line to a Node.js dist filename. */
export function resolveNodeArtifact(output: string): NodeArtifactResolution {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const uname = lines[0] ?? ''
  const lddLine = lines.find((line) => line !== uname) ?? ''
  if (/musl/i.test(lddLine)) {
    return {
      error:
        'musl libc (e.g. Alpine Linux) is not supported by the official Node.js binaries. Install Node.js 20 or later manually and reconnect.',
    }
  }
  const [os, machine] = uname.split(/\s+/)
  let platformKey: string | undefined
  if (os === 'Linux') {
    if (machine === 'x86_64') platformKey = 'linux-x64'
    else if (machine === 'aarch64' || machine === 'arm64') platformKey = 'linux-arm64'
    else if (machine === 'armv7l') platformKey = 'linux-armv7l'
  } else if (os === 'Darwin') {
    if (machine === 'x86_64') platformKey = 'darwin-x64'
    else if (machine === 'arm64') platformKey = 'darwin-arm64'
  }
  if (platformKey === undefined) {
    return {
      error: `unsupported remote platform '${uname || '(unknown)'}'. Install Node.js 20 or later manually on the remote machine and reconnect.`,
    }
  }
  return { platformKey, fileName: `node-v${NODE_RUNTIME_VERSION}-${platformKey}.tar.gz` }
}

export function resolveWindowsNodeArtifact(arch: WindowsNodeArch): {
  readonly platformKey: 'win-x64' | 'win-arm64'
  readonly fileName: string
} {
  const platformKey = arch === 'arm64' ? 'win-arm64' : 'win-x64'
  return { platformKey, fileName: `node-v${NODE_RUNTIME_VERSION}-${platformKey}.zip` }
}

function windowsArchFromProbe(processorArch: string): WindowsNodeArch {
  const arch = processorArch.toUpperCase()
  if (arch === 'AMD64') return 'x64'
  if (arch === 'ARM64') return 'arm64'
  if (arch === 'X86') {
    throw new RemoteConnectionFailure(
      'the remote host is 32-bit Windows (x86), which is not supported. Use a 64-bit Windows host and reconnect.',
      'platform',
    )
  }
  throw new RemoteConnectionFailure(
    `unsupported Windows architecture '${processorArch}' on the remote host`,
    'platform',
  )
}

export type NodeArchiveFetcher = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly body: ReadableStream<Uint8Array> | null
}>

// ------------------------- node archive download -------------------------

export const NODE_ARCHIVE_PROBE_BYTES = 256 * 1024
export const NODE_ARCHIVE_PROBE_TIMEOUT_MS = 5000

export type NodeArchiveProbeResult =
  | { readonly url: string; readonly elapsedMs: number }
  | { readonly url: string; readonly error: string }

/**
 * Race a `Range: bytes=0-<window-1>` GET against `signal` and resolve the time
 * to receive that byte window. The body is always cancelled once the window is
 * full, so a server that ignores Range and streams the whole ~40MB archive only
 * costs the first window. Throws on non-2xx, a missing body, a stream that ends
 * before the window (e.g. a tiny error page), or abort.
 */
async function probeNodeArchiveUrl(
  url: string,
  fetchImpl: NodeArchiveFetcher,
  signal: AbortSignal,
): Promise<number> {
  const startedAt = Date.now()
  const res = await fetchImpl(url, {
    signal,
    headers: { Range: `bytes=0-${NODE_ARCHIVE_PROBE_BYTES - 1}` },
  })
  const body = res.body
  if (!res.ok) {
    await body?.cancel().catch(() => undefined)
    throw new Error(`HTTP ${res.status}`)
  }
  if (!body) {
    throw new Error(`HTTP ${res.status} with no body`)
  }
  const reader = body.getReader()
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received >= NODE_ARCHIVE_PROBE_BYTES) break
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  if (received < NODE_ARCHIVE_PROBE_BYTES) {
    throw new Error(`stream ended after ${received} of ${NODE_ARCHIVE_PROBE_BYTES} bytes`)
  }
  return Date.now() - startedAt
}

/**
 * Probe every candidate concurrently and return the first source that answers
 * with the requested byte window (losers are aborted), or `undefined` when
 * every probe fails — the caller then keeps the fixed URL order.
 */
export async function pickFastestNodeArchiveUrl(
  urls: readonly string[],
  logger: ILogger,
  fetchImpl: NodeArchiveFetcher = fetch,
  probeTimeoutMs: number = NODE_ARCHIVE_PROBE_TIMEOUT_MS,
): Promise<{ url: string; probes: NodeArchiveProbeResult[] } | undefined> {
  if (urls.length <= 1) return undefined
  logger.info(
    `[remote] probing ${urls.length} node archive sources (${NODE_ARCHIVE_PROBE_BYTES} bytes, ${probeTimeoutMs}ms timeout)`,
  )
  const cancelLosers = new AbortController()
  const probes: NodeArchiveProbeResult[] = []
  const contenders = urls.map((url) => {
    const signal = AbortSignal.any([cancelLosers.signal, AbortSignal.timeout(probeTimeoutMs)])
    return probeNodeArchiveUrl(url, fetchImpl, signal).then(
      (elapsedMs) => {
        probes.push({ url, elapsedMs })
        return { url, elapsedMs }
      },
      (error: unknown) => {
        probes.push({ url, error: error instanceof Error ? error.message : String(error) })
        throw error
      },
    )
  })
  const winner = await Promise.any(contenders).catch(() => undefined)
  cancelLosers.abort()
  await Promise.allSettled(contenders)
  logger.info(
    `[remote] node archive probe results: ${probes
      .map((p) =>
        'elapsedMs' in p ? `${p.url} in ${p.elapsedMs}ms` : `${p.url} failed: ${p.error}`,
      )
      .join(', ')}`,
  )
  if (winner)
    logger.info(`[remote] node archive probe winner: ${winner.url} (${winner.elapsedMs}ms)`)
  else logger.info('[remote] node archive probe found no reachable source, using fixed order')
  return winner ? { url: winner.url, probes } : undefined
}

/** Stream the official Node.js archive to `destPath`, probing sources first. */
export async function downloadNodeArchive(
  fileName: string,
  destPath: string,
  logger: ILogger,
  fetchImpl: NodeArchiveFetcher = fetch,
): Promise<void> {
  const urls = [
    `https://nodejs.org/dist/v${NODE_RUNTIME_VERSION}/${fileName}`,
    `https://npmmirror.com/mirrors/node/v${NODE_RUNTIME_VERSION}/${fileName}`,
  ]
  const probe = await pickFastestNodeArchiveUrl(urls, logger, fetchImpl)
  const ordered = probe ? [probe.url, ...urls.filter((url) => url !== probe.url)] : urls
  let lastError: Error | undefined
  for (const url of ordered) {
    const startedAt = Date.now()
    try {
      logger.info(`[remote] downloading node runtime from ${url}`)
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(600_000) })
      if (!res.ok || !res.body) {
        const err = new Error(`download returned HTTP ${res.status}`)
        logger.warn(`[remote] node runtime download failed: ${err.message}`)
        lastError = err
        continue
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(destPath))
      logger.info(`[remote] node runtime downloaded in ${Date.now() - startedAt}ms`)
      return
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.warn(`[remote] node runtime download failed from ${url}: ${message}`)
      lastError = err instanceof Error ? err : new Error(message)
    }
  }
  throw new Error(
    `failed to download Node.js ${NODE_RUNTIME_VERSION} runtime (tried ${urls.join(', ')})${lastError ? `: ${lastError.message}` : ''}`,
  )
}

export function buildNodeInstallScriptBody(tmpName: string): string {
  const dir = NODE_RUNTIME_DIR
  return `dir="${dir}"; rm -rf "$dir.tmp" && mkdir -p "$dir.tmp" && tar xzf /tmp/${tmpName} -C "$dir.tmp" --strip-components=1 && rm -rf "$dir" && mv "$dir.tmp" "$dir" && rm -f /tmp/${tmpName} && "$dir/bin/node" --version`
}

export function buildNodeInstallRemoteScript(tmpName: string): string {
  return `sh -c '${buildNodeInstallScriptBody(tmpName)}'`
}

// ------------------------- daemon info line -------------------------

export function parseDaemonInfoLine(output: string): IRemoteDaemonInfo | null {
  const idx = output.indexOf(DAEMON_INFO_PREFIX)
  if (idx < 0) return null
  const valueStart = idx + DAEMON_INFO_PREFIX.length
  let valueEnd = output.indexOf('\n', valueStart)
  if (valueEnd < 0) valueEnd = output.length
  const json = output.slice(valueStart, valueEnd).trim()
  if (!json) return null
  try {
    const info = JSON.parse(json) as IRemoteDaemonInfo
    if (typeof info.port !== 'number' || typeof info.token !== 'string') return null
    return info
  } catch {
    return null
  }
}

// ------------------------- bundle hash line -------------------------

export function parseBundleHashLine(output: string): string | undefined {
  const idx = output.indexOf(BUNDLE_HASH_PREFIX)
  if (idx < 0) return undefined
  const valueStart = idx + BUNDLE_HASH_PREFIX.length
  let valueEnd = output.indexOf('\n', valueStart)
  if (valueEnd < 0) valueEnd = output.length
  const value = output.slice(valueStart, valueEnd).trim()
  return value || undefined
}

// ------------------------- local bundle / version resolution -------------------------

/**
 * Content hash of the deploy tree: every regular file (dirs/symlinks skipped)
 * fed into one sha256 in sorted `relPath` order, paths `/`-separated so the hash
 * is identical on the Windows build host and the Linux remote. The deploy writes
 * the result to `bundle.hash` next to the remote bootstrap so `check` can report
 * it — dev's constant 0.0.0 version can't signal staleness on its own.
 */
export function computeBundleHash(bundleDir: string): string {
  const files: { relPath: string; absPath: string }[] = []
  const visit = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      const absPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(absPath, relPath)
      } else if (entry.isFile()) {
        files.push({ relPath, absPath })
      }
    }
  }
  visit(bundleDir, '')
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.relPath)
    hash.update('\0')
    hash.update(readFileSync(file.absPath))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Walk up from this module looking for a workspace-relative path. */
function locateWorkspacePath(...segments: string[]): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 16; i++) {
    const candidate = join(dir, ...segments)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export function resolveRemoteServerVersion(): string {
  const envVersion = process.env['UNIVERSE_REMOTE_SERVER_VERSION']
  if (envVersion) return envVersion
  const pkgPath = locateWorkspacePath('packages', 'remote-server', 'package.json')
  if (pkgPath) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
      if (pkg.version) return pkg.version
    } catch {
      // fall through to the default
    }
  }
  return DEFAULT_SERVER_VERSION
}

export function resolveRemoteServerBundleDir(): string {
  const dir = locateWorkspacePath('packages', 'remote-server', 'dist-bundle')
  if (!dir) {
    throw new Error(
      'remote server bundle not found at packages/remote-server/dist-bundle; build it first (pnpm --filter @universe-editor/remote-server bundle)',
    )
  }
  return dir
}

// ------------------------- spawn / run seams -------------------------

export type RemoteSpawner = (
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv },
) => ChildProcessWithoutNullStreams

export const defaultRemoteSpawner: RemoteSpawner = (command, args, options) =>
  spawn(command, [...args], {
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  })

export interface RemoteRunResult {
  readonly code: number | null
  readonly signal?: string | null
  readonly stdout: string
  readonly stderr: string
  /** Set when the process could not be spawned (e.g. ssh not on PATH). */
  readonly spawnError?: string
  /** Set only when the runner killed the process because `timeoutMs` elapsed. */
  readonly timedOut?: boolean
  /** The budget that expired; present iff `timedOut` is true. */
  readonly timeoutMs?: number
}

export type RemoteRunner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<RemoteRunResult>

export const defaultRemoteRunner: RemoteRunner = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        shell: false,
        // ssh/sftp/tar are console programs and the Electron main process owns no
        // console to hand down: without this Windows flashes a window per call.
        windowsHide: true,
        // A Windows remote's cmd.exe writes its console OEM code page (GBK on
        // zh-CN); strict UTF-8 would turn those into U+FFFD, so decode per stream.
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
        timeout: options?.timeoutMs ?? LONG_COMMAND_TIMEOUT_MS,
        ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      },
      (error, stdoutBuf, stderrBuf) => {
        const stdout = decodeDiagnostic(stdoutBuf)
        const stderr = decodeDiagnostic(stderrBuf)
        if (!error) {
          resolve({ code: 0, stdout, stderr })
          return
        }
        const e = error as {
          code?: string | number | null
          signal?: string | null
          killed?: boolean
          message: string
        }
        const timeoutMs = options?.timeoutMs
        if (timeoutMs !== undefined && e.killed === true && e.code === null) {
          // execFile's timeout kill: code is null, killed is true, signal is
          // SIGTERM. maxBuffer kills carry a string code, ENOENT never kills.
          resolve({
            code: null,
            signal: e.signal ?? null,
            stdout,
            stderr,
            timedOut: true,
            timeoutMs,
          })
          return
        }
        if (typeof e.code === 'number') {
          resolve({ code: e.code, signal: e.signal ?? null, stdout, stderr })
        } else {
          resolve({ code: null, spawnError: e.message, stdout, stderr })
        }
      },
    )
  })

export async function findFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      if (address && typeof address === 'object' && typeof address.port === 'number') {
        const port = address.port
        server.close(() => resolve(port))
      } else {
        server.close(() => reject(new Error('could not allocate a free local port')))
      }
    })
  })
}

export function waitForPort(port: number, host = '127.0.0.1', timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const attempt = (): void => {
      const socket = connect({ port, host })
      socket.once('connect', () => {
        socket.destroy()
        resolve()
      })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() >= deadline) {
          reject(new Error(`forward not ready within ${timeoutMs}ms`))
        } else {
          setTimeout(attempt, 100)
        }
      })
    }
    attempt()
  })
}

// ------------------------- deployer -------------------------

export interface RemoteDeployerOptions {
  readonly runner?: RemoteRunner
  readonly spawner?: RemoteSpawner
  readonly serverVersion?: string
  readonly logger?: ILogger
  readonly bundleDir?: string
  readonly nodeArchiveFetcher?: NodeArchiveFetcher
}

export type RemoteCheckResult =
  | {
      readonly state: 'running'
      readonly info: IRemoteDaemonInfo
      readonly deployedBundleHash?: string
    }
  | { readonly state: 'not-running'; readonly deployedBundleHash?: string }
  | { readonly state: 'stale'; readonly deployedBundleHash?: string }
  | { readonly state: 'not-deployed'; readonly reason: string }
  | { readonly state: 'node-missing' }
  | {
      readonly state: 'error'
      readonly message: string
      readonly timedOut?: true
      readonly failureKind?: RemoteFailureKind
    }

/**
 * A bounded control-plane read (platform probe / check) timed out. Distinct from
 * a definite failure: a tunnel that sat idle for hours can stall every new ssh
 * session for tens of seconds, so bring-up retries these after a pause.
 */
export class RemoteControlTimeoutError extends Error {
  override readonly name = 'RemoteControlTimeoutError'
}

/**
 * Shared classification of a `bootstrap.js check` run — the ssh and wsl
 * orchestrators only differ in how the command is transported. `transport`
 * labels the fallback error message ('ssh' / 'wsl').
 */
export function classifyCheckResult(result: RemoteRunResult, transport: string): RemoteCheckResult {
  // A timeout means the check never completed: half a stdout line cannot be
  // trusted, and treating it as `not-deployed` would trigger a pointless
  // redeploy. `error` keeps the transport in the transparent reconnect path.
  if (result.timedOut) {
    return {
      state: 'error',
      timedOut: true,
      message: `${transport} check timed out${result.timeoutMs !== undefined ? ` after ${result.timeoutMs}ms` : ''}`,
    }
  }
  const deployedBundleHash = parseBundleHashLine(result.stdout)
  const info = parseDaemonInfoLine(result.stdout)
  if (info)
    return {
      state: 'running',
      info,
      ...(deployedBundleHash !== undefined ? { deployedBundleHash } : {}),
    }
  if (result.spawnError) return { state: 'not-deployed', reason: result.spawnError }
  if (result.code === 3) {
    // bootstrap check exits 3 with a `version-mismatch: ...` stderr line when a
    // LIVE daemon from an older editor version owns the shared server.json —
    // distinct from a plain not-running daemon: it must be stopped before start.
    if (/version-mismatch/.test(result.stderr)) {
      return {
        state: 'stale',
        ...(deployedBundleHash !== undefined ? { deployedBundleHash } : {}),
      }
    }
    return {
      state: 'not-running',
      ...(deployedBundleHash !== undefined ? { deployedBundleHash } : {}),
    }
  }
  if (result.code === NODE_MISSING_EXIT_CODE) return { state: 'node-missing' }
  if (
    result.code === 127 ||
    /not found|cannot find module|cannot find package|ERR_MODULE_NOT_FOUND|ENOENT|no such file/i.test(
      result.stderr,
    )
  ) {
    return { state: 'not-deployed', reason: result.stderr.trim() || `exit ${result.code}` }
  }
  const { kind, message } = classifyRunFailure(result, transport)
  return {
    state: 'error',
    message,
    ...(kind !== 'unknown' ? { failureKind: kind } : {}),
  }
}

/**
 * Common daemon-orchestration surface of RemoteDeployer (ssh, target=authority)
 * and WslDeployer (wsl.exe, target=distro) — what the connection state machine
 * needs to ensure a daemon is deployed and running.
 */
export type RemoteDeployPhase = 'uploading' | 'installing'

export interface IRemoteServerOrchestrator {
  readonly serverVersion: string
  localBundleHash(): string | undefined
  checkRemoteServer(target: string): Promise<RemoteCheckResult>
  startRemoteDaemon(target: string): Promise<IRemoteDaemonInfo>
  stopRemoteDaemon(target: string): Promise<void>
  deployRemoteServer(
    target: string,
    logger?: ILogger,
    onPhase?: (phase: RemoteDeployPhase) => void,
  ): Promise<void>
  provisionNodeRuntime(target: string, logger?: ILogger): Promise<void>
}

export class RemoteDeployer {
  private readonly _runner: RemoteRunner
  private readonly _spawner: RemoteSpawner
  private readonly _serverVersion: string
  private readonly _logger: ILogger
  private readonly _bundleDir: string | undefined
  private readonly _nodeArchiveFetcher: NodeArchiveFetcher
  private readonly _platformCache = new Map<string, ResolvedRemotePlatform>()

  constructor(options: RemoteDeployerOptions = {}) {
    this._runner = options.runner ?? defaultRemoteRunner
    this._spawner = options.spawner ?? defaultRemoteSpawner
    this._serverVersion = options.serverVersion ?? resolveRemoteServerVersion()
    this._logger = options.logger ?? new NullLogger()
    this._bundleDir = options.bundleDir
    this._nodeArchiveFetcher = options.nodeArchiveFetcher ?? fetch
  }

  get serverVersion(): string {
    return this._serverVersion
  }

  localBundleHash(): string | undefined {
    try {
      const bundleDir = this._bundleDir ?? resolveRemoteServerBundleDir()
      return computeBundleHash(bundleDir)
    } catch {
      // Fail-open: an unbuildable/missing bundle skips the staleness comparison.
      return undefined
    }
  }

  private _createTransport(authority: string): RemoteCommandTransport {
    return new RemoteCommandTransport({
      run: this._runner,
      sshArgs: (command) => sshCommandArgs(authority, command, { pty: true }),
      sftpArgs: (batchFile) => sftpArgs(authority, batchFile),
    })
  }

  private async _runWindowsCommand(
    authority: string,
    body: string,
    timeoutMs: number,
  ): Promise<HiddenRunResult> {
    return this._createTransport(authority).runWindowsCommand(body, timeoutMs)
  }

  private _runForPlatform(
    authority: string,
    windows: boolean,
    command: string,
    timeoutMs: number,
  ): Promise<RemoteRunResult> {
    return windows
      ? this._runWindowsCommand(authority, command, timeoutMs)
      : this._runner('ssh', sshCommandArgs(authority, command), { timeoutMs })
  }

  private async _ensurePlatform(authority: string): Promise<ResolvedRemotePlatform> {
    const cached = this._platformCache.get(authority)
    if (cached) return cached
    const transport = this._createTransport(authority)
    const unameResult = await transport.runProbe(buildPosixProbeCommand, REMOTE_PROBE_TIMEOUT_MS)
    // A timeout says nothing about the remote shell: falling through to the
    // windows probe over the same silent transport would just burn another budget.
    if (unameResult.timedOut) {
      throw new RemoteControlTimeoutError(
        `SSH connection to '${authority}' failed: uname probe timed out after ${unameResult.timeoutMs}ms`,
      )
    }
    // Only an ssh client failure means the remote shell never ran; every other
    // outcome (including a remote-side exit 255) still needs the windows probe.
    const unameKind = classifyProbeFailure(unameResult)
    if (
      unameKind === 'transport' ||
      unameKind === 'authentication' ||
      unameKind === 'configuration'
    ) {
      throw new RemoteConnectionFailure(
        `SSH connection to '${authority}' failed: ${describeRunFailure(unameResult)}`,
        unameKind,
      )
    }
    const uname = unameResult.stdout.split('\n')[0]?.trim() ?? ''
    const [os] = uname.split(/\s+/)
    if (os !== undefined && /^(MINGW|MSYS|CYGWIN)/i.test(os)) {
      // A Windows host whose sshd DefaultShell is git-bash/MSYS: bash's MSYS
      // runtime rewrites `/d /s /c` argv entries into drive paths (D:/ S:/ C:/)
      // when spawning cmd.exe, so no single command string works under all
      // three shells. vscode remote-ssh has the same restriction. A Windows
      // host that merely has git-bash on PATH never answers uname at all
      // (cmd.exe fails the `;` pipeline), so this name does identify the shell.
      throw new RemoteConnectionFailure(
        `the remote Windows host's ssh shell is git-bash/MSYS ('${uname}'), which is not supported. ` +
          'Set the OpenSSH DefaultShell to cmd.exe or PowerShell on the remote host ' +
          '(registry key HKLM\\SOFTWARE\\OpenSSH, value DefaultShell) and reconnect.',
        'platform',
      )
    }
    // Exit code alone is not the verdict: cmd.exe's `uname: unknown option -- ;`
    // also answers with 255 on 10.0.26100. A POSIX shell always identifies itself
    // in uname's stdout, so anything else falls through to the windows probe.
    const posixShell = unameResult.code === 0 && os !== undefined && os !== ''
    if (posixShell) {
      const resolved = { platform: 'posix', uname: unameResult.stdout } as const
      this._logger.info(`[remote:${authority}] remote platform 'posix' (probe: uname '${uname}')`)
      this._platformCache.set(authority, resolved)
      return resolved
    }
    const probe = await transport.runProbe(buildWindowsProbeCommand, REMOTE_PROBE_TIMEOUT_MS)
    if (probe.timedOut) {
      throw new RemoteControlTimeoutError(
        `SSH connection to '${authority}' failed: windows platform probe timed out after ` +
          `${probe.timeoutMs}ms (uname probe: ${describeRunFailure(unameResult)})`,
      )
    }
    const probeKind = classifyProbeFailure(probe)
    if (
      probeKind === 'transport' ||
      probeKind === 'authentication' ||
      probeKind === 'configuration'
    ) {
      throw new RemoteConnectionFailure(
        `SSH connection to '${authority}' failed: ${describeRunFailure(probe)}`,
        probeKind,
      )
    }
    const match = /UNIVERSE_REMOTE_OS=Windows_NT\.(\S+)/.exec(probe.stdout)
    if (!match?.[1]) {
      // The probe result owns the failure reason; uname only supplies context.
      throw new RemoteConnectionFailure(
        `failed to probe remote platform: '${authority}' is neither a POSIX host ` +
          `(uname probe: ${describeRunFailure(unameResult)}) nor a Windows host ` +
          `(windows probe did not report UNIVERSE_REMOTE_OS (${describeRunFailure(probe)}))`,
        'platform',
      )
    }
    const arch = windowsArchFromProbe(match[1])
    const resolved = { platform: 'windows', arch } as const
    this._logger.info(
      `[remote:${authority}] remote platform 'windows-${arch}' (probe: ${match[1]})`,
    )
    this._platformCache.set(authority, resolved)
    return resolved
  }

  async checkRemoteServer(authority: string): Promise<RemoteCheckResult> {
    const platform = await this._ensurePlatform(authority)
    const windows = platform.platform === 'windows'
    const command = windows
      ? buildWindowsCheckCommand(this._serverVersion)
      : buildCheckCommand(this._serverVersion)
    const result = await this._runForPlatform(authority, windows, command, REMOTE_CHECK_TIMEOUT_MS)
    return classifyCheckResult(result, 'ssh')
  }

  async startRemoteDaemon(authority: string): Promise<IRemoteDaemonInfo> {
    const platform = await this._ensurePlatform(authority)
    const startedAt = Date.now()
    this._logger.info(`[remote:${authority}] starting remote daemon`)
    const windows = platform.platform === 'windows'
    const command = windows
      ? buildWindowsStartCommand(this._serverVersion)
      : buildStartCommand(this._serverVersion)
    const result = await this._runForPlatform(authority, windows, command, REMOTE_START_TIMEOUT_MS)
    const info = parseDaemonInfoLine(result.stdout)
    if (!info) {
      const reason = result.timedOut
        ? `ssh start timed out after ${result.timeoutMs}ms`
        : describeRunFailure(result)
      throw new Error(`failed to start remote daemon for '${authority}': ${reason}`)
    }
    this._logger.info(
      `[remote:${authority}] daemon running port=${info.port} version=${info.serverVersion}`,
    )
    this._logger.info(`[remote:${authority}] daemon started in ${Date.now() - startedAt}ms`)
    return info
  }

  async stopRemoteDaemon(authority: string): Promise<void> {
    const platform = await this._ensurePlatform(authority)
    this._logger.info(`[remote:${authority}] stopping remote daemon`)
    const windows = platform.platform === 'windows'
    const command = windows
      ? buildWindowsStopCommand(this._serverVersion)
      : buildStopCommand(this._serverVersion)
    const result = await this._runForPlatform(authority, windows, command, REMOTE_STOP_TIMEOUT_MS)
    if (result.code !== 0) {
      const reason = result.timedOut
        ? `stop daemon timed out after ${result.timeoutMs}ms`
        : `stop daemon returned exit ${result.code ?? result.signal}: ${result.stderr.trim()}`
      this._logger.warn(`[remote:${authority}] ${reason}`)
    } else {
      this._logger.info(`[remote:${authority}] daemon stopped`)
    }
  }

  async deployRemoteServer(
    authority: string,
    logger?: ILogger,
    onPhase?: (phase: RemoteDeployPhase) => void,
  ): Promise<void> {
    const log = logger ?? this._logger
    const platform = await this._ensurePlatform(authority)
    const startedAt = Date.now()
    const bundleDir = this._bundleDir ?? resolveRemoteServerBundleDir()
    const bundleHash = computeBundleHash(bundleDir)
    const tmpName = `universe-server-${randomBytes(6).toString('hex')}.tgz`
    const localTgz = join(getTempRoot(), tmpName)
    const remoteTgz = platform.platform === 'windows' ? tmpName : `/tmp/${tmpName}`
    log.info(`[remote:${authority}] deploying bundle ${bundleDir} as v${this._serverVersion}`)
    try {
      onPhase?.('uploading')
      // GNU tar treats a `C:\...` path as host:file syntax and which binary PATH
      // resolves to varies per machine — run from the temp root with a bare
      // filename so the local path never contains a colon.
      const tarStarted = Date.now()
      const tarResult = await this._runner('tar', ['-czf', tmpName, '-C', bundleDir, '.'], {
        cwd: getTempRoot(),
      })
      if (tarResult.code !== 0) {
        throw new Error(
          `tar failed: ${tarResult.stderr.trim() || tarResult.spawnError || `exit ${tarResult.code}`}`,
        )
      }
      log.info(`[remote:${authority}] bundle packaged in ${Date.now() - tarStarted}ms`)
      const uploadStarted = Date.now()
      const uploadResult = await this._createTransport(authority).uploadFile(
        localTgz,
        remoteTgz,
        LONG_COMMAND_TIMEOUT_MS,
      )
      if (uploadResult.code !== 0) {
        throw new Error(
          `sftp upload failed: ${uploadResult.stderr.trim() || uploadResult.spawnError || `exit ${uploadResult.code}`}`,
        )
      }
      log.info(`[remote:${authority}] bundle uploaded in ${Date.now() - uploadStarted}ms`)
      onPhase?.('installing')
      const installStarted = Date.now()
      const windows = platform.platform === 'windows'
      const installCommand = windows
        ? buildWindowsDeployCommand(this._serverVersion, tmpName, bundleHash)
        : buildDeployRemoteScript(this._serverVersion, tmpName, bundleHash)
      const installResult = await this._runForPlatform(
        authority,
        windows,
        installCommand,
        1_800_000,
      )
      if (installResult.code !== 0) {
        throw new Error(
          `remote install failed: ${installResult.stderr.trim() || installResult.spawnError || `exit ${installResult.code}`}`,
        )
      }
      log.info(`[remote:${authority}] remote install completed in ${Date.now() - installStarted}ms`)
      log.info(`[remote:${authority}] remote server deployed in ${Date.now() - startedAt}ms`)
    } finally {
      try {
        rmSync(localTgz, { force: true })
      } catch {
        // best effort cleanup
      }
    }
  }

  async provisionNodeRuntime(authority: string, logger?: ILogger): Promise<void> {
    const log = logger ?? this._logger
    const platform = await this._ensurePlatform(authority)
    if (platform.platform === 'windows') {
      await this._provisionNodeRuntimeWindows(authority, platform.arch, log)
    } else {
      await this._provisionNodeRuntimePosix(authority, platform.uname, log)
    }
  }

  private async _provisionNodeRuntimePosix(
    authority: string,
    uname: string,
    log: ILogger,
  ): Promise<void> {
    const startedAt = Date.now()
    log.info(
      `[remote:${authority}] Node.js missing; provisioning private runtime v${NODE_RUNTIME_VERSION}`,
    )
    const resolution = resolveNodeArtifact(uname)
    if ('error' in resolution) throw new RemoteConnectionFailure(resolution.error, 'platform')
    log.info(`[remote:${authority}] remote platform '${resolution.platformKey}'`)
    const tmpName = `node-runtime-${randomBytes(6).toString('hex')}.tar.gz`
    const localTgz = join(getTempRoot(), tmpName)
    const remoteTgz = `/tmp/${tmpName}`
    try {
      await downloadNodeArchive(resolution.fileName, localTgz, log, this._nodeArchiveFetcher)
      const uploadStarted = Date.now()
      const uploadResult = await this._createTransport(authority).uploadFile(
        localTgz,
        remoteTgz,
        LONG_COMMAND_TIMEOUT_MS,
      )
      if (uploadResult.code !== 0) {
        throw new Error(
          `sftp upload failed: ${uploadResult.stderr.trim() || uploadResult.spawnError || `exit ${uploadResult.code}`}`,
        )
      }
      log.info(`[remote:${authority}] node runtime uploaded in ${Date.now() - uploadStarted}ms`)
      const installStarted = Date.now()
      const installResult = await this._runner(
        'ssh',
        sshCommandArgs(authority, buildNodeInstallRemoteScript(tmpName)),
        { timeoutMs: 300_000 },
      )
      if (installResult.code !== 0) {
        throw new Error(
          `remote node install failed: ${installResult.stderr.trim() || installResult.spawnError || `exit ${installResult.code}`}`,
        )
      }
      if (!installResult.stdout.includes(`v${NODE_RUNTIME_VERSION}`)) {
        throw new Error(
          `remote node install self-check failed: ${installResult.stdout.trim() || '(no output)'}`,
        )
      }
      log.info(`[remote:${authority}] node runtime installed in ${Date.now() - installStarted}ms`)
      log.info(`[remote:${authority}] node runtime provisioned in ${Date.now() - startedAt}ms`)
    } finally {
      try {
        rmSync(localTgz, { force: true })
      } catch {
        // best effort cleanup
      }
    }
  }

  private async _provisionNodeRuntimeWindows(
    authority: string,
    arch: WindowsNodeArch,
    log: ILogger,
  ): Promise<void> {
    const startedAt = Date.now()
    log.info(
      `[remote:${authority}] Node.js missing; provisioning private runtime v${NODE_RUNTIME_VERSION}`,
    )
    const resolution = resolveWindowsNodeArtifact(arch)
    log.info(`[remote:${authority}] remote platform '${resolution.platformKey}'`)
    const tmpName = `node-runtime-${randomBytes(6).toString('hex')}.zip`
    const localZip = join(getTempRoot(), tmpName)
    try {
      await downloadNodeArchive(resolution.fileName, localZip, log, this._nodeArchiveFetcher)
      const uploadStarted = Date.now()
      const uploadResult = await this._createTransport(authority).uploadFile(
        localZip,
        tmpName,
        LONG_COMMAND_TIMEOUT_MS,
      )
      if (uploadResult.code !== 0) {
        throw new Error(
          `sftp upload failed: ${uploadResult.stderr.trim() || uploadResult.spawnError || `exit ${uploadResult.code}`}`,
        )
      }
      log.info(`[remote:${authority}] node runtime uploaded in ${Date.now() - uploadStarted}ms`)
      const installStarted = Date.now()
      const installResult = await this._runWindowsCommand(
        authority,
        buildWindowsNodeInstallCommand(tmpName),
        300_000,
      )
      if (installResult.code !== 0) {
        throw new Error(
          `remote node install failed: ${installResult.stderr.trim() || installResult.spawnError || `exit ${installResult.code}`}`,
        )
      }
      if (!installResult.stdout.includes(`v${NODE_RUNTIME_VERSION}`)) {
        throw new Error(
          `remote node install self-check failed: ${installResult.stdout.trim() || '(no output)'}`,
        )
      }
      log.info(`[remote:${authority}] node runtime installed in ${Date.now() - installStarted}ms`)
      log.info(`[remote:${authority}] node runtime provisioned in ${Date.now() - startedAt}ms`)
    } finally {
      try {
        rmSync(localZip, { force: true })
      } catch {
        // best effort cleanup
      }
    }
  }

  async createForward(
    authority: string,
    remotePort: number,
    logger?: ILogger,
  ): Promise<{ localPort: number; process: ManagedChildProcess; stderrSub: IDisposable }> {
    const log = logger ?? this._logger
    const localPort = await findFreePort()
    const proc = new ManagedChildProcess(
      this._spawner('ssh', forwardArgs(authority, localPort, remotePort), {
        env: buildChildEnv(process.env),
      }),
      {
        logger: log,
        label: `remote-forward:${authority}`,
        lifecycle: { registry: processLifecycle, owner: APP_OWNER, role: 'ssh-forward' },
      },
    )
    const stderrSub = proc.onStderr((chunk) => {
      log.info(`[remote:${authority}] ssh forward: ${decodeDiagnostic(chunk).trim()}`)
    })
    try {
      await waitForPort(localPort)
    } catch (err) {
      stderrSub.dispose()
      proc.dispose()
      throw err
    }
    log.info(`[remote:${authority}] ssh forward ready ${localPort} -> 127.0.0.1:${remotePort}`)
    return { localPort, process: proc, stderrSub }
  }
}
