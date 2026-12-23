import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'
import type { RemoteRunner } from '../remoteDeploy.js'
import {
  RemoteCommandTransport,
  buildWindowsJobInvocation,
  buildWindowsJobScript,
} from '../remoteTransport.js'

describe('buildWindowsJobScript', () => {
  const files = { out: 'r.out', err: 'r.err', rc: 'r.rc' }

  it('keeps percent expansion inside the inner cmd and records its exit code', () => {
    const script = buildWindowsJobScript('cd /d %USERPROFILE%&node x.js check&exit /b 40', files)
    expect(script).toContain(
      'cmd /d /s /c "cd /d %%USERPROFILE%%&node x.js check&exit /b 40" 1>"r.out" 2>"r.err"',
    )
    expect(script).toContain('set "UNIVERSE_RC=%ERRORLEVEL%"')
    expect(script).toContain('>"r.rc" echo %UNIVERSE_RC%')
    expect(script).toContain('exit /b %UNIVERSE_RC%')
  })

  it('rejects quotes and line breaks that would alter the inner command', () => {
    expect(() => buildWindowsJobScript('echo "x"', files)).toThrow(/quotes or line breaks/)
    expect(() => buildWindowsJobScript('echo x\r\necho y', files)).toThrow(/quotes or line breaks/)
  })

  it('invokes the uploaded script from the profile directory', () => {
    expect(buildWindowsJobInvocation('ue-job-a.cmd')).toBe(
      'cmd /d /s /c "cd /d %USERPROFILE%&.\\ue-job-a.cmd"',
    )
  })
})

describe('Windows job execution', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeDirWithRetry(dir)
  })

  it.skipIf(process.platform !== 'win32')(
    'captures a failing command and expands percent variables only in the inner cmd',
    () => {
      const dir = mkTempDir('ue-cmd-job-')
      dirs.push(dir)
      const files = { out: 'r.out', err: 'r.err', rc: 'r.rc' }
      writeFileSync(
        join(dir, 'job.cmd'),
        buildWindowsJobScript('echo %OS%&exit /b 40', files),
        'utf8',
      )
      const result = spawnSync(
        'cmd.exe',
        ['/d', '/s', '/c', buildWindowsJobInvocation('job.cmd')],
        {
          cwd: process.cwd(),
          env: { ...process.env, USERPROFILE: dir },
          encoding: 'utf8',
          // sshd passes the exec request as a raw command line to the default
          // shell; Node's default argv quoting would add a layer cmd does not see.
          windowsVerbatimArguments: true,
        },
      )
      expect(result.status).toBe(40)
      expect(readFileSync(join(dir, files.out), 'utf8')).toContain('Windows_NT')
      expect(readFileSync(join(dir, files.rc), 'utf8').trim()).toBe('40')
    },
  )
})

describe('RemoteCommandTransport', () => {
  it('does not treat a missing result file as a successful remote command', async () => {
    const runner: RemoteRunner = (command, args, options) => {
      if (command === 'sftp') {
        const batch = readFileSync(join(options!.cwd!, args[args.indexOf('-b') + 1]!), 'utf8')
        expect(batch).toContain('-get')
        return Promise.resolve({ code: 0, stdout: '', stderr: '' })
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' })
    }
    const transport = new RemoteCommandTransport({
      run: runner,
      sshArgs: (command) => ['-tt', 'host', command],
      sftpArgs: (batchFile) => ['-b', batchFile, 'host'],
    })
    const result = await transport.runProbe(() => 'probe', 1000)
    expect(result.resultPresent).toBe(false)
    expect(result.code).toBe(0)
  })

  it('runs an uploaded Windows job through a PTY and reads files written beside it', async () => {
    const remote = new Map<string, string>()
    const runner: RemoteRunner = (command, args, options) => {
      if (command !== 'sftp') return Promise.resolve({ code: 0, stdout: '', stderr: '' })
      const cwd = options!.cwd!
      const batch = readFileSync(join(cwd, args[args.indexOf('-b') + 1]!), 'utf8')
      for (const line of batch.split('\n')) {
        const put = line.match(/^put "([^"]+)" "([^"]+)"$/)
        if (put?.[1] && put[2]) {
          const script = readFileSync(join(cwd, put[1]), 'utf8')
          const out = script.match(/1>"([^"]+)"/)?.[1]
          const err = script.match(/2>"([^"]+)"/)?.[1]
          const rc = script.match(/^>"([^"]+)" echo/m)?.[1]
          if (out && err && rc) {
            remote.set(out, 'checked\n')
            remote.set(err, '')
            remote.set(rc, '3\r\n')
          }
        }
        const get = line.match(/^-get "([^"]+)" "([^"]+)"$/)
        if (get?.[1] && get[2]) {
          const value = remote.get(get[1])
          if (value !== undefined) writeFileSync(join(cwd, get[2]), value)
        }
        const remove = line.match(/^-rm "([^"]+)"$/)
        if (remove?.[1]) remote.delete(remove[1])
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' })
    }
    const transport = new RemoteCommandTransport({
      run: runner,
      sshArgs: (command) => ['-tt', 'host', command],
      sftpArgs: (batchFile) => ['-b', batchFile, 'host'],
    })
    const result = await transport.runWindowsCommand('node repo check', 1000)
    expect(result).toMatchObject({
      code: 3,
      stdout: 'checked\n',
      stderr: '',
      resultPresent: true,
    })
  })
})
