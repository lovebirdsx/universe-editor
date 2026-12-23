import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:net'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ILogger } from '@universe-editor/platform'
import {
  NODE_ARCHIVE_PROBE_BYTES,
  NODE_RUNTIME_VERSION,
  REMOTE_PROBE_TIMEOUT_MS,
  REMOTE_START_TIMEOUT_MS,
  REMOTE_STOP_TIMEOUT_MS,
  RemoteControlTimeoutError,
  buildCheckCommand,
  buildDeployRemoteScript,
  buildDeployScriptBody,
  buildNodeInstallScriptBody,
  buildPosixProbeCommand,
  buildStartCommand,
  buildStopCommand,
  buildUnameCommand,
  buildWindowsCheckCommand,
  buildWindowsDeployCommand,
  buildWindowsNodeInstallCommand,
  buildWindowsProbeCommand,
  buildWindowsStartCommand,
  buildWindowsStopCommand,
  classifyCheckResult,
  computeBundleHash,
  defaultRemoteRunner,
  downloadNodeArchive,
  forwardArgs,
  parseAuthority,
  parseBundleHashLine,
  parseDaemonInfoLine,
  pickFastestNodeArchiveUrl,
  RemoteDeployer,
  resolveNodeArtifact,
  resolveWindowsNodeArtifact,
  sftpArgs,
  sshCommandArgs,
  validateAuthority,
  type NodeArchiveFetcher,
  type RemoteRunner,
  type RemoteRunResult,
  type RemoteSpawner,
} from '../remoteDeploy.js'
import {
  RemoteConnectionFailure,
  classifyProbeFailure,
  classifyRunFailure,
  isSshClientFailure,
} from '../remoteFailure.js'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'

const NODE_BIN_PATH = '$HOME/.universe-editor-server/node/v24.19.0/bin'
const NODE_PATH_PRELUDE = `PATH="$PATH:${NODE_BIN_PATH}"; `
const ARCHIVE_FILE_NAME = 'node-v24.19.0-linux-x64.tar.gz'
const OFFICIAL_URL = `https://nodejs.org/dist/v${NODE_RUNTIME_VERSION}/${ARCHIVE_FILE_NAME}`
const MIRROR_URL = `https://npmmirror.com/mirrors/node/v${NODE_RUNTIME_VERSION}/${ARCHIVE_FILE_NAME}`
const noopLogger = { info: () => {}, warn: () => {} } as unknown as ILogger

/** A successful probe response with a full byte window. */
function rangeResponse(bytes = NODE_ARCHIVE_PROBE_BYTES): ReturnType<NodeArchiveFetcher> {
  return Promise.resolve({
    ok: true,
    status: 206,
    body: Readable.toWeb(Readable.from([Buffer.alloc(bytes)])),
  })
}

/** Resolve after `ms`, or reject as soon as `signal` aborts. */
async function delayOrAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('aborted'))
      },
      { once: true },
    )
  })
}

interface FakeRemoteBehavior {
  readonly uname?: RemoteRunResult
  readonly windowsProbe?: RemoteRunResult
  readonly ssh?: (remote: string) => RemoteRunResult | undefined
  readonly command?: (remote: string) => RemoteRunResult
  readonly windowsBody?: (body: string) => RemoteRunResult
  readonly uploadFailure?: RemoteRunResult
}

function runResult(code: number, stdout = '', stderr = ''): RemoteRunResult {
  return { code, stdout, stderr }
}

class FakeRemote {
  readonly calls: {
    command: string
    args: readonly string[]
    cwd?: string
    timeoutMs?: number
  }[] = []
  readonly files = new Map<string, string>()

  constructor(private readonly _behavior: FakeRemoteBehavior = {}) {}

  readonly runner: RemoteRunner = (command, args, options) => {
    this.calls.push({
      command,
      args,
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    if (command === 'sftp') return Promise.resolve(this._sftp(args, options?.cwd ?? process.cwd()))
    if (command === 'ssh') return Promise.resolve(this._ssh(args))
    if (command === 'tar') {
      if (options?.cwd && args[1]) writeFileSync(join(options.cwd, args[1]), 'BUNDLE')
      return Promise.resolve(runResult(0))
    }
    return Promise.resolve(runResult(0))
  }

  private _ssh(args: readonly string[]): RemoteRunResult {
    const remote = args[args.length - 1] ?? ''
    const override = this._behavior.ssh?.(remote)
    if (override) return override
    if (/ue-job-[0-9a-f]+\.cmd/.test(remote)) return this._windowsJob(remote)
    if (remote.includes('UNIVERSE_REMOTE_OS=')) return this._windowsProbe(remote)
    if (remote.includes('$HOME/ue-probe-')) return this._posixProbe(remote)
    return this._behavior.command?.(remote) ?? runResult(0)
  }

  private _windowsJob(remote: string): RemoteRunResult {
    const match = remote.match(/(ue-job-[0-9a-f]+\.cmd)/)
    const script = match?.[1] ? this.files.get(match[1]) : undefined
    if (!script) return runResult(1)
    const command = script.match(/^cmd \/d \/s \/c "(.*)" 1>"([^"]+)" 2>"([^"]+)"/m)
    const rcName = script.match(/^>"([^"]+)" echo/m)?.[1]
    if (!command?.[1] || !command[2] || !command[3] || !rcName) return runResult(1)
    const body = command[1].replace(/%%/g, '%')
    const result = this._behavior.windowsBody?.(body) ?? runResult(0)
    this.files.set(command[2], result.stdout)
    this.files.set(command[3], result.stderr)
    this.files.set(rcName, `${result.code ?? 0}\r\n`)
    return runResult(0)
  }

  private _windowsProbe(remote: string): RemoteRunResult {
    const match = remote.match(/>([^"\s]+\.out) 2>([^"\s]+\.err)/)
    if (!match?.[1] || !match[2]) return runResult(1)
    const result = this._behavior.windowsProbe ?? runResult(0)
    this.files.set(match[1], result.stdout)
    this.files.set(match[2], result.stderr)
    return runResult(0)
  }

  private _posixProbe(remote: string): RemoteRunResult {
    const names = [...remote.matchAll(/\$HOME\/([^"\s]+)/g)].map((m) => m[1]!)
    if (names.length < 3) return runResult(1)
    const result = this._behavior.uname ?? runResult(0, 'Linux x86_64\n')
    this.files.set(names[0]!, result.stdout)
    this.files.set(names[1]!, result.stderr)
    this.files.set(names[2]!, `${result.code ?? 0}\n`)
    return runResult(0)
  }

  private _sftp(args: readonly string[], cwd: string): RemoteRunResult {
    const batch = args[args.indexOf('-b') + 1]
    if (!batch) return runResult(1)
    const content = readFileSync(join(cwd, batch), 'utf8')
    for (const raw of content.split('\n')) {
      const line = raw.trim()
      const put = line.match(/^put "([^"]+)" "([^"]+)"$/)
      if (put?.[1] && put[2]) {
        if (this._behavior.uploadFailure) return this._behavior.uploadFailure
        this.files.set(put[2], readFileSync(join(cwd, put[1]), 'utf8'))
        continue
      }
      const get = line.match(/^-get "([^"]+)" "([^"]+)"$/)
      if (get?.[1] && get[2]) {
        const value = this.files.get(get[1])
        if (value !== undefined) writeFileSync(join(cwd, get[2]), value)
        continue
      }
      const remove = line.match(/^-rm "([^"]+)"$/)
      if (remove?.[1]) this.files.delete(remove[1])
    }
    return runResult(0)
  }
}

describe('validateAuthority', () => {
  it('accepts a bare host, user@host, host:port and user@host:port', () => {
    expect(() => validateAuthority('host')).not.toThrow()
    expect(() => validateAuthority('user@host')).not.toThrow()
    expect(() => validateAuthority('host:22')).not.toThrow()
    expect(() => validateAuthority('user@host:22')).not.toThrow()
    expect(() => validateAuthority('e2e-local')).not.toThrow()
    expect(() => validateAuthority('user.name_1@host-2.example.com:2222')).not.toThrow()
  })

  it('rejects empty, leading dash and malformed authorities', () => {
    expect(() => validateAuthority('')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('-oProxyCommand=evil')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('user@')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('@host')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('host:')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('host:abc')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('a b')).toThrow(/invalid remote authority/)
    expect(() => validateAuthority('host:22:33')).toThrow(/invalid remote authority/)
  })
})

describe('parseAuthority', () => {
  it('splits user, host and port', () => {
    expect(parseAuthority('user@host:22')).toEqual({ host: 'host', user: 'user', port: 22 })
    expect(parseAuthority('host')).toEqual({ host: 'host' })
    expect(parseAuthority('host:22')).toEqual({ host: 'host', port: 22 })
  })
})

describe('argv assembly', () => {
  it('builds the ssh check command with the remote data-dir path', () => {
    expect(sshCommandArgs('user@host', buildCheckCommand('0.0.0'))).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      'user@host',
      `${NODE_PATH_PRELUDE}command -v node >/dev/null 2>&1 || exit 40; node ~/.universe-editor-server/0.0.0/bootstrap.js check`,
    ])
  })

  it('adds -p for an explicit ssh port', () => {
    expect(sshCommandArgs('host:2222', buildStartCommand('0.0.0'))).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-p',
      '2222',
      'host',
      `${NODE_PATH_PRELUDE}node ~/.universe-editor-server/0.0.0/bootstrap.js start`,
    ])
  })

  it('adds -tt when a headless ConPTY is required', () => {
    expect(sshCommandArgs('user@host', 'probe', { pty: true })).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-tt',
      'user@host',
      'probe',
    ])
  })

  it('uses -P for sftp and does not let the batch file slip into options', () => {
    expect(sftpArgs('host:22', 'batch.sftp')).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-P',
      '22',
      '-b',
      'batch.sftp',
      'host',
    ])
  })

  it('builds forward args with keepalive and ExitOnForwardFailure', () => {
    expect(forwardArgs('user@host', 1234, 5678)).toEqual([
      '-N',
      '-L',
      '1234:127.0.0.1:5678',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=2',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      'user@host',
    ])
  })

  it('builds the remote deploy install script delegating to install.js', () => {
    const script = buildDeployRemoteScript('0.0.0', 'universe-server-abc123.tgz', 'deadbeef')
    expect(script).toContain('mkdir -p ~/.universe-editor-server/0.0.0')
    expect(script).toContain('tar xzf /tmp/universe-server-abc123.tgz')
    expect(script).toContain(
      'node ~/.universe-editor-server/0.0.0/install.js --bundle-hash deadbeef',
    )
    expect(script).toContain('rm /tmp/universe-server-abc123.tgz')
  })

  it('removes the uploaded tgz only after install.js succeeds', () => {
    const body = buildDeployScriptBody('0.0.0', 'universe-server-abc123.tgz', 'deadbeef')
    const installIdx = body.indexOf('install.js --bundle-hash deadbeef')
    const rmIdx = body.indexOf('rm /tmp/universe-server-abc123.tgz')
    expect(installIdx).toBeGreaterThan(-1)
    expect(rmIdx).toBeGreaterThan(-1)
    expect(installIdx).toBeLessThan(rmIdx)
    expect(body.slice(installIdx, rmIdx)).toContain('&&')
  })

  it('builds check/start/stop commands against the versioned bootstrap', () => {
    expect(buildCheckCommand('1.2.3')).toBe(
      `${NODE_PATH_PRELUDE}command -v node >/dev/null 2>&1 || exit 40; node ~/.universe-editor-server/1.2.3/bootstrap.js check`,
    )
    expect(buildStartCommand('1.2.3')).toBe(
      `${NODE_PATH_PRELUDE}node ~/.universe-editor-server/1.2.3/bootstrap.js start`,
    )
    expect(buildStopCommand('1.2.3')).toBe(
      `${NODE_PATH_PRELUDE}node ~/.universe-editor-server/1.2.3/bootstrap.js stop`,
    )
  })
})

describe('defaultRemoteRunner timeouts', () => {
  it('marks a timed-out process without a spawnError', async () => {
    const result = await defaultRemoteRunner(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      { timeoutMs: 200 },
    )
    expect(result.code).toBeNull()
    expect(result.timedOut).toBe(true)
    expect(result.timeoutMs).toBe(200)
    expect(result.spawnError).toBeUndefined()
  })

  it('keeps spawn failures (ENOENT) out of the timedOut branch', async () => {
    const result = await defaultRemoteRunner('definitely-not-a-command-xyz', [], {
      timeoutMs: 200,
    })
    expect(result.spawnError).toBeTruthy()
    expect(result.timedOut).toBeUndefined()
  })

  it('decodes a Windows remote OEM-code-page stderr instead of emitting U+FFFD', async () => {
    // `不是内部或外部命令` in GBK (936) — what cmd.exe writes for an unknown command.
    const gbkStderr = Buffer.from([0xb2, 0xbb, 0xca, 0xc7, 0xc4, 0xda, 0xb2, 0xbf])
    const script = `process.stdout.write('out\\n');process.stderr.write(Buffer.from(${JSON.stringify(
      [...gbkStderr],
    )}));process.exit(255)`
    const result = await defaultRemoteRunner(process.execPath, ['-e', script], {
      timeoutMs: 10_000,
    })
    expect(result.code).toBe(255)
    expect(result.stdout).toBe('out\n')
    expect(result.stderr).toContain('不是')
    expect(result.stderr).not.toContain('�')
  })
})

describe('parseDaemonInfoLine', () => {
  it('parses a well-formed info line', () => {
    const info = parseDaemonInfoLine(
      'UNIVERSE_REMOTE_DAEMON_INFO={"serverVersion":"0.0.0","protocolVersion":3,"port":1234,"token":"t","pid":99}\n',
    )
    expect(info).toEqual({
      serverVersion: '0.0.0',
      protocolVersion: 3,
      port: 1234,
      token: 't',
      pid: 99,
    })
  })

  it('parses an info line with surrounding noise', () => {
    const info = parseDaemonInfoLine(
      'some log\nUNIVERSE_REMOTE_DAEMON_INFO={"serverVersion":"0.0.0","protocolVersion":3,"port":5,"token":"x","pid":1}\nmore',
    )
    expect(info?.port).toBe(5)
  })

  it('returns null for garbage / missing line', () => {
    expect(parseDaemonInfoLine('no info here')).toBeNull()
    expect(parseDaemonInfoLine('UNIVERSE_REMOTE_DAEMON_INFO={bad json}')).toBeNull()
    expect(parseDaemonInfoLine('UNIVERSE_REMOTE_DAEMON_INFO={"token":"no-port"}')).toBeNull()
  })
})

describe('computeBundleHash', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) removeDirWithRetry(d)
  })

  function makeBundle(): string {
    const dir = mkTempDir('ue-bundle-')
    dirs.push(dir)
    writeFileSync(join(dir, 'index.js'), 'export const a = 1\n')
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'lib', 'util.js'), 'export const b = 2\n')
    return dir
  }

  it('returns a stable 64-char hex hash that changes with content', () => {
    const dir = makeBundle()
    const h1 = computeBundleHash(dir)
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(computeBundleHash(dir)).toBe(h1)

    writeFileSync(join(dir, 'lib', 'util.js'), 'export const b = 3\n')
    expect(computeBundleHash(dir)).not.toBe(h1)
  })

  it('depends only on relative paths + content, not absolute layout', () => {
    expect(computeBundleHash(makeBundle())).toBe(computeBundleHash(makeBundle()))
  })
})

describe('parseBundleHashLine', () => {
  it('extracts the hash value from the line', () => {
    expect(parseBundleHashLine('UNIVERSE_REMOTE_BUNDLE_HASH=deadbeef\n')).toBe('deadbeef')
    expect(parseBundleHashLine('noise\nUNIVERSE_REMOTE_BUNDLE_HASH=cafe\nmore')).toBe('cafe')
  })

  it('returns undefined for a missing or empty value', () => {
    expect(parseBundleHashLine('UNIVERSE_REMOTE_DAEMON_INFO={"x":1}\n')).toBeUndefined()
    expect(parseBundleHashLine('UNIVERSE_REMOTE_BUNDLE_HASH=\n')).toBeUndefined()
    expect(parseBundleHashLine('UNIVERSE_REMOTE_BUNDLE_HASH=   \n')).toBeUndefined()
    expect(parseBundleHashLine('')).toBeUndefined()
  })
})

describe('classifyCheckResult timeout', () => {
  const infoLine =
    'UNIVERSE_REMOTE_DAEMON_INFO={"serverVersion":"0.0.0","protocolVersion":2,"port":9,"token":"t","pid":1}\n'

  it('classifies a timed-out check as error, not not-deployed', () => {
    expect(
      classifyCheckResult(
        {
          code: null,
          stdout: '',
          stderr: 'Cannot find package x',
          timedOut: true,
          timeoutMs: 30_000,
        },
        'ssh',
      ),
    ).toEqual({ state: 'error', timedOut: true, message: 'ssh check timed out after 30000ms' })
  })

  it('ignores a half-written daemon info line once the run timed out', () => {
    expect(
      classifyCheckResult(
        { code: null, stdout: infoLine, stderr: '', timedOut: true, timeoutMs: 30_000 },
        'wsl',
      ),
    ).toEqual({ state: 'error', timedOut: true, message: 'wsl check timed out after 30000ms' })
  })

  it('omits the budget when timeoutMs is unknown', () => {
    expect(
      classifyCheckResult({ code: null, stdout: '', stderr: '', timedOut: true }, 'ssh'),
    ).toEqual({ state: 'error', timedOut: true, message: 'ssh check timed out' })
  })
})

describe('classifyCheckResult bundle hash', () => {
  const infoLine =
    'UNIVERSE_REMOTE_DAEMON_INFO={"serverVersion":"0.0.0","protocolVersion":2,"port":9,"token":"t","pid":1}\n'

  it('attaches deployedBundleHash to running and not-running when present', () => {
    const running = classifyCheckResult(
      { code: 0, stdout: `UNIVERSE_REMOTE_BUNDLE_HASH=abc\n${infoLine}`, stderr: '' },
      'wsl',
    )
    expect(running).toEqual({
      state: 'running',
      info: expect.objectContaining({ port: 9 }),
      deployedBundleHash: 'abc',
    })

    const notRunning = classifyCheckResult(
      { code: 3, stdout: 'UNIVERSE_REMOTE_BUNDLE_HASH=abc\n', stderr: '' },
      'wsl',
    )
    expect(notRunning).toEqual({ state: 'not-running', deployedBundleHash: 'abc' })
  })

  it('omits deployedBundleHash when the hash line is absent', () => {
    const running = classifyCheckResult({ code: 0, stdout: infoLine, stderr: '' }, 'wsl')
    expect(running).toEqual({ state: 'running', info: expect.objectContaining({ port: 9 }) })
    expect('deployedBundleHash' in running).toBe(false)

    expect(classifyCheckResult({ code: 3, stdout: '', stderr: '' }, 'wsl')).toEqual({
      state: 'not-running',
    })
  })
})

describe('classifyCheckResult stale daemon', () => {
  it('maps exit 3 with a version-mismatch stderr to stale, keeping the bundle hash', () => {
    expect(
      classifyCheckResult(
        {
          code: 3,
          stdout: 'UNIVERSE_REMOTE_BUNDLE_HASH=abc\n',
          stderr: 'version-mismatch: protocol version 5 != 6\n',
        },
        'wsl',
      ),
    ).toEqual({ state: 'stale', deployedBundleHash: 'abc' })

    expect(
      classifyCheckResult(
        {
          code: 3,
          stdout: '',
          stderr: 'version-mismatch: server version 0.1.70 != 0.13.0\n',
        },
        'ssh',
      ),
    ).toEqual({ state: 'stale' })
  })

  it('keeps plain exit 3 (not-running) when stderr has no version-mismatch marker', () => {
    expect(
      classifyCheckResult(
        { code: 3, stdout: '', stderr: 'not-running: server pid 123 is not alive\n' },
        'wsl',
      ),
    ).toEqual({ state: 'not-running' })
  })
})

describe('classifyCheckResult node-missing and incomplete install', () => {
  it('maps exit 40 to node-missing', () => {
    expect(classifyCheckResult({ code: 40, stdout: '', stderr: '' }, 'ssh')).toEqual({
      state: 'node-missing',
    })
  })

  it('maps a missing node_modules ESM load error to not-deployed (self-heal redeploy)', () => {
    expect(
      classifyCheckResult(
        {
          code: 1,
          stdout: '',
          stderr:
            "Cannot find package '@universe-editor/platform' imported from /home/u/.universe-editor-server/0.0.0/bootstrap.js",
        },
        'ssh',
      ),
    ).toEqual({
      state: 'not-deployed',
      reason:
        "Cannot find package '@universe-editor/platform' imported from /home/u/.universe-editor-server/0.0.0/bootstrap.js",
    })
  })

  it('maps ERR_MODULE_NOT_FOUND stderr to not-deployed', () => {
    expect(
      classifyCheckResult(
        { code: 1, stdout: '', stderr: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package x' },
        'wsl',
      ),
    ).toEqual({
      state: 'not-deployed',
      reason: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package x',
    })
  })
})

describe('classifyCheckResult failure kinds', () => {
  it('attaches transport/authentication for ssh exit 255', () => {
    expect(
      classifyCheckResult(
        {
          code: 255,
          stdout: '',
          stderr: 'ssh: connect to host x port 22: Connection refused',
        },
        'ssh',
      ),
    ).toEqual({
      state: 'error',
      message: 'ssh: connect to host x port 22: Connection refused',
      failureKind: 'transport',
    })
    expect(
      classifyCheckResult(
        { code: 255, stdout: '', stderr: 'Permission denied (publickey).' },
        'ssh',
      ),
    ).toEqual({
      state: 'error',
      message: 'Permission denied (publickey).',
      failureKind: 'authentication',
    })
  })

  it('omits failureKind for an unknown non-ssh failure', () => {
    expect(classifyCheckResult({ code: 1, stdout: '', stderr: '' }, 'ssh')).toEqual({
      state: 'error',
      message: 'ssh check failed (exit 1)',
    })
  })
})

describe('failure classification', () => {
  it('classifies timeouts, spawn errors and ssh exit 255', () => {
    expect(classifyProbeFailure({ code: null, stderr: '', timedOut: true })).toBe('timeout')
    expect(classifyProbeFailure({ code: null, stderr: '', spawnError: 'spawn ssh ENOENT' })).toBe(
      'configuration',
    )
    expect(classifyProbeFailure({ code: null, stderr: '', spawnError: 'maxBuffer exceeded' })).toBe(
      'unknown',
    )
    expect(classifyProbeFailure({ code: null, stderr: '' })).toBe('transport')
    expect(classifyProbeFailure({ code: 255, stderr: 'Permission denied (publickey)' })).toBe(
      'authentication',
    )
    expect(
      classifyProbeFailure({
        code: 255,
        stderr: 'ssh: connect to host 127.0.0.1 port 22022: Connection refused',
      }),
    ).toBe('transport')
    expect(classifyProbeFailure({ code: 1, stderr: 'oops' })).toBe('unknown')
  })

  it('does not read a remote command exit 255 as an ssh transport failure', () => {
    // cmd.exe reports the remote side of `uname -sm; (...) | head -n 1` this way;
    // the 255 comes from the remote pipeline, not from the ssh client.
    const result = {
      code: 255,
      stderr:
        "'true)' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
    }
    expect(classifyProbeFailure(result)).toBe('unknown')
    expect(isSshClientFailure(result.stderr)).toBe(false)
  })

  it('recognizes a localized ssh client failure by its error lines', () => {
    expect(isSshClientFailure('ssh: Could not resolve hostname nope: Name does not resolve')).toBe(
      true,
    )
    expect(isSshClientFailure('Bad configuration option: ProxyComand'.concat('\r\n'))).toBe(true)
    expect(
      isSshClientFailure('ssh_exchange_identification: Connection closed by remote host'),
    ).toBe(true)
  })

  it('does not read the post-quantum advisory banner as a failed connection', () => {
    // Healthy connections print this on stderr alongside a successful command.
    expect(
      isSshClientFailure(
        '** WARNING: connection is not using a post-quantum key exchange algorithm.\n' +
          '** This session may be vulnerable to "store now, decrypt later" attacks.\n' +
          '** The server may need to be upgraded. See https://openssh.com/pq.html\n',
      ),
    ).toBe(false)
  })

  it('labels a check failure with the transport', () => {
    expect(classifyRunFailure({ code: 1, stderr: '' }, 'ssh')).toEqual({
      kind: 'unknown',
      message: 'ssh check failed (exit 1)',
    })
  })
})

describe('resolveNodeArtifact', () => {
  it('maps Linux and Darwin platforms to their node dist filenames', () => {
    expect(resolveNodeArtifact('Linux x86_64\n')).toEqual({
      platformKey: 'linux-x64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-linux-x64.tar.gz`,
    })
    expect(resolveNodeArtifact('Linux aarch64\n')).toEqual({
      platformKey: 'linux-arm64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-linux-arm64.tar.gz`,
    })
    expect(resolveNodeArtifact('Linux arm64\n')).toEqual({
      platformKey: 'linux-arm64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-linux-arm64.tar.gz`,
    })
    expect(resolveNodeArtifact('Linux armv7l\n')).toEqual({
      platformKey: 'linux-armv7l',
      fileName: `node-v${NODE_RUNTIME_VERSION}-linux-armv7l.tar.gz`,
    })
    expect(resolveNodeArtifact('Darwin x86_64\n')).toEqual({
      platformKey: 'darwin-x64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-darwin-x64.tar.gz`,
    })
    expect(resolveNodeArtifact('Darwin arm64\n')).toEqual({
      platformKey: 'darwin-arm64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-darwin-arm64.tar.gz`,
    })
  })

  it('rejects musl libc (Alpine) with manual-install guidance', () => {
    const result = resolveNodeArtifact('Linux x86_64\nmusl libc (x86_64)\n')
    expect('error' in result).toBe(true)
    expect(result).toHaveProperty('error', expect.stringMatching(/musl/i))
  })

  it('rejects unknown platforms with manual-install guidance', () => {
    expect(resolveNodeArtifact('Linux s390x\n')).toHaveProperty(
      'error',
      expect.stringContaining('unsupported remote platform'),
    )
    expect(resolveNodeArtifact('')).toHaveProperty('error')
  })
})

describe('buildUnameCommand', () => {
  it('probes kernel/machine and the libc flavor', () => {
    expect(buildUnameCommand()).toBe('uname -sm; (ldd --version 2>&1 || true) | head -n 1')
  })
})

describe('buildWindowsProbeCommand', () => {
  it('writes %OS%/%PROCESSOR_ARCHITECTURE% to files instead of a terminal stream', () => {
    expect(buildWindowsProbeCommand({ out: 'a.out', err: 'a.err', rc: 'a.rc' })).toBe(
      'cmd /d /s /c "cd /d %USERPROFILE%&' +
        'echo UNIVERSE_REMOTE_OS=%OS%.%PROCESSOR_ARCHITECTURE%>a.out 2>a.err"',
    )
  })
})

describe('buildPosixProbeCommand', () => {
  it('captures stdout, stderr and exit status in the remote home', () => {
    const command = buildPosixProbeCommand({ out: 'a.out', err: 'a.err', rc: 'a.rc' })
    expect(command).toContain('> "$HOME/a.out" 2> "$HOME/a.err"')
    expect(command).toContain('> "$HOME/a.rc"')
  })
})

describe('windows command family', () => {
  const CD_HOME = 'cd /d %USERPROFILE%&'
  const NODE_DIR = '.universe-editor-server\\node\\v24.19.0'
  const PRELUDE = `${CD_HOME}set PATH=%PATH%;%USERPROFILE%\\${NODE_DIR}&`

  it('builds check/start/stop bodies for the hidden cmd job', () => {
    expect(buildWindowsCheckCommand('0.0.0')).toBe(
      `${PRELUDE}(where node >nul 2>&1||exit /b 40)&node .universe-editor-server\\0.0.0\\bootstrap.js check`,
    )
    expect(buildWindowsStartCommand('0.0.0')).toBe(
      `${PRELUDE}node .universe-editor-server\\0.0.0\\bootstrap.js start`,
    )
    expect(buildWindowsStopCommand('0.0.0')).toBe(
      `${PRELUDE}node .universe-editor-server\\0.0.0\\bootstrap.js stop`,
    )
  })

  it('builds the node install body', () => {
    expect(buildWindowsNodeInstallCommand('node-runtime-abc123.zip')).toBe(
      `${CD_HOME}(rmdir /s /q ${NODE_DIR}.tmp 2>nul)&(mkdir ${NODE_DIR}.tmp 2>nul)&%SystemRoot%\\System32\\tar.exe -xf node-runtime-abc123.zip --strip-components=1 -C ${NODE_DIR}.tmp&&(rmdir /s /q ${NODE_DIR} 2>nul)&move /y ${NODE_DIR}.tmp ${NODE_DIR} >nul&&del node-runtime-abc123.zip&&${NODE_DIR}\\node.exe --version`,
    )
  })

  it('builds the deploy body', () => {
    expect(buildWindowsDeployCommand('0.0.0', 'universe-server-abc123.tgz', 'deadbeef')).toBe(
      `${CD_HOME}(rmdir /s /q .universe-editor-server\\0.0.0 2>nul)&mkdir .universe-editor-server\\0.0.0&&%SystemRoot%\\System32\\tar.exe -xzf universe-server-abc123.tgz -C .universe-editor-server\\0.0.0&&del universe-server-abc123.tgz&&set PATH=%PATH%;%USERPROFILE%\\${NODE_DIR}&node .universe-editor-server\\0.0.0\\install.js --bundle-hash deadbeef`,
    )
  })

  it('keeps every body free of double quotes, $ and backticks (cmd/PowerShell invariant)', () => {
    const bodies = [
      buildWindowsCheckCommand('0.0.0'),
      buildWindowsStartCommand('0.0.0'),
      buildWindowsStopCommand('0.0.0'),
      buildWindowsNodeInstallCommand('node-runtime-abc123.zip'),
      buildWindowsDeployCommand('0.0.0', 'universe-server-abc123.tgz', 'deadbeef'),
    ]
    for (const body of bodies) {
      expect(body).not.toContain('"')
      expect(body).not.toContain('$')
      expect(body).not.toContain('`')
    }
  })

  it('pins the cwd to the profile dir before any relative path (admin sessions start in System32)', () => {
    for (const body of [
      buildWindowsCheckCommand('0.0.0'),
      buildWindowsStartCommand('0.0.0'),
      buildWindowsStopCommand('0.0.0'),
      buildWindowsNodeInstallCommand('node-runtime-abc123.zip'),
      buildWindowsDeployCommand('0.0.0', 'universe-server-abc123.tgz', 'deadbeef'),
    ]) {
      expect(body.startsWith(CD_HOME)).toBe(true)
      expect(body).not.toContain('%CD%')
    }
  })
})

describe('resolveWindowsNodeArtifact', () => {
  it('maps x64 and arm64 to win dist zip filenames', () => {
    expect(resolveWindowsNodeArtifact('x64')).toEqual({
      platformKey: 'win-x64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-win-x64.zip`,
    })
    expect(resolveWindowsNodeArtifact('arm64')).toEqual({
      platformKey: 'win-arm64',
      fileName: `node-v${NODE_RUNTIME_VERSION}-win-arm64.zip`,
    })
  })
})

describe('buildNodeInstallScriptBody', () => {
  it('extracts to a temp dir, atomically swaps and self-checks the runtime', () => {
    const body = buildNodeInstallScriptBody('node-runtime-abc.tar.gz')
    expect(body).toContain('dir="$HOME/.universe-editor-server/node/v24.19.0"')
    expect(body).toContain('tar xzf /tmp/node-runtime-abc.tar.gz')
    expect(body).toContain('--strip-components=1')
    expect(body).toContain('mv "$dir.tmp" "$dir"')
    expect(body).toContain('rm -f /tmp/node-runtime-abc.tar.gz')
    expect(body).toContain('"$dir/bin/node" --version')
    expect(body).not.toContain("'")
  })
})

describe('pickFastestNodeArchiveUrl', () => {
  it('picks the faster source and aborts the slower probe', async () => {
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      await delayOrAbort(url.startsWith('https://nodejs.org') ? 60 : 5, init?.signal)
      return rangeResponse()
    }
    const winner = await pickFastestNodeArchiveUrl([OFFICIAL_URL, MIRROR_URL], noopLogger, fetcher)
    expect(winner?.url).toBe(MIRROR_URL)
    const officialProbe = winner!.probes.find((p) => p.url === OFFICIAL_URL)!
    expect('error' in officialProbe).toBe(true)
    if ('error' in officialProbe) {
      expect(officialProbe.error).toMatch(/abort/i)
    }
  })

  it('treats a stream ending before the probe window as failure', async () => {
    const fetcher: NodeArchiveFetcher = async (url) => {
      if (url.startsWith('https://nodejs.org')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          body: Readable.toWeb(Readable.from([Buffer.from('tiny')])),
        })
      }
      return rangeResponse()
    }
    const winner = await pickFastestNodeArchiveUrl([OFFICIAL_URL, MIRROR_URL], noopLogger, fetcher)
    expect(winner?.url).toBe(MIRROR_URL)
  })

  it('returns undefined when every probe stream ends early', async () => {
    const fetcher: NodeArchiveFetcher = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        body: Readable.toWeb(Readable.from([Buffer.from('tiny')])),
      })
    const winner = await pickFastestNodeArchiveUrl([OFFICIAL_URL, MIRROR_URL], noopLogger, fetcher)
    expect(winner).toBeUndefined()
  })

  it('returns undefined without fetching when there is a single source', async () => {
    const fetcher = vi.fn<NodeArchiveFetcher>()
    const winner = await pickFastestNodeArchiveUrl([OFFICIAL_URL], noopLogger, fetcher)
    expect(winner).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('times out when a probe never settles', async () => {
    const fetcher: NodeArchiveFetcher = async (_url, init) => {
      await delayOrAbort(60_000, init?.signal)
      return rangeResponse()
    }
    const winner = await pickFastestNodeArchiveUrl(
      [OFFICIAL_URL, MIRROR_URL],
      noopLogger,
      fetcher,
      50,
    )
    expect(winner).toBeUndefined()
  })
})

describe('downloadNodeArchive', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) removeDirWithRetry(d)
  })

  function okResponse(body: string): ReturnType<NodeArchiveFetcher> {
    return Promise.resolve({
      ok: true,
      status: 200,
      body: Readable.toWeb(Readable.from(Buffer.from(body))),
    })
  }

  function mkDest(): string {
    const dir = mkTempDir('ue-node-dl-')
    dirs.push(dir)
    return join(dir, 'archive.tar.gz')
  }

  it('streams the archive from nodejs.org when it wins the probe', async () => {
    const calls: { url: string; ranged: boolean }[] = []
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      const ranged = init?.headers?.Range !== undefined
      calls.push({ url, ranged })
      return ranged ? rangeResponse() : okResponse('TGZ-BYTES')
    }
    const dest = mkDest()
    await downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)
    expect(calls.map((c) => c.url)).toEqual([OFFICIAL_URL, MIRROR_URL, OFFICIAL_URL])
    expect(calls.map((c) => c.ranged)).toEqual([true, true, false])
    expect(readFileSync(dest, 'utf8')).toBe('TGZ-BYTES')
  })

  it('downloads from npmmirror when the official probe fails', async () => {
    const calls: { url: string; ranged: boolean }[] = []
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      const ranged = init?.headers?.Range !== undefined
      calls.push({ url, ranged })
      if (ranged && url.startsWith('https://nodejs.org')) {
        return Promise.resolve({ ok: false, status: 500, body: null })
      }
      return ranged ? rangeResponse() : okResponse('MIRROR-BYTES')
    }
    const dest = mkDest()
    await downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)
    expect(calls.map((c) => c.url)).toEqual([OFFICIAL_URL, MIRROR_URL, MIRROR_URL])
    expect(readFileSync(dest, 'utf8')).toBe('MIRROR-BYTES')
  })

  it('downloads from the probe winner first', async () => {
    const calls: { url: string; ranged: boolean }[] = []
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      const ranged = init?.headers?.Range !== undefined
      calls.push({ url, ranged })
      if (ranged) {
        await delayOrAbort(url.startsWith('https://nodejs.org') ? 60 : 5, init?.signal)
        return rangeResponse()
      }
      return okResponse(url.startsWith('https://npmmirror.com') ? 'MIRROR-BYTES' : 'OFFICIAL-BYTES')
    }
    const dest = mkDest()
    await downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)
    expect(calls.map((c) => c.url)).toEqual([OFFICIAL_URL, MIRROR_URL, MIRROR_URL])
    expect(readFileSync(dest, 'utf8')).toBe('MIRROR-BYTES')
  })

  it('falls back to the remaining source when the preferred download fails', async () => {
    const calls: { url: string; ranged: boolean }[] = []
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      const ranged = init?.headers?.Range !== undefined
      calls.push({ url, ranged })
      if (ranged) {
        await delayOrAbort(url.startsWith('https://nodejs.org') ? 60 : 5, init?.signal)
        return rangeResponse()
      }
      if (url.startsWith('https://npmmirror.com')) {
        return Promise.resolve({ ok: false, status: 500, body: null })
      }
      return okResponse('OFFICIAL-BYTES')
    }
    const dest = mkDest()
    await downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)
    expect(calls.map((c) => c.url)).toEqual([OFFICIAL_URL, MIRROR_URL, MIRROR_URL, OFFICIAL_URL])
    expect(readFileSync(dest, 'utf8')).toBe('OFFICIAL-BYTES')
  })

  it('keeps the fixed order when every probe fails', async () => {
    const calls: string[] = []
    const fetcher: NodeArchiveFetcher = async (url, init) => {
      calls.push(url)
      if (init?.headers?.Range !== undefined) {
        return Promise.resolve({ ok: false, status: 500, body: null })
      }
      return okResponse('TGZ-BYTES')
    }
    const dest = mkDest()
    await downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)
    expect(calls).toEqual([OFFICIAL_URL, MIRROR_URL, OFFICIAL_URL])
    expect(readFileSync(dest, 'utf8')).toBe('TGZ-BYTES')
  })

  it('throws including both URLs when every mirror fails', async () => {
    const calls: string[] = []
    const fetcher: NodeArchiveFetcher = async (url) => {
      calls.push(url)
      return Promise.resolve({ ok: false, status: 404, body: null })
    }
    const dest = mkDest()
    await expect(downloadNodeArchive(ARCHIVE_FILE_NAME, dest, noopLogger, fetcher)).rejects.toThrow(
      /failed to download Node.js .*nodejs\.org.*npmmirror/,
    )
    expect(calls).toHaveLength(4)
  })
})

describe('RemoteDeployer platform probing', () => {
  it('probes a POSIX host through a PTY and result files, then checks over plain ssh', async () => {
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: () => runResult(3),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).resolves.toEqual({
      state: 'not-running',
    })
    const sshCalls = remote.calls.filter((c) => c.command === 'ssh')
    expect(sshCalls).toHaveLength(2)
    expect(sshCalls[0]!.args).toContain('-tt')
    expect(sshCalls[0]!.timeoutMs).toBeLessThanOrEqual(REMOTE_PROBE_TIMEOUT_MS)
    expect(sshCalls[0]!.timeoutMs).toBeGreaterThan(REMOTE_PROBE_TIMEOUT_MS - 1000)
    expect(sshCalls[1]!.args).not.toContain('-tt')
    expect(sshCalls[1]!.args[sshCalls[1]!.args.length - 1]).toBe(buildCheckCommand('0.0.0'))
    expect(remote.calls.some((c) => c.command === 'sftp')).toBe(true)
    expect(remote.calls.some((c) => c.command === 'scp')).toBe(false)
  })

  it('runs Windows probe and control commands only as PTY jobs with file results', async () => {
    const bodies: string[] = []
    const remote = new FakeRemote({
      ssh: (command) =>
        command.includes('$HOME/ue-probe-')
          ? runResult(1, '', "'uname' is not recognized")
          : undefined,
      windowsProbe: runResult(0, 'UNIVERSE_REMOTE_OS=Windows_NT.AMD64\r\n'),
      windowsBody: (body) => {
        bodies.push(body)
        return runResult(3)
      },
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).resolves.toEqual({
      state: 'not-running',
    })
    const sshCalls = remote.calls.filter((c) => c.command === 'ssh')
    expect(sshCalls).toHaveLength(3)
    for (const call of sshCalls) expect(call.args).toContain('-tt')
    expect(bodies).toEqual([buildWindowsCheckCommand('0.0.0')])
    expect(remote.calls.some((c) => c.command === 'sftp')).toBe(true)
    expect(remote.calls.some((c) => c.command === 'scp')).toBe(false)
  })

  it('rejects a git-bash (MINGW) uname with DefaultShell guidance', async () => {
    const remote = new FakeRemote({ uname: runResult(0, 'MINGW64_NT-10.0 x86_64\n') })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    const failure = deployer.checkRemoteServer('user@host')
    await expect(failure).rejects.toBeInstanceOf(RemoteConnectionFailure)
    await expect(failure).rejects.toMatchObject({ kind: 'platform' })
    await expect(failure).rejects.toThrow(/git-bash\/MSYS.*DefaultShell/s)
  })

  it('accepts a cmd.exe host whose uname probe exits 255 without a result', async () => {
    const remote = new FakeRemote({
      ssh: (command) =>
        command.includes('$HOME/ue-probe-')
          ? runResult(255, '', "'true)' is not recognized as an internal or external command")
          : undefined,
      windowsProbe: runResult(0, 'UNIVERSE_REMOTE_OS=Windows_NT.AMD64\r\n'),
      windowsBody: () => runResult(3),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).resolves.toEqual({ state: 'not-running' })
  })

  it('fails fast on a probe timeout without the second probe', async () => {
    const commands: string[] = []
    const remote = new FakeRemote({
      ssh: (command) => {
        commands.push(command)
        return {
          code: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          timeoutMs: REMOTE_PROBE_TIMEOUT_MS,
        }
      },
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).rejects.toBeInstanceOf(
      RemoteControlTimeoutError,
    )
    expect(commands).toHaveLength(1)
  })

  it('reports an ssh transport failure without probing Windows', async () => {
    const commands: string[] = []
    const remote = new FakeRemote({
      ssh: (command) => {
        commands.push(command)
        return runResult(255, '', 'ssh: connect to host 127.0.0.1 port 22022: Connection refused')
      },
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).rejects.toMatchObject({
      kind: 'transport',
    })
    expect(commands).toHaveLength(1)
  })

  it('classifies authentication failures as permanent', async () => {
    const remote = new FakeRemote({
      ssh: () => runResult(255, '', 'user@host: Permission denied (publickey,password).'),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).rejects.toMatchObject({
      kind: 'authentication',
    })
  })

  it('fails when neither probe identifies the host', async () => {
    const remote = new FakeRemote({
      ssh: (command) =>
        command.includes('$HOME/ue-probe-') ? runResult(1, '', 'uname: not found') : undefined,
      windowsProbe: runResult(0, '%OS%\\n'),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.checkRemoteServer('user@host')).rejects.toThrow(
      /neither a POSIX host.*nor a Windows host/s,
    )
  })

  it('caches the probe result per authority', async () => {
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: () => runResult(3),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await deployer.checkRemoteServer('user@host')
    await deployer.checkRemoteServer('user@host')
    expect(remote.calls.filter((c) => c.command === 'ssh')).toHaveLength(3)
  })
})

describe('RemoteDeployer control-plane timeouts', () => {
  it('starts the daemon with the start budget and reports a timeout', async () => {
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: () => ({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        timeoutMs: REMOTE_START_TIMEOUT_MS,
      }),
    })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.startRemoteDaemon('user@host')).rejects.toThrow(
      `failed to start remote daemon for 'user@host': ssh start timed out after ${REMOTE_START_TIMEOUT_MS}ms`,
    )
    const budgets = remote.calls.filter((c) => c.command === 'ssh').map((c) => c.timeoutMs)
    expect(budgets).toEqual([REMOTE_PROBE_TIMEOUT_MS, REMOTE_START_TIMEOUT_MS])
  })

  it('warns without throwing when stop times out', async () => {
    const warnings: string[] = []
    const logger = {
      info: () => {},
      warn: (message: string) => warnings.push(message),
    } as unknown as ILogger
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: () => ({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        timeoutMs: REMOTE_STOP_TIMEOUT_MS,
      }),
    })
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      logger,
      serverVersion: '0.0.0',
    })
    await expect(deployer.stopRemoteDaemon('user@host')).resolves.toBeUndefined()
    const budgets = remote.calls.filter((c) => c.command === 'ssh').map((c) => c.timeoutMs)
    expect(budgets).toEqual([REMOTE_PROBE_TIMEOUT_MS, REMOTE_STOP_TIMEOUT_MS])
    expect(warnings.at(-1)).toBe(
      `[remote:user@host] stop daemon timed out after ${REMOTE_STOP_TIMEOUT_MS}ms`,
    )
  })
})

describe('RemoteDeployer.provisionNodeRuntime', () => {
  const fetcher: NodeArchiveFetcher = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      body: Readable.toWeb(Readable.from(Buffer.from('NODE-BYTES'))),
    })

  it('uploads the POSIX runtime through the SFTP subsystem and installs it', async () => {
    const installs: string[] = []
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: (command) => {
        if (command.includes('node.exe')) return runResult(1)
        installs.push(command)
        return runResult(0, `v${NODE_RUNTIME_VERSION}\n`)
      },
    })
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      nodeArchiveFetcher: fetcher,
      serverVersion: '0.0.0',
    })
    await deployer.provisionNodeRuntime('user@host')
    const remoteFile = [...remote.files.keys()].find((name) =>
      name.startsWith('/tmp/node-runtime-'),
    )
    expect(remoteFile).toMatch(/^\/tmp\/node-runtime-[0-9a-f]+\.tar\.gz$/)
    expect(installs).toHaveLength(1)
    expect(installs[0]).toContain(remoteFile!.replace('/tmp/', '/tmp/'))
    expect(remote.calls.some((c) => c.command === 'scp')).toBe(false)
    expect(remote.calls.filter((c) => c.command === 'ssh').at(-1)!.timeoutMs).toBe(300_000)
  })

  it('throws when the remote platform is unsupported', async () => {
    const remote = new FakeRemote({ uname: runResult(0, 'Linux s390x\n') })
    const deployer = new RemoteDeployer({ runner: remote.runner, serverVersion: '0.0.0' })
    await expect(deployer.provisionNodeRuntime('user@host')).rejects.toThrow(
      'unsupported remote platform',
    )
  })

  it('provisions a Windows runtime with a home-relative SFTP upload and PTY job', async () => {
    const windowsBodies: string[] = []
    const remote = new FakeRemote({
      ssh: (command) =>
        command.includes('$HOME/ue-probe-') ? runResult(1, '', 'not recognized') : undefined,
      windowsProbe: runResult(0, 'UNIVERSE_REMOTE_OS=Windows_NT.AMD64\r\n'),
      windowsBody: (body) => {
        windowsBodies.push(body)
        return runResult(0, `v${NODE_RUNTIME_VERSION}\n`)
      },
    })
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      nodeArchiveFetcher: fetcher,
      serverVersion: '0.0.0',
    })
    await deployer.provisionNodeRuntime('user@host')
    const zipName = [...remote.files.keys()].find((name) => name.startsWith('node-runtime-'))
    expect(zipName).toMatch(/^node-runtime-[0-9a-f]+\.zip$/)
    expect(zipName).not.toContain('/tmp/')
    expect(windowsBodies).toEqual([buildWindowsNodeInstallCommand(zipName!)])
    for (const call of remote.calls.filter((c) => c.command === 'ssh')) {
      expect(call.args).toContain('-tt')
    }
    expect(remote.calls.some((c) => c.command === 'scp')).toBe(false)
  })
})

describe('RemoteDeployer.deployRemoteServer', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) removeDirWithRetry(d)
  })

  function makeBundle(): string {
    const dir = mkTempDir('ue-bundle-')
    dirs.push(dir)
    writeFileSync(join(dir, 'index.js'), 'export const a = 1\n')
    return dir
  }

  it('packages locally and uploads to the POSIX remote with SFTP', async () => {
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      command: () => runResult(0),
    })
    const bundleDir = makeBundle()
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      serverVersion: '0.0.0',
      bundleDir,
    })
    const phases: string[] = []
    await deployer.deployRemoteServer('user@host', undefined, (phase) => phases.push(phase))

    const uploadKey = [...remote.files.keys()].find((name) =>
      name.startsWith('/tmp/universe-server-'),
    )
    const tar = remote.calls.find((c) => c.command === 'tar')!
    const tgzName = tar.args[1]!
    expect(uploadKey).toBe(`/tmp/${tgzName}`)
    expect(tgzName).toMatch(/^universe-server-[0-9a-f]+\.tgz$/)
    expect(remote.calls.filter((c) => c.command === 'sftp').length).toBeGreaterThan(1)
    const install = remote.calls.filter((c) => c.command === 'ssh').at(-1)!
    expect(install.args.at(-1)).toBe(
      buildDeployRemoteScript('0.0.0', tgzName, computeBundleHash(bundleDir)),
    )
    expect(phases).toEqual(['uploading', 'installing'])
  })

  it('surfaces an SFTP upload failure', async () => {
    const remote = new FakeRemote({
      uname: runResult(0, 'Linux x86_64\n'),
      uploadFailure: runResult(1, '', 'lost connection'),
    })
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      serverVersion: '0.0.0',
      bundleDir: makeBundle(),
    })
    await expect(deployer.deployRemoteServer('user@host')).rejects.toThrow(
      'sftp upload failed: lost connection',
    )
  })

  it('deploys to Windows through a home-relative SFTP upload and a PTY cmd job', async () => {
    const bodies: string[] = []
    const remote = new FakeRemote({
      ssh: (command) =>
        command.includes('$HOME/ue-probe-') ? runResult(1, '', 'not recognized') : undefined,
      windowsProbe: runResult(0, 'UNIVERSE_REMOTE_OS=Windows_NT.AMD64\r\n'),
      windowsBody: (body) => {
        bodies.push(body)
        return runResult(0)
      },
    })
    const bundleDir = makeBundle()
    const deployer = new RemoteDeployer({
      runner: remote.runner,
      serverVersion: '0.0.0',
      bundleDir,
    })
    await deployer.deployRemoteServer('user@host')

    const tgzName = remote.calls.find((c) => c.command === 'tar')!.args[1]!
    expect(remote.files.has(tgzName)).toBe(true)
    expect([...remote.files.keys()].some((name) => name.startsWith('/tmp/'))).toBe(false)
    expect(bodies).toEqual([
      buildWindowsDeployCommand('0.0.0', tgzName, computeBundleHash(bundleDir)),
    ])
    for (const call of remote.calls.filter((c) => c.command === 'ssh')) {
      expect(call.args).toContain('-tt')
    }
    expect(remote.calls.some((c) => c.command === 'scp')).toBe(false)
  })
})

describe('RemoteDeployer.createForward', () => {
  class FakeProc extends EventEmitter {
    readonly stdout = new EventEmitter()
    readonly stderr = new EventEmitter()
    readonly stdin = new EventEmitter()
    pid = 1
    kill(): boolean {
      return true
    }
  }

  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  it('returns a stderrSub that detaches the forward stderr listener when disposed', async () => {
    let proc: FakeProc | undefined
    // Parse the forwarded port out of `-L localPort:127.0.0.1:remotePort` and
    // listen on it so waitForPort succeeds without a real ssh process.
    const spawner: RemoteSpawner = (_command, args) => {
      const lIdx = args.indexOf('-L')
      const localPort = Number(args[lIdx + 1]!.split(':')[0]!)
      const server = createServer(() => {})
      servers.push(server)
      server.listen(localPort, '127.0.0.1')
      proc = new FakeProc()
      return proc as unknown as ChildProcessWithoutNullStreams
    }

    const messages: string[] = []
    const logger = {
      trace: () => {},
      debug: () => {},
      info: (m: string) => messages.push(m),
      warn: () => {},
      error: () => {},
      dispose: () => {},
    } as unknown as ILogger

    const deployer = new RemoteDeployer({ spawner, serverVersion: '0.0.0' })
    const { stderrSub } = await deployer.createForward('user@host', 5678, logger)

    proc!.stderr.emit('data', Buffer.from('boom\n'))
    expect(messages.filter((m) => m.includes('boom'))).toHaveLength(1)

    stderrSub.dispose()
    proc!.stderr.emit('data', Buffer.from('again\n'))
    expect(messages.filter((m) => m.includes('again'))).toHaveLength(0)
  })
})
