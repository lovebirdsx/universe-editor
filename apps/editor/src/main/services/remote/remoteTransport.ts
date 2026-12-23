/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Windowless command execution and file movement for Windows SSH remotes.
 *
 *  Windows OpenSSH gives a plain exec a real console; with Windows Terminal as the
 *  default terminal that console is handed to WT, which either flashes a window or
 *  leaves an error window when the command exits before the handoff. A PTY session
 *  is hosted by a headless ConPTY instead, but its stream is terminal rendering,
 *  not raw stdout. Commands therefore write their output and exit code to files on
 *  the remote host, and those files travel back through the SFTP subsystem (which
 *  starts no shell and therefore no console).
 *--------------------------------------------------------------------------------------------*/

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { getTempRoot } from '@universe-editor/temp-root'
import { decodeDiagnostic } from '../process/decode.js'
import type { RemoteRunner, RemoteRunResult } from './remoteDeploy.js'

export interface ProbeFileNames {
  readonly out: string
  readonly err: string
  readonly rc: string
}

export interface HiddenRunResult extends RemoteRunResult {
  /** At least one result file came back: the remote shell ran the command. */
  readonly resultPresent: boolean
}

export interface RemoteCommandTransportOptions {
  readonly run: RemoteRunner
  readonly sshArgs: (remoteCommand: string) => string[]
  readonly sftpArgs: (batchFile: string) => string[]
}

const CLEANUP_TIMEOUT_MS = 5000

function uniqueName(prefix: string, extension = ''): string {
  return `ue-${prefix}-${randomBytes(6).toString('hex')}${extension}`
}

function resultFileNames(prefix: string): ProbeFileNames {
  return {
    out: `${prefix}.out`,
    err: `${prefix}.err`,
    rc: `${prefix}.rc`,
  }
}

/**
 * The body is expanded by the inner cmd, exactly as it was when passed directly
 * to ssh. Doubling percent signs stops the enclosing batch file from consuming
 * `%USERPROFILE%`/`%PATH%` before that happens.
 */
export function buildWindowsJobScript(body: string, files: ProbeFileNames): string {
  if (/["\r\n]/.test(body)) {
    throw new Error('Windows command body must not contain quotes or line breaks')
  }
  const escaped = body.replace(/%/g, '%%')
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'cd /d "%USERPROFILE%"',
    `cmd /d /s /c "${escaped}" 1>"${files.out}" 2>"${files.err}"`,
    'set "UNIVERSE_RC=%ERRORLEVEL%"',
    `>"${files.rc}" echo %UNIVERSE_RC%`,
    'exit /b %UNIVERSE_RC%',
    '',
  ].join('\r\n')
}

export function buildWindowsJobInvocation(scriptName: string): string {
  return `cmd /d /s /c "cd /d %USERPROFILE%&.\\${scriptName}"`
}

function readOptionalText(path: string): string | undefined {
  return existsSync(path) ? decodeDiagnostic(readFileSync(path)) : undefined
}

function parseExitCode(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const value = Number.parseInt(text.trim(), 10)
  return Number.isNaN(value) ? undefined : value
}

function quoteSftpPath(path: string): string {
  return `"${path.replace(/"/g, '')}"`
}

function timeoutResult(timeoutMs: number): HiddenRunResult {
  return {
    code: null,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: true,
    timeoutMs,
    resultPresent: false,
  }
}

export class RemoteCommandTransport {
  constructor(private readonly _options: RemoteCommandTransportOptions) {}

  async uploadFile(
    localPath: string,
    remoteTarget: string,
    timeoutMs: number,
  ): Promise<RemoteRunResult> {
    const workDir = dirname(localPath)
    const batchName = uniqueName('upload', '.sftp')
    const lines = [`put ${quoteSftpPath(basename(localPath))} ${quoteSftpPath(remoteTarget)}`]
    writeFileSync(join(workDir, batchName), `${lines.join('\n')}\n`, 'utf8')
    try {
      return await this._runSftp(batchName, workDir, timeoutMs)
    } finally {
      rmSync(join(workDir, batchName), { force: true })
    }
  }

  async removeFiles(remoteNames: readonly string[]): Promise<void> {
    if (remoteNames.length === 0) return
    const workDir = mkdtempSync(join(getTempRoot(), 'ue-remote-clean-'))
    const batchName = uniqueName('clean', '.sftp')
    const lines = remoteNames.map((name) => `-rm ${quoteSftpPath(name)}`)
    writeFileSync(join(workDir, batchName), `${lines.join('\n')}\n`, 'utf8')
    try {
      await this._runSftp(batchName, workDir, CLEANUP_TIMEOUT_MS)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  async runProbe(
    buildCommand: (files: ProbeFileNames) => string,
    timeoutMs: number,
  ): Promise<HiddenRunResult> {
    const files = resultFileNames(uniqueName('probe'))
    const deadline = Date.now() + timeoutMs
    return this._runHidden(buildCommand(files), files, [], timeoutMs, deadline)
  }

  async runWindowsCommand(body: string, timeoutMs: number): Promise<HiddenRunResult> {
    const scriptName = uniqueName('job', '.cmd')
    const files = resultFileNames(uniqueName('result'))
    const workDir = mkdtempSync(join(getTempRoot(), 'ue-remote-job-'))
    const deadline = Date.now() + timeoutMs
    const batchName = uniqueName('upload', '.sftp')
    writeFileSync(join(workDir, scriptName), buildWindowsJobScript(body, files), 'utf8')
    writeFileSync(
      join(workDir, batchName),
      `put ${quoteSftpPath(scriptName)} ${quoteSftpPath(scriptName)}\n`,
      'utf8',
    )
    try {
      const budget = this._budget(deadline)
      if (budget === undefined) return timeoutResult(timeoutMs)
      const upload = await this._runSftp(batchName, workDir, budget)
      if (upload.timedOut) return { ...upload, timeoutMs, resultPresent: false }
      if (upload.spawnError || upload.code !== 0) return { ...upload, resultPresent: false }
      return await this._runHidden(
        buildWindowsJobInvocation(scriptName),
        files,
        [scriptName],
        timeoutMs,
        deadline,
      )
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  private async _runHidden(
    command: string,
    files: ProbeFileNames,
    cleanupNames: readonly string[],
    timeoutMs: number,
    deadline: number,
  ): Promise<HiddenRunResult> {
    const sshBudget = this._budget(deadline)
    if (sshBudget === undefined) {
      await this.removeFiles([files.out, files.err, files.rc, ...cleanupNames])
      return timeoutResult(timeoutMs)
    }
    const sshResult = await this._options.run('ssh', this._options.sshArgs(command), {
      timeoutMs: sshBudget,
    })
    if (sshResult.spawnError !== undefined) return { ...sshResult, resultPresent: false }
    if (sshResult.timedOut) {
      await this.removeFiles([files.out, files.err, files.rc, ...cleanupNames])
      return { ...sshResult, timeoutMs, resultPresent: false }
    }

    const downloadBudget = this._budget(deadline)
    if (downloadBudget === undefined) {
      await this.removeFiles([files.out, files.err, files.rc, ...cleanupNames])
      return timeoutResult(timeoutMs)
    }
    const downloaded = await this._downloadResultFiles(
      [files.out, files.err, files.rc],
      cleanupNames,
      downloadBudget,
    )
    if (downloaded.timedOut) {
      await this.removeFiles([files.out, files.err, files.rc, ...cleanupNames])
      return { ...downloaded, timeoutMs, resultPresent: false }
    }
    if (downloaded.spawnError || downloaded.code !== 0) {
      return { ...downloaded, resultPresent: false }
    }

    const outText = downloaded.outputs.get(files.out)
    const errText = downloaded.outputs.get(files.err)
    const rcText = downloaded.outputs.get(files.rc)
    const resultPresent = outText !== undefined || errText !== undefined || rcText !== undefined
    return {
      code: parseExitCode(rcText) ?? sshResult.code,
      signal: sshResult.signal ?? null,
      stdout: outText ?? '',
      stderr: errText ?? sshResult.stderr,
      ...(sshResult.spawnError !== undefined ? { spawnError: sshResult.spawnError } : {}),
      resultPresent,
    }
  }

  private async _downloadResultFiles(
    remoteNames: readonly string[],
    cleanupNames: readonly string[],
    timeoutMs: number,
  ): Promise<RemoteRunResult & { outputs: Map<string, string> }> {
    const workDir = mkdtempSync(join(getTempRoot(), 'ue-remote-result-'))
    const batchName = uniqueName('get', '.sftp')
    const lines = [
      ...remoteNames.map((name) => `-get ${quoteSftpPath(name)} ${quoteSftpPath(name)}`),
      ...[...remoteNames, ...cleanupNames].map((name) => `-rm ${quoteSftpPath(name)}`),
    ]
    writeFileSync(join(workDir, batchName), `${lines.join('\n')}\n`, 'utf8')
    try {
      const result = await this._runSftp(batchName, workDir, timeoutMs)
      if (result.timedOut || result.spawnError) return { ...result, outputs: new Map() }
      const outputs = new Map<string, string>()
      for (const name of remoteNames) {
        const text = readOptionalText(join(workDir, name))
        if (text !== undefined) outputs.set(name, text)
      }
      return { ...result, outputs }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  private _runSftp(batchName: string, cwd: string, timeoutMs: number): Promise<RemoteRunResult> {
    return this._options.run('sftp', this._options.sftpArgs(batchName), { cwd, timeoutMs })
  }

  private _budget(deadline: number): number | undefined {
    const remaining = deadline - Date.now()
    return remaining > 0 ? remaining : undefined
  }
}
