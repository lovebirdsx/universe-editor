import { describe, expect, it } from 'vitest'
import type { ClientFrame, ParseErrorCode, Result, ServerFrame } from '../index.js'
import {
  MAX_ATTACHMENTS_PER_PROMPT,
  MAX_CLIENT_FRAME_BYTES,
  MAX_ID_LENGTH,
  MAX_IMAGES_PER_MESSAGE,
  MAX_MCP_SERVERS,
  MAX_MESSAGE_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_INDEX,
  MAX_SERVER_FRAME_BYTES,
  MAX_TITLE_LENGTH,
  MAX_TOKEN_LENGTH,
  MAX_WEB_BUILD_ID_LENGTH,
  MOBILE_CLOSE_CODES,
  MOBILE_PROTOCOL_VERSION,
  isMobileErrorCode,
  parseClientFrame,
  parsePairRequest,
  parseServerFrame,
  serializeFrame,
} from '../index.js'

function errorCode<T>(result: Result<T>): ParseErrorCode | undefined {
  return result.ok ? undefined : result.error.code
}

function helloJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'hello',
    protocolVersion: MOBILE_PROTOCOL_VERSION,
    token: 'device-token',
    clientVersion: '0.1.0',
    capabilities: [],
    ...overrides,
  })
}

function helloOkJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'hello_ok',
    protocolVersion: MOBILE_PROTOCOL_VERSION,
    serverVersion: '0.1.0',
    deviceId: 'device-1',
    serverTime: 1_700_000_000_000,
    capabilities: [],
    ...overrides,
  })
}

const REF = { windowId: 3, localId: 'local-1' }
const DURABLE_REF = { windowId: 3, localId: 'local-1', durableId: 'durable-1' }

function summaryJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref: REF,
    agentId: 'claude',
    agentName: 'Claude',
    title: 'Fix the tests',
    status: 'running',
    displayStatus: 'working',
    bucket: 'in_progress',
    workspaceName: 'universe-editor',
    cwd: '/workspace/universe-editor',
    authority: 'local',
    readOnly: false,
    hasPendingPermission: false,
    hasPendingElicitation: false,
    backgroundTaskCount: 0,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function snapshotJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 2,
    summary: summaryJson(),
    timeline: [
      {
        kind: 'message',
        id: 'msg-1',
        role: 'user',
        text: 'hello',
        streaming: false,
      },
      {
        kind: 'toolCall',
        id: 'tool-1',
        title: 'Edit file',
        toolKind: 'edit',
        status: 'completed',
        preview: 'diff --git',
        hasDetail: true,
        diffs: [{ path: '/workspace/a.ts', added: 2, removed: 1 }],
        locations: [{ path: '/workspace/a.ts', line: 4 }],
      },
      {
        kind: 'notice',
        id: 'notice-1',
        noticeKind: 'compaction',
        phase: 'success',
        text: 'compacted',
      },
    ],
    plan: [{ content: 'Write tests', status: 'in_progress', priority: 'high' }],
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'Claude',
        options: [
          { value: 'sonnet', label: 'Claude' },
          { value: 'bypassPermissions', label: 'Bypass' },
        ],
      },
    ],
    availableCommands: [
      { name: 'compact', description: 'Compact the conversation', inputHint: 'instructions' },
      { name: 'mcp:github:review', description: 'Review a PR' },
    ],
    usage: { used: 100, size: 1000, cost: { amount: 0.02, currency: 'USD' }, costEstimated: true },
    pendingPermission: {
      requestId: 'perm-1',
      toolCallId: 'tool-2',
      title: 'Run command',
      kind: 'execute',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Always', kind: 'allow_always' },
      ],
      autoResolve: { optionId: 'allow', deadlineAt: 1_700_000_100_000, paused: false },
    },
    pendingElicitation: {
      requestId: 'elic-1',
      mode: 'form',
      message: 'Pick a value',
      title: 'Configure',
      toolCallId: 'tool-2',
      fields: [
        {
          name: 'choice',
          kind: 'enum',
          required: true,
          options: [{ value: 'a', title: 'A' }],
        },
      ],
    },
    isReplayingHistory: false,
    ...overrides,
  }
}

describe('parseClientFrame', () => {
  it('parses hello', () => {
    const payload = {
      type: 'hello',
      protocolVersion: MOBILE_PROTOCOL_VERSION,
      token: 'device-token',
      clientVersion: '0.1.0',
      capabilities: ['inbox', 'push'],
    }
    expect(parseClientFrame(JSON.stringify(payload))).toStrictEqual({ ok: true, value: payload })
  })

  it('parses ping', () => {
    expect(parseClientFrame('{"type":"ping","t":42}')).toStrictEqual({
      ok: true,
      value: { type: 'ping', t: 42 },
    })
  })

  it('parses inbox subscription frames', () => {
    expect(parseClientFrame('{"type":"subscribe_inbox"}')).toStrictEqual({
      ok: true,
      value: { type: 'subscribe_inbox' },
    })
    expect(parseClientFrame('{"type":"subscribe_inbox","afterSeq":0}')).toStrictEqual({
      ok: true,
      value: { type: 'subscribe_inbox', afterSeq: 0 },
    })
    expect(parseClientFrame('{"type":"unsubscribe_inbox"}')).toStrictEqual({
      ok: true,
      value: { type: 'unsubscribe_inbox' },
    })
  })

  it('parses session subscription frames', () => {
    expect(
      parseClientFrame(
        JSON.stringify({ type: 'subscribe_session', ref: DURABLE_REF, afterSeq: 4 }),
      ),
    ).toStrictEqual({
      ok: true,
      value: { type: 'subscribe_session', ref: DURABLE_REF, afterSeq: 4 },
    })
    expect(parseClientFrame(JSON.stringify({ type: 'subscribe_session', ref: REF }))).toStrictEqual(
      {
        ok: true,
        value: { type: 'subscribe_session', ref: REF },
      },
    )
    expect(
      parseClientFrame(JSON.stringify({ type: 'unsubscribe_session', ref: REF })),
    ).toStrictEqual({
      ok: true,
      value: { type: 'unsubscribe_session', ref: REF },
    })
  })

  it('parses command frames, keeping unknown kinds for not_supported replies', () => {
    const payload = {
      type: 'command',
      requestId: 'req-1',
      kind: 'getToolCallDetail',
      payload: { ref: REF, toolCallId: 'tool-1' },
    }
    expect(parseClientFrame(JSON.stringify(payload))).toStrictEqual({ ok: true, value: payload })

    const unknown = {
      type: 'command',
      requestId: 'req-2',
      kind: 'futureCommand',
      payload: { anything: true },
    }
    expect(parseClientFrame(JSON.stringify(unknown))).toStrictEqual({ ok: true, value: unknown })
  })

  it('leaves workspace-relative path semantics to the hub', () => {
    // Rejecting `..` here would make the gateway answer `server_error`, which
    // does not settle the phone's pending command. Shape-only: it must parse.
    const listFrame = {
      type: 'command',
      requestId: 'req',
      kind: 'listDirectory',
      payload: { folder: 'file:///ws', relativePath: '../outside' },
    }
    expect(parseClientFrame(JSON.stringify(listFrame))).toStrictEqual({
      ok: true,
      value: listFrame,
    })

    const sessionFrame = {
      type: 'command',
      requestId: 'req',
      kind: 'newSession',
      payload: {
        agentId: 'claude',
        workspace: { folder: 'file:///ws', relativePath: '../outside' },
      },
    }
    expect(parseClientFrame(JSON.stringify(sessionFrame))).toStrictEqual({
      ok: true,
      value: sessionFrame,
    })
  })

  it('normalizes empty workspace-relative paths to absent', () => {
    const listFrame = {
      type: 'command',
      requestId: 'req',
      kind: 'listDirectory',
      payload: { folder: 'file:///ws', relativePath: '' },
    }
    expect(parseClientFrame(JSON.stringify(listFrame))).toStrictEqual({
      ok: true,
      value: {
        type: 'command',
        requestId: 'req',
        kind: 'listDirectory',
        payload: { folder: 'file:///ws' },
      },
    })

    const sessionFrame = {
      type: 'command',
      requestId: 'req',
      kind: 'newSession',
      payload: { agentId: 'claude', workspace: { folder: 'file:///ws', relativePath: '' } },
    }
    expect(parseClientFrame(JSON.stringify(sessionFrame))).toStrictEqual({
      ok: true,
      value: {
        type: 'command',
        requestId: 'req',
        kind: 'newSession',
        payload: { agentId: 'claude', workspace: { folder: 'file:///ws' } },
      },
    })
  })

  it('validates M3 command payloads and the idempotency key', () => {
    const commands: Array<Record<string, unknown>> = [
      { kind: 'sendPrompt', payload: { ref: REF, text: 'hello' } },
      {
        kind: 'sendPrompt',
        payload: { ref: REF, text: '', attachmentIds: ['a1', 'a2'] },
      },
      { kind: 'sendPrompt', payload: { ref: REF, text: '', draftImageIds: ['img-1'] } },
      {
        kind: 'sendPrompt',
        payload: { ref: REF, text: '', draftImageIds: ['img-1'], draftFileIds: ['file-1'] },
      },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '@', query: 'src' } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '#', query: '', limit: 20 } },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'look at @src/a.ts',
          refs: [
            {
              kind: 'file',
              label: 'src/a.ts',
              uri: 'file:///workspace/demo/src/a.ts',
              start: 8,
              end: 17,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'ask #Foo',
          refs: [
            {
              kind: 'symbol',
              label: 'Foo',
              uri: 'file:///workspace/demo/src/a.ts',
              description: 'src/a.ts:3',
              line: 3,
              column: 1,
              symbolKind: 11,
              start: 4,
              end: 8,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Editor User Guide',
          refs: [
            {
              kind: 'docs',
              label: 'Editor User Guide',
              uri: 'file:///opt/docs/zh-CN',
              dirPath: '/opt/docs/zh-CN',
              start: 0,
              end: 18,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix login',
          refs: [
            {
              kind: 'commit',
              label: 'Fix login',
              uri: 'file:///workspace/demo',
              commitHash: 'a'.repeat(40),
              text: 'Fix login',
              description: 'testuser · 2 hours ago',
              start: 0,
              end: 10,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Perforce CL',
          refs: [
            {
              kind: 'chatContext',
              label: 'Perforce CL',
              uri: '',
              text: 'Changelist 123\n- src/a.ts',
              description: 'Perforce',
              start: 0,
              end: 12,
            },
          ],
        },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: 'fix' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: '', limit: 200 },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', handle: 3, label: 'Perforce CL' },
      },
      { kind: 'cancelTurn', payload: { ref: REF } },
      {
        kind: 'resolvePermission',
        payload: { ref: REF, requestId: 'perm-1', optionId: 'allow-once', feedback: 'go' },
      },
      { kind: 'cancelPermission', payload: { ref: REF, requestId: 'perm-1' } },
      {
        kind: 'resolveElicitation',
        payload: {
          ref: REF,
          requestId: 'elic-1',
          action: 'accept',
          content: { answer: 'yes', count: 2, ok: true, tags: ['a'] },
        },
      },
      { kind: 'setConfigOption', payload: { ref: REF, configId: 'mode', value: 'plan' } },
      { kind: 'setConfigOption', payload: { ref: REF, configId: 'flag', value: true } },
      { kind: 'getSessionSettings', payload: { ref: REF } },
      { kind: 'setSubagentModel', payload: { ref: REF, model: 'claude-sonnet-4-5' } },
      { kind: 'setSubagentModel', payload: { ref: REF, model: null } },
      { kind: 'restartAgentProcess', payload: { ref: REF } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: ['github', 'fs'] } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: [] } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: null } },
      { kind: 'pauseAutoResolve', payload: { ref: REF, requestId: 'perm-1' } },
      { kind: 'resumeAutoResolve', payload: { ref: REF, requestId: 'perm-1' } },
      {
        kind: 'newSession',
        payload: {
          agentId: 'claude-code',
          workspace: {
            folder: 'file:///workspace/demo',
            authority: 'host',
            relativePath: 'packages/ui',
          },
          initialPrompt: 'start',
        },
      },
      { kind: 'renameSession', payload: { ref: REF, title: 'Renamed' } },
      { kind: 'closeSession', payload: { ref: REF } },
      { kind: 'deleteSession', payload: { ref: REF } },
      { kind: 'deleteHistorySession', payload: { durableId: 'durable-1' } },
      { kind: 'deleteHistorySession', payload: { durableId: 'durable-1', windowId: 2 } },
      { kind: 'forkSession', payload: { ref: REF } },
      { kind: 'forkSession', payload: { ref: REF, messageId: 'msg-user-1' } },
      { kind: 'forkSession', payload: { ref: REF, afterCompaction: 'anchor-1' } },
      { kind: 'previewRewind', payload: { ref: REF, messageId: 'msg-user-1' } },
      { kind: 'rewindSession', payload: { ref: REF, messageId: 'msg-user-1' } },
      { kind: 'rewindSession', payload: { ref: REF, messageId: 'msg-user-1', rewindFiles: false } },
      { kind: 'createSideTask', payload: { ref: REF } },
      { kind: 'createSideTask', payload: { ref: REF, quote: 'what changed here?' } },
      { kind: 'listSideTasks', payload: { ref: REF } },
      { kind: 'openSideTask', payload: { ref: REF, sideTaskId: 'durable-side-1' } },
      { kind: 'deleteSideTask', payload: { ref: REF, sideTaskId: 'durable-side-1' } },
      { kind: 'listWorkspaces', payload: {} },
      { kind: 'listDirectory', payload: { folder: 'file:///workspace/demo' } },
      {
        kind: 'listDirectory',
        payload: {
          folder: 'file:///workspace/demo',
          authority: 'host',
          relativePath: 'packages/ui',
        },
      },
      { kind: 'getNewSessionOptions', payload: { folder: 'file:///workspace/demo' } },
      {
        kind: 'getNewSessionOptions',
        payload: { folder: 'remote-ssh://build-host/work', authority: 'build-host' },
      },
      { kind: 'listAgents', payload: {} },
      { kind: 'listSessionHistory', payload: {} },
      { kind: 'openSession', payload: { durableId: 'durable-1' } },
      { kind: 'openSession', payload: { durableId: 'durable-1', windowId: 2 } },
      {
        kind: 'openSession',
        payload: {
          durableId: 'durable-1',
          folder: 'file:///workspace/demo',
          authority: 'host',
        },
      },
      { kind: 'previewPushBranch', payload: { ref: REF } },
      {
        kind: 'pushBranch',
        payload: {
          ref: REF,
          expectation: {
            branch: 'feature',
            head: 'abc123',
            remote: 'origin',
            remoteBranch: 'feature',
          },
        },
      },
      {
        kind: 'pushBranch',
        payload: {
          ref: REF,
          expectation: {
            branch: 'feature',
            head: 'abc123',
            remote: 'origin',
            remoteBranch: 'tasks/feature',
            remoteHead: 'def456',
          },
        },
      },
    ]
    for (const command of commands) {
      const frame = {
        type: 'command',
        requestId: 'req',
        idempotencyKey: 'idem-1',
        ...command,
      }
      expect(parseClientFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
    }
  })

  it('rejects malformed M3 command payloads', () => {
    const bad: Array<Record<string, unknown>> = [
      { kind: 'sendPrompt', payload: { ref: REF, text: 'x'.repeat(32 * 1024 + 1) } },
      { kind: 'sendPrompt', payload: { ref: REF, text: 3 } },
      { kind: 'sendPrompt', payload: { ref: REF, text: '   ' } },
      { kind: 'sendPrompt', payload: { ref: REF, text: 'hi', attachmentIds: 'a1' } },
      { kind: 'sendPrompt', payload: { ref: REF, text: 'hi', attachmentIds: ['a1', 'a1'] } },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '',
          attachmentIds: Array.from({ length: MAX_ATTACHMENTS_PER_PROMPT + 1 }, (_, i) => `a${i}`),
        },
      },
      { kind: 'sendPrompt', payload: { ref: REF, text: '', attachmentIds: [''] } },
      { kind: 'sendPrompt', payload: { ref: REF, text: '', draftImageIds: 'img-1' } },
      { kind: 'sendPrompt', payload: { ref: REF, text: '', draftFileIds: ['file-1', 'file-1'] } },
      { kind: 'sendPrompt', payload: { ref: REF, text: '', draftImageIds: ['img-1', 'img-1'] } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '!', query: '' } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '@', query: 'x'.repeat(257) } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '@', query: '', limit: 0 } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '@', query: '', limit: 1.5 } },
      { kind: 'searchPromptRefs', payload: { ref: REF, trigger: '@', query: '', limit: 51 } },
      { kind: 'sendPrompt', payload: { ref: REF, text: 'hi @a', refs: 'nope' } },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'folder', label: 'a', uri: 'file:///w/a', start: 3, end: 5 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'file', label: 'b', uri: 'file:///w/a', start: 3, end: 5 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'file', label: 'a', uri: 'file:///w/a', start: 3, end: 99 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'file', label: 'a', uri: 'file:///w/a', start: 4, end: 4 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'file', label: '../a', uri: 'file:///w/a', start: 3, end: 5 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [{ kind: 'file', label: 'a', uri: 'file:///w/a', start: 4, end: 5 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: 'hi @a',
          refs: [
            { kind: 'file', label: 'a', uri: 'file:///w/a', start: 3, end: 5, description: 'x\ny' },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Doc',
          refs: [{ kind: 'docs', label: 'Doc', uri: 'file:///docs', start: 0, end: 4 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [{ kind: 'commit', label: 'Fix', uri: 'file:///w', text: 'Fix', start: 0, end: 4 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'commit',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'not-hex',
              text: 'Fix',
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'commit',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'a'.repeat(40),
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'commit',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'a'.repeat(40),
              text: 'x'.repeat(513),
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'commit',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'a'.repeat(40),
              text: 'Fix',
              chatContextHandle: 1,
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Ext',
          refs: [
            {
              kind: 'chatContext',
              label: 'Ext',
              uri: 'file:///w',
              text: 'body',
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Ext',
          refs: [
            { kind: 'chatContext', label: 'Ext', uri: '', text: 'a\u0000b', start: 0, end: 4 },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Ext',
          refs: [{ kind: 'chatContext', label: 'Ext', uri: '', start: 0, end: 4 }],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Ext',
          refs: [
            {
              kind: 'chatContext',
              label: 'Ext',
              uri: '',
              text: 'x'.repeat(4097),
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'file',
              label: 'Fix',
              uri: 'file:///w',
              text: 'Fix',
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'file',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'a'.repeat(40),
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Fix',
          refs: [
            {
              kind: 'chatContext',
              label: 'Fix',
              uri: '',
              text: 'Fix',
              chatContextHandle: 1,
              start: 0,
              end: 4,
            },
          ],
        },
      },
      {
        kind: 'sendPrompt',
        payload: {
          ref: REF,
          text: '#Nope',
          refs: [
            {
              kind: 'commit',
              label: 'Fix',
              uri: 'file:///w',
              commitHash: 'a'.repeat(40),
              text: 'Fix',
              start: 0,
              end: 5,
            },
          ],
        },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'file', query: '' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: 'x'.repeat(257) },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: '', limit: 0 },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: '', limit: 201 },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: '', handle: 1 },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'commit', query: '', label: 'Git Commit…' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', label: 'Perforce CL' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', handle: 0, label: 'Perforce CL' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', handle: 1.5, label: 'Perforce CL' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', handle: 1, label: '' },
      },
      {
        kind: 'resolvePromptRef',
        payload: { ref: REF, kind: 'chatContext', query: '', handle: 1, label: 'x', limit: 10 },
      },
      {
        kind: 'resolvePromptRef',
        payload: { kind: 'commit', query: '' },
      },
      { kind: 'resolvePermission', payload: { ref: REF, optionId: 'allow' } },
      {
        kind: 'resolveElicitation',
        payload: { ref: REF, requestId: 'e', action: 'maybe' },
      },
      {
        kind: 'resolveElicitation',
        payload: { ref: REF, requestId: 'e', action: 'accept', content: { a: { nested: true } } },
      },
      { kind: 'setConfigOption', payload: { ref: REF, configId: 'mode', value: {} } },
      { kind: 'getSessionSettings', payload: {} },
      { kind: 'getSessionSettings', payload: 'nope' },
      { kind: 'setSubagentModel', payload: { ref: REF } },
      { kind: 'setSubagentModel', payload: { ref: REF, model: '' } },
      { kind: 'setSubagentModel', payload: { ref: REF, model: 3 } },
      { kind: 'setSubagentModel', payload: { ref: REF, model: 'x'.repeat(MAX_TITLE_LENGTH + 1) } },
      { kind: 'restartAgentProcess', payload: {} },
      { kind: 'setSessionMcpServers', payload: { ref: REF } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: 'all' } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: [''] } },
      { kind: 'setSessionMcpServers', payload: { ref: REF, servers: [3] } },
      {
        kind: 'setSessionMcpServers',
        payload: { ref: REF, servers: ['x'.repeat(MAX_ID_LENGTH + 1)] },
      },
      {
        kind: 'setSessionMcpServers',
        payload: {
          ref: REF,
          servers: Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, index) => `server-${index}`),
        },
      },
      { kind: 'newSession', payload: { agentId: '', workspace: { folder: '' } } },
      { kind: 'renameSession', payload: { ref: REF, title: '' } },
      { kind: 'forkSession', payload: { ref: REF, messageId: '' } },
      { kind: 'forkSession', payload: { ref: REF, messageId: 3 } },
      { kind: 'forkSession', payload: { ref: REF, afterCompaction: '' } },
      { kind: 'forkSession', payload: { ref: REF, afterCompaction: 3 } },
      {
        kind: 'forkSession',
        payload: { ref: REF, messageId: 'msg-user-1', afterCompaction: 'anchor-1' },
      },
      { kind: 'previewRewind', payload: { ref: REF } },
      { kind: 'previewRewind', payload: { ref: REF, messageId: '' } },
      { kind: 'rewindSession', payload: { ref: REF, messageId: 'msg-1', rewindFiles: 'no' } },
      { kind: 'createSideTask', payload: { ref: REF, quote: 'x'.repeat(8001) } },
      { kind: 'createSideTask', payload: { ref: REF, quote: 7 } },
      { kind: 'openSideTask', payload: { ref: REF } },
      { kind: 'openSideTask', payload: { ref: REF, sideTaskId: '' } },
      { kind: 'deleteSideTask', payload: { ref: REF, sideTaskId: 1 } },
      { kind: 'listSideTasks', payload: 'nope' },
      { kind: 'listWorkspaces', payload: 'nope' },
      { kind: 'listDirectory', payload: {} },
      { kind: 'listDirectory', payload: { folder: '' } },
      { kind: 'listDirectory', payload: { folder: 'file:///ws', relativePath: 3 } },
      {
        kind: 'listDirectory',
        payload: { folder: 'file:///ws', relativePath: 'x'.repeat(4097) },
      },
      { kind: 'getNewSessionOptions', payload: {} },
      { kind: 'getNewSessionOptions', payload: { folder: '' } },
      { kind: 'getNewSessionOptions', payload: { folder: 3 } },
      { kind: 'getNewSessionOptions', payload: { folder: 'file:///ws', authority: 3 } },
      {
        kind: 'newSession',
        payload: {
          agentId: 'claude',
          workspace: { folder: 'file:///ws', relativePath: 'x'.repeat(4097) },
        },
      },
      { kind: 'listSessionHistory', payload: 'nope' },
      { kind: 'openSession', payload: {} },
      { kind: 'openSession', payload: { durableId: '' } },
      { kind: 'openSession', payload: { durableId: 'durable-1', windowId: -1 } },
      { kind: 'openSession', payload: { durableId: 'durable-1', windowId: 1.5 } },
      { kind: 'openSession', payload: { durableId: 'durable-1', folder: '' } },
      { kind: 'openSession', payload: { durableId: 'durable-1', folder: 3 } },
      { kind: 'openSession', payload: { durableId: 'durable-1', authority: 3 } },
      { kind: 'deleteHistorySession', payload: {} },
      { kind: 'deleteHistorySession', payload: { durableId: '' } },
      { kind: 'deleteHistorySession', payload: { durableId: 'durable-1', windowId: -1 } },
      { kind: 'deleteHistorySession', payload: { durableId: 'durable-1', windowId: 1.5 } },
      { kind: 'deleteHistorySession', payload: 'nope' },
      { kind: 'previewPushBranch', payload: {} },
      { kind: 'pushBranch', payload: { ref: REF } },
      {
        kind: 'pushBranch',
        payload: {
          ref: REF,
          expectation: { branch: '', head: 'abc', remote: 'origin', remoteBranch: 'feature' },
        },
      },
      {
        kind: 'pushBranch',
        payload: {
          ref: REF,
          expectation: {
            branch: 'feature',
            head: 'abc',
            remote: 'origin',
            remoteBranch: 'feature',
            remoteHead: '',
          },
        },
      },
    ]
    for (const command of bad) {
      expect(
        errorCode(
          parseClientFrame(JSON.stringify({ type: 'command', requestId: 'r', ...command })),
        ),
      ).toBe('bad_request')
    }
  })

  it('normalizes an empty refs array and caps prompt refs', () => {
    expect(
      parseClientFrame(
        JSON.stringify({
          type: 'command',
          requestId: 'r',
          kind: 'sendPrompt',
          payload: { ref: REF, text: 'hello', refs: [] },
        }),
      ),
    ).toStrictEqual({
      ok: true,
      value: {
        type: 'command',
        requestId: 'r',
        kind: 'sendPrompt',
        payload: { ref: REF, text: 'hello' },
      },
    })

    const tokens = Array.from({ length: 33 }, (_, index) => `@f${index}`)
    const text = tokens.join(' ')
    let cursor = 0
    const refs = tokens.map((token, index) => {
      const start = text.indexOf(token, cursor)
      cursor = start + token.length
      return { kind: 'file', label: `f${index}`, uri: `file:///w/f${index}`, start, end: cursor }
    })
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({
            type: 'command',
            requestId: 'r',
            kind: 'sendPrompt',
            payload: { ref: REF, text, refs },
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('caps the aggregate prompt ref byte budget', () => {
    const build = (count: number, textLength: number, fill = 'x') => {
      const labels = Array.from({ length: count }, (_, index) => `c${index}`)
      const tokens = labels.map((label) => `#${label}`)
      const text = tokens.join(' ')
      let cursor = 0
      const refs = tokens.map((token, index) => {
        const start = text.indexOf(token, cursor)
        cursor = start + token.length
        return {
          kind: 'chatContext',
          label: labels[index],
          uri: '',
          text: fill.repeat(textLength),
          start,
          end: cursor,
        }
      })
      return { text, refs }
    }
    const frame = (payload: ReturnType<typeof build>) => ({
      type: 'command',
      requestId: 'r',
      kind: 'sendPrompt',
      payload: { ref: REF, ...payload },
    })

    const exact = build(8, 4000)
    expect(parseClientFrame(JSON.stringify(frame(exact)))).toStrictEqual({
      ok: true,
      value: frame(exact),
    })
    expect(errorCode(parseClientFrame(JSON.stringify(frame(build(9, 4000)))))).toBe('bad_request')
    // Bytes, not UTF-16 units: 8 × 4,000 CJK chars is ~96KB.
    expect(errorCode(parseClientFrame(JSON.stringify(frame(build(8, 4000, '中')))))).toBe(
      'bad_request',
    )
  })

  it('rejects non-JSON and non-object payloads', () => {
    expect(errorCode(parseClientFrame('not json'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('[]'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('null'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('42'))).toBe('bad_request')
  })

  it('rejects missing and unknown frame types', () => {
    expect(errorCode(parseClientFrame('{}'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('{"type":42}'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('{"type":"unknown"}'))).toBe('bad_request')
  })

  it('reports protocol mismatch separately from malformed fields', () => {
    expect(
      errorCode(parseClientFrame(helloJson({ protocolVersion: MOBILE_PROTOCOL_VERSION + 1 }))),
    ).toBe('protocol_mismatch')
    expect(errorCode(parseClientFrame(helloJson({ protocolVersion: '1' })))).toBe('bad_request')
    expect(errorCode(parseClientFrame(helloJson({ protocolVersion: -1 })))).toBe('bad_request')
  })

  it('enforces hello string limits', () => {
    expect(errorCode(parseClientFrame(helloJson({ token: '' })))).toBe('bad_request')
    expect(
      errorCode(parseClientFrame(helloJson({ token: 'x'.repeat(MAX_TOKEN_LENGTH + 1) }))),
    ).toBe('bad_request')
    expect(errorCode(parseClientFrame(helloJson({ clientVersion: 'x'.repeat(65) })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseClientFrame(helloJson({ clientVersion: 1 })))).toBe('bad_request')
  })

  it('enforces hello capabilities', () => {
    expect(errorCode(parseClientFrame(helloJson({ capabilities: 'inbox' })))).toBe('bad_request')
    expect(errorCode(parseClientFrame(helloJson({ capabilities: [1] })))).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(helloJson({ capabilities: Array.from({ length: 33 }, () => 'x') })),
      ),
    ).toBe('bad_request')
  })

  it('validates ping and subscription fields', () => {
    expect(errorCode(parseClientFrame('{"type":"ping","t":"1"}'))).toBe('bad_request')
    expect(errorCode(parseClientFrame('{"type":"subscribe_inbox","afterSeq":-1}'))).toBe(
      'bad_request',
    )
    expect(errorCode(parseClientFrame('{"type":"subscribe_inbox","afterSeq":1.5}'))).toBe(
      'bad_request',
    )
    expect(errorCode(parseClientFrame('{"type":"subscribe_session","ref":{"windowId":1}}'))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({ type: 'subscribe_session', ref: { windowId: 1, localId: '' } }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('validates command fields', () => {
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({ type: 'command', requestId: '', kind: 'getToolCallDetail' }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({
            type: 'command',
            requestId: 'r',
            kind: 'getToolCallDetail',
            payload: { ref: REF },
          }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({
            type: 'command',
            requestId: 'r',
            kind: 'getToolCallDetail',
            payload: { ref: REF, toolCallId: '' },
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('rejects frames larger than the client limit', () => {
    expect(errorCode(parseClientFrame('x'.repeat(MAX_CLIENT_FRAME_BYTES + 1)))).toBe('bad_request')
  })

  it('parses draft_update and rejects phone-authored refs/contexts', () => {
    const frame = {
      type: 'draft_update',
      ref: DURABLE_REF,
      clientUpdateId: 'update-1',
      draft: {
        text: 'hello @src/a.ts',
        images: [{ id: 'img-1', source: 'pc', mimeType: 'image/png', byteSize: 12, name: 'a.png' }],
        files: [{ id: 'file-1', name: 'notes.txt', byteSize: 4 }],
      },
    }
    expect(parseClientFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
    expect(
      errorCode(
        parseClientFrame(JSON.stringify({ ...frame, draft: { ...frame.draft, refs: [] } })),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(JSON.stringify({ ...frame, draft: { ...frame.draft, contexts: [] } })),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({
            ...frame,
            draft: {
              ...frame.draft,
              images: [
                { id: 'img-1', source: 'pc', mimeType: 'image/png', byteSize: 12 },
                { id: 'img-1', source: 'pc', mimeType: 'image/png', byteSize: 12 },
              ],
            },
          }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseClientFrame(
          JSON.stringify({
            ...frame,
            draft: {
              ...frame.draft,
              images: [{ id: 'img-1', source: 'pc', mimeType: 'image/svg+xml', byteSize: 12 }],
            },
          }),
        ),
      ),
    ).toBe('bad_request')
  })
})

describe('parseServerFrame', () => {
  it('parses hello_ok', () => {
    const payload = {
      type: 'hello_ok',
      protocolVersion: MOBILE_PROTOCOL_VERSION,
      serverVersion: '0.1.0',
      deviceId: 'device-1',
      serverTime: 1_700_000_000_000,
      capabilities: ['inbox'],
    }
    expect(parseServerFrame(JSON.stringify(payload))).toStrictEqual({ ok: true, value: payload })
  })

  it('parses hello_ok.webBuildId and rejects values that are not bounded strings', () => {
    expect(parseServerFrame(helloOkJson({ webBuildId: 'index-_PQNuEOX.js' }))).toStrictEqual({
      ok: true,
      value: {
        type: 'hello_ok',
        protocolVersion: MOBILE_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        deviceId: 'device-1',
        serverTime: 1_700_000_000_000,
        capabilities: [],
        webBuildId: 'index-_PQNuEOX.js',
      },
    })
    expect(errorCode(parseServerFrame(helloOkJson({ webBuildId: 42 })))).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(helloOkJson({ webBuildId: 'x'.repeat(MAX_WEB_BUILD_ID_LENGTH + 1) })),
      ),
    ).toBe('bad_request')
  })

  it('parses hello_ok.notificationPrefs and rejects malformed values', () => {
    const prefs = { enabled: true, kinds: ['permission', 'question'], alwaysNotify: true }
    expect(parseServerFrame(helloOkJson({ notificationPrefs: prefs }))).toStrictEqual({
      ok: true,
      value: {
        type: 'hello_ok',
        protocolVersion: MOBILE_PROTOCOL_VERSION,
        serverVersion: '0.1.0',
        deviceId: 'device-1',
        serverTime: 1_700_000_000_000,
        capabilities: [],
        notificationPrefs: prefs,
      },
    })
    expect(
      parseServerFrame(helloOkJson({ notificationPrefs: { enabled: false, alwaysNotify: false } })),
    ).toMatchObject({
      ok: true,
      value: { notificationPrefs: { enabled: false, alwaysNotify: false } },
    })
    for (const notificationPrefs of [
      null,
      { enabled: 'yes' },
      { enabled: true, alwaysNotify: 'yes' },
      { enabled: true, kinds: ['bogus'] },
      { enabled: true, kinds: ['permission', 'permission', 'question', 'completed', 'errored'] },
    ]) {
      expect(errorCode(parseServerFrame(helloOkJson({ notificationPrefs })))).toBe('bad_request')
    }
  })

  it('treats device_trust_changed as an unknown frame', () => {
    expect(errorCode(parseServerFrame('{"type":"device_trust_changed","trusted":true}'))).toBe(
      'bad_request',
    )
  })

  it('parses pong and device_revoked', () => {
    expect(parseServerFrame('{"type":"pong","t":42}')).toStrictEqual({
      ok: true,
      value: { type: 'pong', t: 42 },
    })
    expect(parseServerFrame('{"type":"device_revoked"}')).toStrictEqual({
      ok: true,
      value: { type: 'device_revoked' },
    })
  })

  it('parses inbox snapshots and deltas', () => {
    const snapshot = {
      type: 'inbox_snapshot',
      seq: 7,
      sessions: [summaryJson(), summaryJson({ ref: DURABLE_REF, bucket: 'completed' })],
    }
    expect(parseServerFrame(JSON.stringify(snapshot))).toStrictEqual({
      ok: true,
      value: snapshot,
    })

    const delta = {
      type: 'inbox_delta',
      seq: 8,
      upserts: [summaryJson({ title: 'Renamed' })],
      removes: [DURABLE_REF],
    }
    expect(parseServerFrame(JSON.stringify(delta))).toStrictEqual({ ok: true, value: delta })
  })

  it('parses a full session snapshot', () => {
    const frame = { type: 'session_snapshot', seq: 2, session: snapshotJson() }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
  })

  it('parses a session snapshot with a shared draft', () => {
    const draft = {
      text: 'hello',
      images: [{ id: 'img-1', source: 'pc', mimeType: 'image/png', byteSize: 12 }],
      files: [{ id: 'file-1', name: 'a.txt', byteSize: 2 }],
      refs: [{ id: 'ref-1', kind: 'file', label: 'src/a.ts', start: 0, end: 5 }],
      contexts: [{ relPath: 'src/a.ts', startLine: 1, endLine: 2, languageId: 'typescript' }],
      revision: 4,
      updatedAt: 1_700_000_000_000,
      source: 'pc',
    }
    const frame = { type: 'session_snapshot', seq: 2, session: snapshotJson({ draft }) }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            ...frame,
            session: snapshotJson({ draft: { ...draft, source: 'phone' } }),
          }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            ...frame,
            session: snapshotJson({
              draft: {
                ...draft,
                refs: [{ id: 'ref-1', kind: 'file', label: 'x', start: 4, end: 2 }],
              },
            }),
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('parses a draft_update session delta event', () => {
    const draft = {
      text: 'hi',
      images: [],
      revision: 5,
      updatedAt: 1_700_000_000_000,
      source: 'mobile',
    }
    const frame = {
      type: 'session_delta',
      seq: 9,
      ref: DURABLE_REF,
      events: [{ type: 'draft_update', draft, clientUpdateId: 'update-1' }],
    }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            ...frame,
            events: [{ type: 'draft_update', draft: { ...draft, source: 'phone' } }],
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('parses a minimal session snapshot without optional fields', () => {
    const session = snapshotJson({
      timeline: [],
      plan: [],
      configOptions: [],
      availableCommands: [],
      usage: undefined,
      pendingPermission: undefined,
      pendingElicitation: undefined,
      truncated: true,
    })
    const frame = { type: 'session_snapshot', seq: 2, session }
    const expected = JSON.parse(JSON.stringify(frame)) as unknown
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: expected })
  })

  it('parses every session delta event kind', () => {
    const events = [
      {
        type: 'message_upsert',
        id: 'msg-1',
        role: 'agent',
        textAppend: ' world',
        streaming: true,
      },
      {
        type: 'tool_call_upsert',
        item: {
          kind: 'toolCall',
          id: 'tool-1',
          title: 'Edit file',
          toolKind: 'edit',
          status: 'in_progress',
          hasDetail: true,
        },
      },
      {
        type: 'timeline_item_added',
        item: { kind: 'message', id: 'msg-2', role: 'user', text: 'hi', streaming: false },
      },
      { type: 'timeline_item_removed', id: 'msg-2' },
      { type: 'plan_snapshot', plan: [{ content: 'Step', status: 'completed' }] },
      {
        type: 'config_options_snapshot',
        options: [
          {
            id: 'model',
            name: 'Model',
            type: 'boolean',
            currentValue: 'On',
          },
        ],
      },
      {
        type: 'available_commands_snapshot',
        commands: [
          { name: 'compact', description: 'Compact the conversation', inputHint: 'instructions' },
          { name: 'status', description: 'Show status' },
        ],
      },
      { type: 'usage_changed', usage: { used: 42_000, size: 200_000 } },
      { type: 'usage_changed' },
      { type: 'summary_changed', summary: summaryJson({ bucket: 'input_needed' }) },
      {
        type: 'permission_upsert',
        permission: {
          requestId: 'perm-1',
          toolCallId: 'tool-1',
          title: 'Run',
          options: [{ optionId: 'yes', name: 'Yes' }],
        },
      },
      {
        type: 'permission_cleared',
        requestId: 'perm-1',
        reason: 'selected',
        source: 'mobile',
      },
      {
        type: 'elicitation_upsert',
        elicitation: { requestId: 'elic-1', mode: 'url', message: 'Open this', title: 'Auth' },
      },
      { type: 'elicitation_cleared' },
    ]
    const frame = { type: 'session_delta', seq: 9, ref: DURABLE_REF, events }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
  })

  it('rejects malformed usage_changed events', () => {
    const delta = (usage: unknown): string =>
      JSON.stringify({
        type: 'session_delta',
        seq: 1,
        ref: DURABLE_REF,
        events: [{ type: 'usage_changed', usage }],
      })
    expect(errorCode(parseServerFrame(delta({ used: -1, size: 10 })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(delta('full')))).toBe('bad_request')
  })

  it('parses only-message flags on tool calls', () => {
    const toolCall = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: 'toolCall',
      id: 'tool-1',
      title: 'Task',
      toolKind: 'think',
      status: 'completed',
      hasDetail: true,
      ...overrides,
    })
    const snapshot = (item: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [item] }),
      })

    const parsed = parseServerFrame(
      snapshot(toolCall({ subagent: true, requiresUserDecision: true })),
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value).toMatchObject({
        type: 'session_snapshot',
        session: {
          timeline: [{ kind: 'toolCall', subagent: true, requiresUserDecision: true }],
        },
      })
    }

    const delta = {
      type: 'session_delta',
      seq: 1,
      ref: REF,
      events: [{ type: 'tool_call_upsert', item: toolCall({ subagent: true }) }],
    }
    expect(parseServerFrame(JSON.stringify(delta))).toStrictEqual({ ok: true, value: delta })

    const plain = parseServerFrame(snapshot(toolCall()))
    expect(plain.ok).toBe(true)
    if (plain.ok) {
      const timeline = (
        plain.value as unknown as {
          session: { timeline: Array<Record<string, unknown>> }
        }
      ).session.timeline
      expect(timeline[0]).not.toHaveProperty('subagent')
      expect(timeline[0]).not.toHaveProperty('requiresUserDecision')
    }

    expect(errorCode(parseServerFrame(snapshot(toolCall({ subagent: 'yes' }))))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot(toolCall({ requiresUserDecision: 1 }))))).toBe(
      'bad_request',
    )
  })

  it('parses tool-call activity timing fields', () => {
    const toolCall = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      kind: 'toolCall',
      id: 'tool-1',
      title: 'Bash',
      toolKind: 'execute',
      status: 'completed',
      hasDetail: true,
      ...overrides,
    })
    const snapshot = (item: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [item] }),
      })

    const timing = {
      startedAt: 1_700_000_000_000,
      durationMs: 5_000,
      settleReason: 'cancelled',
      syntheticDenial: true,
    }
    const parsed = parseServerFrame(snapshot(toolCall(timing)))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value).toMatchObject({
        type: 'session_snapshot',
        session: { timeline: [timing] },
      })
    }

    const delta = {
      type: 'session_delta',
      seq: 1,
      ref: REF,
      events: [
        { type: 'tool_call_upsert', item: toolCall({ ...timing, startedAt: 0, durationMs: 0 }) },
      ],
    }
    expect(parseServerFrame(JSON.stringify(delta))).toStrictEqual({ ok: true, value: delta })

    const plain = parseServerFrame(snapshot(toolCall()))
    expect(plain.ok).toBe(true)
    if (plain.ok) {
      const timeline = (
        plain.value as unknown as {
          session: { timeline: Array<Record<string, unknown>> }
        }
      ).session.timeline
      expect(timeline[0]).not.toHaveProperty('startedAt')
      expect(timeline[0]).not.toHaveProperty('durationMs')
      expect(timeline[0]).not.toHaveProperty('settleReason')
      expect(timeline[0]).not.toHaveProperty('syntheticDenial')
    }

    for (const bad of [
      { startedAt: -1 },
      { startedAt: 1.5 },
      { startedAt: '5' },
      { durationMs: -1 },
      { durationMs: 1.5 },
      { settleReason: '' },
      { settleReason: 'x'.repeat(1025) },
      { syntheticDenial: 'yes' },
    ]) {
      expect(errorCode(parseServerFrame(snapshot(toolCall(bad))))).toBe('bad_request')
    }
  })

  it('parses the sub-agent tail of a running sub-agent card', () => {
    const delta = (subagentTail: unknown): Record<string, unknown> => ({
      type: 'session_delta',
      seq: 1,
      ref: REF,
      events: [
        {
          type: 'tool_call_upsert',
          item: {
            kind: 'toolCall',
            id: 'task-1',
            title: 'Explore',
            toolKind: 'think',
            status: 'in_progress',
            hasDetail: false,
            subagent: true,
            subagentTail,
          },
        },
      ],
    })
    const roundTrip = (tail: unknown): void => {
      const frame = delta(tail)
      expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })
    }

    roundTrip({ kind: 'thought', summary: 'Reading the config' })
    roundTrip({ kind: 'thought' })
    roundTrip({
      kind: 'toolCall',
      title: 'Bash',
      toolKind: 'execute',
      status: 'in_progress',
      locations: [{ path: 'src/a.ts', line: 3 }],
      diffs: [{ path: 'src/a.ts', added: 1, removed: 0 }],
      startedAt: 1_700_000_000_000,
    })
    roundTrip({
      kind: 'toolCall',
      title: 'Bash',
      toolKind: 'execute',
      status: 'failed',
      preview: 'exit 1',
      durationMs: 20,
      settleReason: 'cancelled',
      syntheticDenial: true,
    })

    const tool = { kind: 'toolCall', title: 'Bash', toolKind: 'execute', status: 'pending' }
    for (const bad of [
      'thought',
      { kind: 'message' },
      { kind: 'thought', summary: '' },
      { ...tool, status: '' },
      { ...tool, title: 3 },
      { ...tool, startedAt: -1 },
      { ...tool, locations: 'a' },
      { ...tool, syntheticDenial: 'yes' },
    ]) {
      expect(errorCode(parseServerFrame(JSON.stringify(delta(bad))))).toBe('bad_request')
    }
  })

  it('parses session_removed, command_result and resync_required', () => {
    expect(
      parseServerFrame(JSON.stringify({ type: 'session_removed', ref: DURABLE_REF })),
    ).toStrictEqual({
      ok: true,
      value: { type: 'session_removed', ref: DURABLE_REF },
    })
    expect(
      parseServerFrame(JSON.stringify({ type: 'session_restarting', ref: DURABLE_REF })),
    ).toStrictEqual({ ok: true, value: { type: 'session_restarting', ref: DURABLE_REF } })
    const next = { windowId: 1, localId: 'next', durableId: 'next-durable' }
    expect(
      parseServerFrame(JSON.stringify({ type: 'session_replaced', ref: DURABLE_REF, next })),
    ).toStrictEqual({ ok: true, value: { type: 'session_replaced', ref: DURABLE_REF, next } })
    expect(
      errorCode(parseServerFrame(JSON.stringify({ type: 'session_replaced', ref: DURABLE_REF }))),
    ).toBe('bad_request')

    const result = {
      type: 'command_result',
      requestId: 'req-1',
      ok: true,
      result: {
        id: 'tool-1',
        title: 'Edit file',
        kind: 'edit',
        status: 'completed',
        text: 'done',
        diffs: [{ path: '/workspace/a.ts', oldText: 'a', newText: 'b' }],
      },
    }
    expect(parseServerFrame(JSON.stringify(result))).toStrictEqual({ ok: true, value: result })

    const resync = {
      type: 'resync_required',
      scope: 'session',
      reason: 'backpressure',
      ref: DURABLE_REF,
    }
    expect(parseServerFrame(JSON.stringify(resync))).toStrictEqual({ ok: true, value: resync })
  })

  it('parses server_error', () => {
    const payload = {
      type: 'server_error',
      code: 'stale_request',
      message: 'request is stale',
      retryable: false,
    }
    expect(parseServerFrame(JSON.stringify(payload))).toStrictEqual({ ok: true, value: payload })
  })

  it('reports server protocol mismatch', () => {
    expect(
      errorCode(parseServerFrame(helloOkJson({ protocolVersion: MOBILE_PROTOCOL_VERSION + 1 }))),
    ).toBe('protocol_mismatch')
    expect(errorCode(parseServerFrame(helloOkJson({ protocolVersion: '1' })))).toBe('bad_request')
  })

  it('rejects malformed hello_ok fields', () => {
    expect(errorCode(parseServerFrame(helloOkJson({ serverVersion: 'x'.repeat(65) })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(helloOkJson({ deviceId: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(helloOkJson({ serverTime: 'now' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(helloOkJson({ capabilities: [1] })))).toBe('bad_request')
  })

  it('rejects malformed pong and inbox frames', () => {
    expect(errorCode(parseServerFrame('{"type":"pong","t":"1"}'))).toBe('bad_request')
    expect(errorCode(parseServerFrame('{"type":"inbox_snapshot","seq":-1,"sessions":[]}'))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame('{"type":"inbox_snapshot","seq":0}'))).toBe('bad_request')
    expect(errorCode(parseServerFrame('{"type":"inbox_snapshot","seq":0,"sessions":[1]}'))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame('{"type":"inbox_delta","seq":1,"upserts":[]}'))).toBe(
      'bad_request',
    )
    expect(
      errorCode(parseServerFrame('{"type":"inbox_delta","seq":1,"upserts":[],"removes":[1]}')),
    ).toBe('bad_request')
  })

  it('validates session summary fields', () => {
    const withSummary = (overrides: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'inbox_snapshot',
        seq: 1,
        sessions: [summaryJson(overrides)],
      })

    expect(errorCode(parseServerFrame(withSummary({ bucket: 'unknown' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ updatedAt: 'now' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ agentId: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ ref: { windowId: -1, localId: 'x' } })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSummary({ ref: { windowId: 1, localId: '' } })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(withSummary({ ref: { windowId: 1, localId: 'x', durableId: 5 } })),
      ),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ readOnly: 'no' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ hasPendingPermission: 'no' })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSummary({ backgroundTaskCount: -1 })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSummary({ imageSupported: 'yes' })))).toBe('bad_request')
  })

  it('validates attachment metadata on timeline messages and upserts', () => {
    const attachment = {
      id: 'att-1',
      kind: 'image',
      name: 'shot.png',
      mimeType: 'image/png',
      size: 4,
    }
    const withMessage = (overrides: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: {
          ...snapshotJson(),
          timeline: [
            {
              kind: 'message',
              id: 'msg-1',
              role: 'user',
              text: '',
              streaming: false,
              ...overrides,
            },
          ],
        },
      })
    const parsed = parseServerFrame(withMessage({ attachments: [attachment] }))
    expect(parsed.ok).toBe(true)

    expect(errorCode(parseServerFrame(withMessage({ attachments: [{ id: 'a' }] })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(parseServerFrame(withMessage({ attachments: [{ ...attachment, kind: 'audio' }] }))),
    ).toBe('bad_request')
    expect(
      errorCode(parseServerFrame(withMessage({ attachments: [{ ...attachment, size: -1 }] }))),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(withMessage({ attachments: [{ ...attachment, size: 26 * 1024 * 1024 }] })),
      ),
    ).toBe('bad_request')

    const upsert = (attachments: unknown): string =>
      JSON.stringify({
        type: 'session_delta',
        seq: 2,
        ref: REF,
        events: [
          {
            type: 'message_upsert',
            id: 'msg-1',
            role: 'user',
            streaming: false,
            attachments,
          },
        ],
      })
    expect(parseServerFrame(upsert([attachment])).ok).toBe(true)
    expect(parseServerFrame(upsert([])).ok).toBe(true)
    expect(errorCode(parseServerFrame(upsert([{ ...attachment, name: '' }])))).toBe('bad_request')
  })

  it('validates message image metadata on timeline messages and upserts', () => {
    const image = { index: 0, mimeType: 'image/png', size: 4 }
    const withMessage = (overrides: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: {
          ...snapshotJson(),
          timeline: [
            {
              kind: 'message',
              id: 'msg-1',
              role: 'agent',
              text: '',
              streaming: false,
              ...overrides,
            },
          ],
        },
      })
    const parsed = parseServerFrame(withMessage({ images: [image] }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.value.type === 'session_snapshot') {
      expect(parsed.value.session.timeline[0]).toMatchObject({ images: [image] })
    }

    expect(
      errorCode(parseServerFrame(withMessage({ images: [{ ...image, truncated: true }] }))),
    ).toBe(undefined)
    expect(errorCode(parseServerFrame(withMessage({ images: 'nope' })))).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(
          withMessage({ images: Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => image) }),
        ),
      ),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame(withMessage({ images: [{ ...image, index: -1 }] })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(
          withMessage({ images: [{ ...image, index: MAX_MESSAGE_IMAGE_INDEX + 1 }] }),
        ),
      ),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame(withMessage({ images: [{ ...image, mimeType: '' }] })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withMessage({ images: [{ ...image, size: -1 }] })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(
          withMessage({ images: [{ ...image, size: MAX_MESSAGE_IMAGE_BYTES + 1 }] }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(parseServerFrame(withMessage({ images: [{ ...image, truncated: 'yes' }] }))),
    ).toBe('bad_request')

    const upsert = (images: unknown): string =>
      JSON.stringify({
        type: 'session_delta',
        seq: 2,
        ref: REF,
        events: [
          {
            type: 'message_upsert',
            id: 'msg-1',
            role: 'agent',
            streaming: false,
            images,
          },
        ],
      })
    expect(parseServerFrame(upsert([image])).ok).toBe(true)
    expect(parseServerFrame(upsert([])).ok).toBe(true)
    expect(errorCode(parseServerFrame(upsert([{ ...image, mimeType: 1 }])))).toBe('bad_request')
  })

  it('parses fork/rewind capabilities and side-task summary fields', () => {
    const summary = summaryJson({
      forkSupported: true,
      rewindSupported: false,
      sideTaskOf: 'durable-parent',
      sideTaskChildCount: 2,
    })
    const frame = { type: 'inbox_snapshot', seq: 1, sessions: [summary] }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })

    const withSummary = (overrides: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'inbox_snapshot',
        seq: 1,
        sessions: [summaryJson(overrides)],
      })

    expect(errorCode(parseServerFrame(withSummary({ forkSupported: 'yes' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ rewindSupported: 1 })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ sideTaskOf: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ sideTaskOf: 3 })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ sideTaskChildCount: -1 })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ sideTaskChildCount: 1.5 })))).toBe(
      'bad_request',
    )
  })

  it('parses the trigger automation summary and rejects unknown verdicts', () => {
    const summary = summaryJson({
      automation: {
        triggerName: 'Swarm triage',
        verdict: 'escalate',
        summary: 'needs a human',
        outcome: 'completed',
      },
    })
    const frame = { type: 'inbox_snapshot', seq: 1, sessions: [summary] }
    expect(parseServerFrame(JSON.stringify(frame))).toStrictEqual({ ok: true, value: frame })

    // Only the trigger name is required; verdict / summary / outcome arrive later.
    const partial = summaryJson({ automation: { triggerName: 'Swarm triage' } })
    const partialFrame = { type: 'inbox_snapshot', seq: 1, sessions: [partial] }
    expect(parseServerFrame(JSON.stringify(partialFrame))).toStrictEqual({
      ok: true,
      value: partialFrame,
    })

    const withSummary = (automation: unknown): string =>
      JSON.stringify({
        type: 'inbox_snapshot',
        seq: 1,
        sessions: [summaryJson({ automation })],
      })

    expect(errorCode(parseServerFrame(withSummary('triage')))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({})))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ triggerName: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ triggerName: 'x', verdict: 'maybe' })))).toBe(
      'bad_request',
    )
    // Retired desktop verdict kinds are no longer part of the wire contract.
    for (const retired of ['auto-approve', 'reject']) {
      expect(
        errorCode(parseServerFrame(withSummary({ triggerName: 'x', verdict: retired }))),
        retired,
      ).toBe('bad_request')
    }
    expect(
      errorCode(parseServerFrame(withSummary({ triggerName: 'x', outcome: 'exploded' }))),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSummary({ triggerName: 'x', summary: 3 })))).toBe(
      'bad_request',
    )
  })

  it('parses message anchors and fork eligibility', () => {
    const message = {
      kind: 'message',
      id: 'm1',
      role: 'user',
      text: 'hi',
      streaming: false,
      messageId: 'msg-user-1',
      canFork: false,
      autoRetry: true,
    }
    const snapshot = (item: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [item] }),
      })

    expect(parseServerFrame(snapshot(message))).toStrictEqual({
      ok: true,
      value: {
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [message] }),
      },
    })

    const upsert = {
      type: 'message_upsert',
      id: 'm1',
      role: 'user',
      textAppend: ' there',
      streaming: true,
      messageId: 'msg-user-1',
      canFork: true,
      autoRetry: true,
    }
    const delta = { type: 'session_delta', seq: 1, ref: REF, events: [upsert] }
    expect(parseServerFrame(JSON.stringify(delta))).toStrictEqual({ ok: true, value: delta })

    expect(errorCode(parseServerFrame(snapshot({ ...message, messageId: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot({ ...message, canFork: 'no' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot({ ...message, autoRetry: 'yes' })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            type: 'session_delta',
            seq: 1,
            ref: REF,
            events: [{ ...upsert, messageId: '' }],
          }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            type: 'session_delta',
            seq: 1,
            ref: REF,
            events: [{ ...upsert, canFork: 1 }],
          }),
        ),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(
          JSON.stringify({
            type: 'session_delta',
            seq: 1,
            ref: REF,
            events: [{ ...upsert, autoRetry: 1 }],
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('parses compaction notice fork anchors and eligibility', () => {
    const notice = {
      kind: 'notice',
      id: 'notice-1',
      noticeKind: 'compaction',
      phase: 'success',
      forkAnchor: 'anchor-1',
      canFork: true,
    }
    const snapshot = (item: Record<string, unknown>): string =>
      JSON.stringify({
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [item] }),
      })

    expect(parseServerFrame(snapshot(notice))).toStrictEqual({
      ok: true,
      value: {
        type: 'session_snapshot',
        seq: 1,
        session: snapshotJson({ timeline: [notice] }),
      },
    })

    expect(errorCode(parseServerFrame(snapshot({ ...notice, forkAnchor: '' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot({ ...notice, forkAnchor: 3 })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot({ ...notice, canFork: 'yes' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(snapshot({ ...notice, phase: 'running' })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(snapshot({ ...notice, phase: 'failed' })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(snapshot({ ...notice, noticeKind: 'resurrection' })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(
          snapshot({
            kind: 'notice',
            id: 'notice-2',
            noticeKind: 'resurrection',
            phase: 'success',
            canFork: true,
          }),
        ),
      ),
    ).toBe('bad_request')
  })

  it('rejects malformed snapshots and delta events', () => {
    const withSnapshot = (overrides: Record<string, unknown>): string =>
      JSON.stringify({ type: 'session_snapshot', seq: 1, session: snapshotJson(overrides) })

    expect(errorCode(parseServerFrame(withSnapshot({ timeline: 'nope' })))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSnapshot({ timeline: [{ kind: 'unknown' }] })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSnapshot({ plan: [{ content: 1 }] })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSnapshot({ configOptions: [{ id: 'x' }] })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSnapshot({ isReplayingHistory: 'no' })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSnapshot({ usage: { used: -1, size: 1 } })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(withSnapshot({ pendingPermission: { toolCallId: 't', title: 'x' } })),
      ),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame(withSnapshot({ availableCommands: 'nope' })))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withSnapshot({ availableCommands: [{ name: '' }] })))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(withSnapshot({ availableCommands: [{ name: 'a b', description: '' }] })),
      ),
    ).toBe('bad_request')

    const withDelta = (events: unknown[]): string =>
      JSON.stringify({ type: 'session_delta', seq: 1, ref: REF, events })
    expect(errorCode(parseServerFrame(withDelta([{ type: 'unknown' }])))).toBe('bad_request')
    expect(errorCode(parseServerFrame(withDelta([{ type: 'message_upsert', id: '' }])))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withDelta([{ type: 'tool_call_upsert', item: {} }])))).toBe(
      'bad_request',
    )
    expect(errorCode(parseServerFrame(withDelta([{ type: 'permission_upsert' }])))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parseServerFrame(withDelta([{ type: 'available_commands_snapshot', commands: [{}] }])),
      ),
    ).toBe('bad_request')
  })

  it('validates resync and command_result fields', () => {
    expect(
      errorCode(parseServerFrame('{"type":"resync_required","scope":"everything","reason":"x"}')),
    ).toBe('bad_request')
    expect(
      errorCode(parseServerFrame('{"type":"command_result","requestId":"r","ok":"yes"}')),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame('{"type":"command_result","requestId":"r","ok":false,"error":"nope"}'),
      ),
    ).toBe('bad_request')
  })

  it('rejects malformed server_error frames and unknown types', () => {
    expect(
      errorCode(
        parseServerFrame('{"type":"server_error","code":"nope","message":"x","retryable":false}'),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(
        parseServerFrame(
          '{"type":"server_error","code":"internal","message":"x","retryable":"no"}',
        ),
      ),
    ).toBe('bad_request')
    expect(errorCode(parseServerFrame('{"type":"unknown"}'))).toBe('bad_request')
    expect(errorCode(parseServerFrame('[]'))).toBe('bad_request')
  })

  it('exposes a server frame soft limit above the client limit', () => {
    expect(MAX_SERVER_FRAME_BYTES).toBe(1024 * 1024)
    expect(MAX_SERVER_FRAME_BYTES).toBeGreaterThan(MAX_CLIENT_FRAME_BYTES)
  })
})

describe('serializeFrame', () => {
  it('round-trips client and server frames', () => {
    const clientFrame: ClientFrame = {
      type: 'command',
      requestId: 'r',
      kind: 'getToolCallDetail',
      payload: { ref: REF, toolCallId: 'tool-1' },
    }
    expect(parseClientFrame(serializeFrame(clientFrame))).toStrictEqual({
      ok: true,
      value: clientFrame,
    })
    const serverFrame: ServerFrame = {
      type: 'session_delta',
      seq: 3,
      ref: REF,
      events: [
        { type: 'permission_cleared', requestId: 'perm-1', reason: 'cancelled', source: 'pc' },
      ],
    }
    expect(parseServerFrame(serializeFrame(serverFrame))).toStrictEqual({
      ok: true,
      value: serverFrame,
    })
  })
})

describe('parsePairRequest', () => {
  it('normalizes the code and accepts known platforms', () => {
    expect(
      parsePairRequest({ code: ' abcd-2345 ', deviceName: 'Pixel', platform: 'android' }),
    ).toStrictEqual({
      ok: true,
      value: { code: 'ABCD2345', deviceName: 'Pixel', platform: 'android' },
    })
    expect(
      parsePairRequest({ code: 'ABCD2345', deviceName: 'iPhone', platform: 'ios' }),
    ).toStrictEqual({
      ok: true,
      value: { code: 'ABCD2345', deviceName: 'iPhone', platform: 'ios' },
    })
  })

  it('rejects non-objects and malformed fields', () => {
    expect(errorCode(parsePairRequest(null))).toBe('bad_request')
    expect(errorCode(parsePairRequest([]))).toBe('bad_request')
    expect(errorCode(parsePairRequest('pair'))).toBe('bad_request')
    expect(errorCode(parsePairRequest({}))).toBe('bad_request')
    expect(errorCode(parsePairRequest({ code: 42, deviceName: 'Pixel', platform: 'ios' }))).toBe(
      'bad_request',
    )
    expect(
      errorCode(parsePairRequest({ code: 'ABCD234', deviceName: 'Pixel', platform: 'ios' })),
    ).toBe('bad_request')
    expect(
      errorCode(parsePairRequest({ code: 'ABCD23O5', deviceName: 'Pixel', platform: 'ios' })),
    ).toBe('bad_request')
  })

  it('enforces deviceName and platform limits', () => {
    expect(errorCode(parsePairRequest({ code: 'ABCD2345', deviceName: '', platform: 'ios' }))).toBe(
      'bad_request',
    )
    expect(
      errorCode(
        parsePairRequest({
          code: 'ABCD2345',
          deviceName: 'x'.repeat(65),
          platform: 'ios',
        }),
      ),
    ).toBe('bad_request')
    expect(
      errorCode(parsePairRequest({ code: 'ABCD2345', deviceName: 'Pixel', platform: 'windows' })),
    ).toBe('bad_request')
    expect(
      errorCode(parsePairRequest({ code: 'ABCD2345', deviceName: 'Pixel', platform: 1 })),
    ).toBe('bad_request')
  })
})

describe('errors and close codes', () => {
  it('recognizes known error codes', () => {
    expect(isMobileErrorCode('unauthorized')).toBe(true)
    expect(isMobileErrorCode('protocol_mismatch')).toBe(true)
    expect(isMobileErrorCode('unsupported_by_agent')).toBe(true)
    expect(isMobileErrorCode('invalid_anchor')).toBe(true)
    expect(isMobileErrorCode('session_busy')).toBe(true)
    expect(isMobileErrorCode('nope')).toBe(false)
    expect(isMobileErrorCode(1)).toBe(false)
  })

  it('uses private WebSocket close codes', () => {
    expect(MOBILE_CLOSE_CODES).toStrictEqual({
      PROTOCOL_MISMATCH: 4400,
      UNAUTHORIZED: 4401,
      REVOKED: 4403,
      HELLO_TIMEOUT: 4408,
    })
  })
})
