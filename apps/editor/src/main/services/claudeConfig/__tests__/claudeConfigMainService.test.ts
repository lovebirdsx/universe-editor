/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for ClaudeConfigMainService — read fallbacks, deep-merge patch
 *  semantics, env key-by-key merge + delete, preservation of unmanaged keys, and
 *  `resolveActiveAuth` reverse-lookup against the configured provider entries.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  Emitter,
  Event,
  REMOTE_PROTOCOL_VERSION,
  RemoteChannels,
  type IRemoteEnvironment,
} from '@universe-editor/platform'
import type {
  ClaudeAuthStatus,
  ClaudeSettings,
  CodexAuthStatus,
  CodexSettings,
  IRemoteAgentConfigService,
} from '@universe-editor/node-services'
import { ClaudeConfigMainService } from '../claudeConfigMainService.js'
import type { IConfigLocationService } from '../../../../shared/ipc/configLocationService.js'
import type {
  IRemoteConnection,
  IRemoteConnectionService,
} from '../../remote/remoteConnectionMainService.js'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'

function configLocation(dir: string): IConfigLocationService {
  return {
    getInfo: () => Promise.resolve({ dir, origin: 'default', locked: false }),
  } as IConfigLocationService
}

describe('ClaudeConfigMainService', () => {
  let dir: string
  let settingsPath: string
  let svc: ClaudeConfigMainService

  beforeEach(async () => {
    dir = mkTempDir('claude-config-')
    settingsPath = join(dir, 'settings.json')
    svc = new ClaudeConfigMainService(settingsPath)
  })

  afterEach(async () => {
    svc.dispose()
    removeDirWithRetry(dir)
  })

  async function writeRaw(value: unknown): Promise<void> {
    await fs.writeFile(settingsPath, JSON.stringify(value, null, 2), 'utf8')
  }

  async function readRaw(): Promise<Record<string, unknown>> {
    return JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>
  }

  it('returns {} when the file is absent', async () => {
    expect(await svc.read()).toEqual({})
  })

  it('returns {} when the file is malformed JSON', async () => {
    await fs.writeFile(settingsPath, '{ not json', 'utf8')
    expect(await svc.read()).toEqual({})
  })

  it('reads back an existing file', async () => {
    await writeRaw({ model: 'opus', env: { ANTHROPIC_API_KEY: 'sk-1' } })
    expect(await svc.read()).toEqual({ model: 'opus', env: { ANTHROPIC_API_KEY: 'sk-1' } })
  })

  it('creates the file (and dir) on first patch', async () => {
    const nested = new ClaudeConfigMainService(join(dir, 'sub', 'settings.json'))
    await nested.patch({ model: 'opus' })
    expect(await nested.read()).toEqual({ model: 'opus' })
  })

  it('merges top-level keys and preserves unmanaged keys', async () => {
    await writeRaw({ model: 'opus', unknownKey: { keep: true } })
    await svc.patch({ language: 'japanese' })
    expect(await readRaw()).toEqual({
      model: 'opus',
      language: 'japanese',
      unknownKey: { keep: true },
    })
  })

  it('deletes a top-level key when patched with null', async () => {
    await writeRaw({ model: 'opus', language: 'spanish' })
    await svc.patch({ model: null })
    expect(await readRaw()).toEqual({ language: 'spanish' })
  })

  it('merges env key-by-key without clobbering other env entries', async () => {
    await writeRaw({ env: { ANTHROPIC_BASE_URL: 'https://x', KEEP: '1' } })
    await svc.patch({ env: { ANTHROPIC_API_KEY: 'sk-2' } })
    expect((await readRaw()).env).toEqual({
      ANTHROPIC_BASE_URL: 'https://x',
      KEEP: '1',
      ANTHROPIC_API_KEY: 'sk-2',
    })
  })

  it('deletes a single env entry with null and drops empty env', async () => {
    await writeRaw({ env: { ANTHROPIC_API_KEY: 'sk-2' } })
    await svc.patch({ env: { ANTHROPIC_API_KEY: null } })
    expect('env' in (await readRaw())).toBe(false)
  })

  it('writes atomically (no leftover temp file)', async () => {
    await svc.patch({ model: 'opus' })
    const entries = await fs.readdir(dir)
    expect(entries).toEqual(['settings.json'])
  })

  describe('readAuthStatus', () => {
    const credPath = () => join(dir, '.credentials.json')

    it('returns logged-out when the credentials file is absent', async () => {
      expect(await svc.readAuthStatus()).toEqual({ loggedIn: false, expired: false })
    })

    it('returns logged-out when the file is malformed JSON', async () => {
      await fs.writeFile(credPath(), '{ not json', 'utf8')
      expect(await svc.readAuthStatus()).toEqual({ loggedIn: false, expired: false })
    })

    it('returns logged-out when there is no usable access token', async () => {
      await fs.writeFile(credPath(), JSON.stringify({ claudeAiOauth: { accessToken: '' } }), 'utf8')
      expect(await svc.readAuthStatus()).toEqual({ loggedIn: false, expired: false })
    })

    it('reports a valid login with subscription and expiry', async () => {
      const expiresAt = Date.now() + 60_000
      await fs.writeFile(
        credPath(),
        JSON.stringify({
          claudeAiOauth: { accessToken: 'sk-ant-oat01-x', expiresAt, subscriptionType: 'pro' },
        }),
        'utf8',
      )
      expect(await svc.readAuthStatus()).toEqual({
        loggedIn: true,
        expired: false,
        subscriptionType: 'pro',
        expiresAt,
      })
    })

    it('flags an expired token when no refresh token can renew it', async () => {
      const expiresAt = Date.now() - 60_000
      await fs.writeFile(
        credPath(),
        JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-x', expiresAt } }),
        'utf8',
      )
      const status = await svc.readAuthStatus()
      expect(status.loggedIn).toBe(true)
      expect(status.expired).toBe(true)
    })

    it('is not expired when a refresh token is present, even past expiresAt', async () => {
      const expiresAt = Date.now() - 60_000
      await fs.writeFile(
        credPath(),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'sk-ant-oat01-x',
            refreshToken: 'sk-ant-ort01-x',
            expiresAt,
            subscriptionType: 'pro',
          },
        }),
        'utf8',
      )
      const status = await svc.readAuthStatus()
      expect(status.loggedIn).toBe(true)
      expect(status.expired).toBe(false)
    })

    it('never returns the tokens themselves', async () => {
      await fs.writeFile(
        credPath(),
        JSON.stringify({
          claudeAiOauth: { accessToken: 'sk-ant-oat01-secret', refreshToken: 'sk-ant-ort01-x' },
        }),
        'utf8',
      )
      const status = await svc.readAuthStatus()
      expect(JSON.stringify(status)).not.toContain('secret')
      expect(JSON.stringify(status)).not.toContain('ort01')
    })
  })

  describe('resolveActiveAuth', () => {
    const credPath = () => join(dir, '.credentials.json')

    /** Swap `svc` for a configLocation-backed instance whose aiSettings.json holds the given providers. */
    async function useAiSettings(providers: unknown[]): Promise<void> {
      const configDir = join(dir, 'editor-settings')
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(join(configDir, 'aiSettings.json'), JSON.stringify({ providers }), 'utf8')
      svc.dispose()
      svc = new ClaudeConfigMainService(settingsPath, undefined, configLocation(configDir))
    }

    const gatewayProviders = [
      {
        id: 'gw-a',
        apiKey: 'gw-tok-a',
        baseUrl: 'http://gateway.example.com:8080/',
        protocolMap: { 'anthropic-messages': [] },
      },
    ]

    it('reports the matching provider when a gateway env is in effect', async () => {
      await useAiSettings(gatewayProviders)
      await writeRaw({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'gw-tok-a',
          ANTHROPIC_BASE_URL: 'http://gateway.example.com:8080/',
        },
      })
      expect(await svc.resolveActiveAuth()).toEqual({ kind: 'provider', providerId: 'gw-a' })
    })

    it('reports the subscription when OAuth is logged in and the env is clean', async () => {
      await useAiSettings([])
      const expiresAt = Date.now() + 60_000
      await fs.writeFile(
        credPath(),
        JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-x', expiresAt } }),
        'utf8',
      )
      expect(await svc.resolveActiveAuth()).toEqual({ kind: 'subscription' })
    })

    it('leaves a hand-written gateway token that matches no entry unattributed', async () => {
      await useAiSettings(gatewayProviders)
      await writeRaw({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'hand-written',
          ANTHROPIC_BASE_URL: 'http://unmanaged.example.com/v1',
        },
      })
      expect(await svc.resolveActiveAuth()).toEqual({ kind: 'provider' })
    })
  })
})

describe('ClaudeConfigMainService — remote checkGatewayConnectivity', () => {
  const dirs: string[] = []
  const svcs: ClaudeConfigMainService[] = []

  afterEach(async () => {
    for (const s of svcs) s.dispose()
    svcs.length = 0
    await Promise.all(dirs.splice(0).map((d) => removeDirWithRetry(d)))
  })

  const REMOTE_ENV: IRemoteEnvironment = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    serverVersion: '0.0.0',
    os: 'linux',
    arch: 'x64',
    nodeVersion: '20.0.0',
    pathCaseSensitive: true,
    homeDir: '/home/u',
    tmpDir: '/tmp',
  }

  class FakeRemoteAgentConfigService implements IRemoteAgentConfigService {
    declare readonly _serviceBrand: undefined
    readonly onDidChangeCodexAuth: Event<void> = Event.None
    private readonly _configEmitter = new Emitter<void>()
    configSubscriptions = 0
    readonly onDidChangeClaudeConfig: Event<void> = (listener, thisArgs?, disposables?) => {
      this.configSubscriptions++
      return this._configEmitter.event(listener, thisArgs, disposables)
    }
    readonly onDidChangeClaudeMcpConfig: Event<void> = Event.None
    readonly onDidChangeCodexMcpConfig: Event<void> = Event.None
    probeResult = true
    probeCalls = 0
    layerCalls: Array<{ method: string; arg: unknown }> = []

    claudeRead(): Promise<ClaudeSettings> {
      return Promise.resolve({})
    }
    claudePatch(): Promise<void> {
      return Promise.resolve()
    }
    claudeConfigPath(): Promise<string> {
      return Promise.resolve('/home/u/.claude/settings.json')
    }
    claudeReadLayer(target: unknown): Promise<ClaudeSettings> {
      this.layerCalls.push({ method: 'claudeReadLayer', arg: target })
      return Promise.resolve({ model: 'remote-layer' })
    }
    claudePatchLayer(patch: unknown, target: unknown): Promise<void> {
      this.layerCalls.push({ method: 'claudePatchLayer', arg: { patch, target } })
      return Promise.resolve()
    }
    claudeConfigPathLayer(target: unknown): Promise<string> {
      this.layerCalls.push({ method: 'claudeConfigPathLayer', arg: target })
      return Promise.resolve('/remote/.claude/settings.json')
    }
    claudeReadAuthStatus(): Promise<ClaudeAuthStatus> {
      return Promise.resolve({ loggedIn: false, expired: false })
    }
    claudeReadMcpServers(): Promise<Record<string, unknown>> {
      return Promise.resolve({})
    }
    codexReadUserMcpServers(): Promise<Record<string, unknown>> {
      return Promise.resolve({})
    }
    codexReadProjectMcpServers(): Promise<Record<string, unknown>> {
      return Promise.resolve({})
    }
    codexRead(): Promise<CodexSettings> {
      return Promise.resolve({})
    }
    codexPatch(): Promise<void> {
      return Promise.resolve()
    }
    codexApplyCredential(): Promise<CodexAuthStatus> {
      return Promise.resolve({ active: 'none', hasApiKey: false })
    }
    codexConfigPath(): Promise<string> {
      return Promise.resolve('/home/u/.codex/config.toml')
    }
    codexReadLayer(): Promise<CodexSettings> {
      return Promise.resolve({})
    }
    codexPatchLayer(): Promise<void> {
      return Promise.resolve()
    }
    codexConfigPathLayer(): Promise<string> {
      return Promise.resolve('/remote/.codex/config.toml')
    }
    codexReadAuthStatus(): Promise<CodexAuthStatus> {
      return Promise.resolve({ active: 'none', hasApiKey: false })
    }
    checkGatewayConnectivity(): Promise<boolean> {
      this.probeCalls++
      return Promise.resolve(this.probeResult)
    }
    codexMatchActiveApiKey(): Promise<number> {
      return Promise.resolve(-1)
    }
  }

  function makeRemoteService(remote: FakeRemoteAgentConfigService): {
    connService: IRemoteConnectionService
    proxyCalls: Array<{ authority: string; channel: string }>
  } {
    const proxyCalls: Array<{ authority: string; channel: string }> = []
    const conn: IRemoteConnection = {
      authority: 'host',
      env: REMOTE_ENV,
      getChannel: () => {
        throw new Error('getChannel must not be used')
      },
      onDidClose: Event.None,
    }
    const connService: IRemoteConnectionService = {
      _serviceBrand: undefined,
      getState: () => undefined,
      getFailureKind: () => undefined,
      isUserDisconnected: () => false,
      isIgnored: () => false,
      getIgnoredAuthorities: () => [],
      whenIgnoredReady: async () => undefined,
      clearIgnoredAuthority: async () => undefined,
      onDidChangeIgnored: Event.None,
      getConnection: async () => conn,
      connect: async () => conn,
      openExtensionHostConnection: async () => {
        throw new Error('not used in this test')
      },
      onDidChangeState: Event.None,
      retryConnection: async () => undefined,
      stopServer: async () => undefined,
      closeConnection: async () => undefined,
      dropSocketForTesting: () => undefined,
      dropExtensionHostSocketForTesting: () => undefined,
      restartRemoteDaemonForTesting: async () => undefined,
      dispose: () => undefined,
      getServiceProxy: <T extends object>(authority: string, channelName: string): T => {
        proxyCalls.push({ authority, channel: channelName })
        return remote as T
      },
    }
    return { connService, proxyCalls }
  }

  it('routes the probe through the remote AgentConfig channel when an authority is given', async () => {
    const remote = new FakeRemoteAgentConfigService()
    remote.probeResult = false
    const dir = mkTempDir('claude-config-remote-')
    dirs.push(dir)
    const { connService, proxyCalls } = makeRemoteService(remote)
    const svc = new ClaudeConfigMainService(
      join(dir, 'settings.json'),
      undefined,
      undefined,
      connService,
    )
    svcs.push(svc)

    expect(await svc.checkGatewayConnectivity('http://192.0.2.30:8080', 'host')).toBe(false)
    expect(remote.probeCalls).toBe(1)
    expect(proxyCalls).toEqual([{ authority: 'host', channel: RemoteChannels.AgentConfig }])
  })

  it('routes repeated remote reads through getServiceProxy with the AgentConfig channel', async () => {
    const remote = new FakeRemoteAgentConfigService()
    const dir = mkTempDir('claude-config-remote-')
    dirs.push(dir)
    const { connService, proxyCalls } = makeRemoteService(remote)
    const svc = new ClaudeConfigMainService(
      join(dir, 'settings.json'),
      undefined,
      undefined,
      connService,
    )
    svcs.push(svc)

    await svc.read('host')
    await svc.read('host')
    expect(proxyCalls).toEqual([
      { authority: 'host', channel: RemoteChannels.AgentConfig },
      { authority: 'host', channel: RemoteChannels.AgentConfig },
    ])
    expect(remote.configSubscriptions).toBe(1)
  })

  it('reads and patches project/local files under the given cwd', async () => {
    const dir = mkTempDir('claude-config-layers-')
    dirs.push(dir)
    const svc = new ClaudeConfigMainService(join(dir, 'settings.json'))
    svcs.push(svc)
    const cwd = join(dir, 'project')
    const projectTarget = { scope: 'project' as const, cwd }
    const localTarget = { scope: 'local' as const, cwd }

    await svc.patchLayer({ model: 'project-model' }, projectTarget)
    await svc.patchLayer({ env: { FOO: '1' } }, localTarget)

    expect(await fs.readFile(join(cwd, '.claude', 'settings.json'), 'utf8')).toBe(
      `${JSON.stringify({ model: 'project-model' }, null, 2)}\n`,
    )
    expect(await fs.readFile(join(cwd, '.claude', 'settings.local.json'), 'utf8')).toBe(
      `${JSON.stringify({ env: { FOO: '1' } }, null, 2)}\n`,
    )
    expect(await svc.readLayer(projectTarget)).toEqual({ model: 'project-model' })
    expect(await svc.readLayer(localTarget)).toEqual({ env: { FOO: '1' } })
    expect(await svc.configPathLayer(localTarget)).toBe(join(cwd, '.claude', 'settings.local.json'))
  })

  it('delegates the user target to the host-level file', async () => {
    const dir = mkTempDir('claude-config-layers-')
    dirs.push(dir)
    const settingsPath = join(dir, 'settings.json')
    const svc = new ClaudeConfigMainService(settingsPath)
    svcs.push(svc)
    await svc.patch({ model: 'user-model' })
    expect(await svc.readLayer({ scope: 'user' })).toEqual({ model: 'user-model' })
    await svc.patchLayer({ language: 'french' }, { scope: 'user' })
    expect(await svc.read()).toEqual({ model: 'user-model', language: 'french' })
    expect(await svc.configPathLayer({ scope: 'user' })).toBe(settingsPath)
  })

  it('rejects a relative or empty cwd for local layers', async () => {
    const dir = mkTempDir('claude-config-layers-')
    dirs.push(dir)
    const svc = new ClaudeConfigMainService(join(dir, 'settings.json'))
    svcs.push(svc)
    await expect(svc.readLayer({ scope: 'project', cwd: 'relative/dir' })).rejects.toThrow(
      /absolute path/,
    )
    await expect(svc.readLayer({ scope: 'local', cwd: '' })).rejects.toThrow(/working directory/)
    await expect(svc.readLayer({ scope: 'project', cwd: '/tmp/a\0b' })).rejects.toThrow(
      /working directory/,
    )
    await expect(svc.readLayer({ scope: 'project', cwd: '/tmp/../etc' })).rejects.toThrow(
      /must not contain/,
    )
  })

  it('routes project/local layer calls to the remote host when an authority is given', async () => {
    const remote = new FakeRemoteAgentConfigService()
    const dir = mkTempDir('claude-config-remote-')
    dirs.push(dir)
    const { connService } = makeRemoteService(remote)
    const svc = new ClaudeConfigMainService(
      join(dir, 'settings.json'),
      undefined,
      undefined,
      connService,
    )
    svcs.push(svc)

    const target = { scope: 'local' as const, cwd: '/remote/proj' }
    expect(await svc.readLayer(target, 'host')).toEqual({ model: 'remote-layer' })
    await svc.patchLayer({ model: 'x' }, target, 'host')
    expect(await svc.configPathLayer(target, 'host')).toBe('/remote/.claude/settings.json')
    expect(remote.layerCalls).toEqual([
      { method: 'claudeReadLayer', arg: target },
      { method: 'claudePatchLayer', arg: { patch: { model: 'x' }, target } },
      { method: 'claudeConfigPathLayer', arg: target },
    ])
  })

  it('rejects a non-POSIX cwd for remote layers', async () => {
    const remote = new FakeRemoteAgentConfigService()
    const dir = mkTempDir('claude-config-remote-')
    dirs.push(dir)
    const { connService } = makeRemoteService(remote)
    const svc = new ClaudeConfigMainService(
      join(dir, 'settings.json'),
      undefined,
      undefined,
      connService,
    )
    svcs.push(svc)

    await expect(
      svc.readLayer({ scope: 'project', cwd: 'X:/workspace/proj' }, 'host'),
    ).rejects.toThrow(/absolute path/)
    expect(remote.layerCalls).toEqual([])
  })
})
