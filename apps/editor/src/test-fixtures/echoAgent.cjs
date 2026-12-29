#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Echo agent fixture — minimal ACP-compatible JSON-RPC server over stdio,
 *  intended for integration tests and E2E smoke runs.
 *
 *  Wire protocol: newline-delimited JSON-RPC 2.0.
 *  Supported requests from the editor:
 *    - initialize                        → responds with protocolVersion 1
 *    - session/new                       → responds with a fresh sessionId
 *    - session/load (ECHO_AGENT_LOAD_SESSION=1)
 *                                      → succeeds only for sessions that ran a
 *                                        prompt; empty sessions fail like they
 *                                        do on real agents (never persisted)
 *  ECHO_AGENT_CONFIG_OPTIONS=1: session/new advertises a set of select
 *  configOptions (model/mode/thought_level + 3 custom) and
 *  session/set_config_option applies a pick, answering with the updated bag —
 *  used by E2E to drive the config bar's overflow panel.
 *  ECHO_AGENT_COMMANDS=1: session/new follows up with
 *  `available_commands_update`, used by the phone slash-command E2E.
 *  ECHO_AGENT_SESSION_NEW_DELAY_MS=<ms> delays every session/new response —
 *  used by E2E to exercise the editor's optimistic "connecting" session row.
 *  ECHO_AGENT_FORK=1: initialize advertises `sessionCapabilities.fork`, and
 *  ECHO_AGENT_REWIND=1: initialize advertises the `universe-editor/capabilities`
 *  rewind block — both only light up the editor's fork/rewind entry points.
 *  ECHO_AGENT_FORK_RPC=1 / ECHO_AGENT_REWIND_RPC=1 additionally implement the
 *  `session/fork` and `universe-editor/rewind_session` RPCs against the fixture's
 *  in-memory prompt history (fork slices before `_meta.rewindTo`; rewind
 *  truncates and replays the surviving user turns). The flags are independent so
 *  negative-path specs keep the RPC-less default.
 *  ECHO_AGENT_TURN_END_GATE=<path>: 流式指令改等 <path> 出现再收尾（未设＝固定 500ms）。
 *  ECHO_AGENT_STREAM_CONTINUE_GATE=<path>: emit-subagent 发完首块再等 <path> 才继续。
 *  ECHO_AGENT_PID_FILE / ECHO_AGENT_ORPHAN_FILE / ECHO_AGENT_TREE_VIA_WRAPPER /
 *  ECHO_AGENT_EXIT_AFTER_MS：进程树夹具，见下方 spawn 块的注释。
 *    - session/prompt                    → emits two session/update chunks and
 *                                          a tool_call cycle, then resolves
 *                                          with stopReason='end_turn'
 *    - session/cancel (notification)     → resolves any in-flight prompt early
 *
 *  Prompt text directives:
 *    - emit-image:<count>x<kb>           → streams image chunks
 *    - emit-exec:<lines>                 → execute tool_call with <lines> output
 *    - emit-thought:<count>x<kb>[,fence] → streams a long thought message
 *    - emit-subagent:<count>x<kb>[,fence]
 *                                        → streams a long sub-agent message under
 *                                          a parent Task card
 *    - emit-subagent-mixed:<count>x<kb>  → same, with a child tool call interleaved
 *                                          at the halfway point
 *    - emit-explore-result:<fillers>     → Explore spawn card, filler messages, then
 *                                          the synthetic "Saved Explore result" card
 *                                          backed by a real markdown file in tmp
 *    - report-mcp-servers / report-cwd   → echoes session/new params
 *    - write-run-report                  → writes result.json + report.md into the
 *                                          prompt's「运行目录：」path (trigger E2E on
 *                                          local and remote hosts)
 *    - report-reply-image                → emits one ACP image block as the reply
 *    - report-markdown-image             → emits a data-URI markdown image
 *    - report-mermaid                    → emits a mermaid fence at line start
 *                                          (the phone renders it as a diagram)
 *    - report-heavy-session              → emits one ~145k markdown message with
 *                                          18 mermaid blocks (9 unique sources
 *                                          duplicated twice) for tab-switch perf
 *    - elicit-form                       → sends elicitation/create (form mode),
 *                                          echoes the user's response
 *    - elicit-url                        → sends elicitation/create (url mode),
 *                                          echoes the response, then emits
 *                                          elicitation/complete after accept
 *
 *  Unsupported methods return -32601 Method not found.
 *
 *  This file is committed as plain JS so vitest / integration tests can spawn
 *  it directly via `node apps/editor/src/test-fixtures/echoAgent.cjs` without
 *  a build step.
 *--------------------------------------------------------------------------------------------*/

'use strict'

const { spawn } = require('node:child_process')
const { existsSync, mkdirSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, join } = require('node:path')

let buffer = ''
let nextSessionId = 1
let nextExecId = 1
let nextSubagentId = 1
let nextClientRequestId = 1
const activeTurns = new Map() // sessionId -> { cancelled: boolean }
const pendingClientRequests = new Map() // id -> { resolve, reject } (agent->client requests)
const sessionMcpServers = new Map() // sessionId -> mcpServers array from session/new
const sessionCwds = new Map() // sessionId -> cwd from session/new
// sessionIds that have run at least one prompt. With ECHO_AGENT_LOAD_SESSION=1
// the fixture mirrors real agents: an empty session is never persisted, so
// session/load only succeeds for messaged sessions.
const messagedSessions = new Set()
const sessionPrompts = new Map() // sessionId -> [{ messageId, prompt }]
const loadSessionEnabled = process.env.ECHO_AGENT_LOAD_SESSION === '1'

// ECHO_AGENT_PID_FILE=<path>: write this agent's pid plus a freshly spawned grandchild's pid
// ("<agent> <grandchild>") — lets E2E assert the whole tree dies with its window / the editor.
// ECHO_AGENT_ORPHAN_FILE=<path>: spawn a grandchild through a short-lived PowerShell wrapper
// and write its pid — the wrapper exits immediately, leaving "ppid already gone" inside the
// editor's job for the orphan sweep. Only meaningful on Windows.
// ECHO_AGENT_TREE_VIA_WRAPPER=1: the ECHO_AGENT_PID_FILE grandchild also goes through that
// wrapper. Node puts its own children in a per-process job and reaps them on exit, so a plain
// `spawn` grandchild would die with the agent for reasons unrelated to the editor's job and
// hide a broken release-time reap. Wrapper children stay only in the editor's job.
// ECHO_AGENT_EXIT_AFTER_MS=<ms>: exit this agent once the pid file is written (P0 release reap).
const WRAPPER_SCRIPT = [
  '$psi = New-Object System.Diagnostics.ProcessStartInfo',
  `$psi.FileName = '${process.execPath.replace(/'/g, "''")}'`,
  `$psi.Arguments = '-e "setInterval(()=>{},1000)"'`,
  '$psi.UseShellExecute = $false',
  '$psi.CreateNoWindow = $true',
  '$p = [System.Diagnostics.Process]::Start($psi)',
  "Write-Output ('child=' + $p.Id)",
  // Keep the parent alive long enough for a spec to observe the child while the parent is
  // still there; it exits afterwards and the child becomes the dead-parent orphan.
  'Start-Sleep -Milliseconds 3000',
].join('; ')

function spawnThroughWrapper(onPid) {
  const wrapper = spawn('powershell.exe', ['-NoProfile', '-Command', WRAPPER_SCRIPT], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  })
  let buffer = ''
  let reported = false
  wrapper.stdout.on('data', (chunk) => {
    buffer += chunk
    if (reported) return
    const match = /child=(\d+)\r?\n/.exec(buffer)
    if (match) {
      reported = true
      onPid(Number(match[1]))
    }
  })
  return wrapper
}

const pidFile = process.env.ECHO_AGENT_PID_FILE
if (pidFile) {
  const exitAfterMs = Number(process.env.ECHO_AGENT_EXIT_AFTER_MS ?? 0)
  const onGrandchildPid = (grandchildPid) => {
    writeFileSync(pidFile, `${process.pid} ${grandchildPid}`, 'utf8')
    if (exitAfterMs > 0) setTimeout(() => process.exit(0), exitAfterMs)
  }
  if (process.env.ECHO_AGENT_TREE_VIA_WRAPPER === '1') {
    spawnThroughWrapper(onGrandchildPid)
  } else {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    onGrandchildPid(grandchild.pid)
  }
}

if (process.env.ECHO_AGENT_ORPHAN_FILE) {
  spawnThroughWrapper((orphanPid) => {
    writeFileSync(process.env.ECHO_AGENT_ORPHAN_FILE, String(orphanPid), 'utf8')
  })
}
const configOptionsEnabled = process.env.ECHO_AGENT_CONFIG_OPTIONS === '1'
// ECHO_AGENT_COMMANDS=1: session/new advertises slash commands for the phone
// autocomplete E2E (leading slash, mcp: prefix and an argument hint included).
const commandsEnabled = process.env.ECHO_AGENT_COMMANDS === '1'
const ECHO_AVAILABLE_COMMANDS = [
  { name: 'compact', description: 'Compact the conversation', input: { hint: 'instructions' } },
  { name: '/diff', description: 'Review the working tree' },
  { name: 'mcp:github:review', description: 'Review a pull request' },
]
const forkCapabilityEnabled = process.env.ECHO_AGENT_FORK === '1'
const rewindCapabilityEnabled = process.env.ECHO_AGENT_REWIND === '1'
const forkRpcEnabled = process.env.ECHO_AGENT_FORK_RPC === '1'
const rewindRpcEnabled = process.env.ECHO_AGENT_REWIND_RPC === '1'

// How long the streaming directives keep their turn open after the final chunk when no
// gate is set. A spec reads the renderer's live counters inside this window; the message
// seals when the turn ends, which resets the streaming state those counters describe.
const THOUGHT_HOLD_MS = 500

// turn-end gate（ECHO_AGENT_TURN_END_GATE）：流式指令改等放行文件出现，采样窗口由 spec 决定；
// 首块门（ECHO_AGENT_STREAM_CONTINUE_GATE）额外停在首块之后，让 spec 在流还短时点开卡片。
const TURN_END_GATE_PATH = process.env.ECHO_AGENT_TURN_END_GATE ?? ''
const STREAM_CONTINUE_GATE_PATH = process.env.ECHO_AGENT_STREAM_CONTINUE_GATE ?? ''
const TURN_END_GATE_TIMEOUT_MS = 60000
const TURN_END_GATE_POLL_MS = 10

// Pause between `emit-thought` chunk groups. Has to exceed not just the renderer's 16ms
// update batch but the time one render of the accumulated message takes (~50ms for a
// 300KB thought), or groups coalesce and the stream arrives as a couple of giant updates
// — the opposite of the many-small-renders shape the spec measures. Measured on a
// 300-chunk stream: 4ms gave 2 renders, 25ms gave 5, this gives 8.
const THOUGHT_YIELD_MS = 50

// Body of one streamed chunk, shared by `emit-thought` and both sub-agent
// directives so their text is identical by construction — a spec mirrors this one
// function instead of a loop per directive.
function subagentChunk(i, chunkSize, fenced) {
  const marker = 'L' + i + ' '
  if (fenced) {
    const head = i === 0 ? '```ts\n' : ''
    return head + marker + 'x'.repeat(chunkSize - head.length - marker.length - 1) + '\n'
  }
  const tail = i % 5 === 4 ? '\n\n' : '\n'
  return marker + 'a'.repeat(chunkSize - marker.length - tail.length) + tail
}

// Synthetic payload mirroring the shape of a long real session: few timeline
// rows, huge markdown bodies, and nine unique Mermaid sources each repeated
// twice (18 live diagrams) so switching tabs used to rebuild the whole tree.
const HEAVY_MERMAID_COUNT = 9
const HEAVY_SESSION_TARGET_CHARS = 145000

function heavyMermaidSource(index) {
  const lines = ['graph TD']
  for (let i = 0; i < 24; i++) {
    const from = `n${i}[Stage ${index}-${i}]`
    const to = `n${i + 1}[Stage ${index}-${i + 1}]`
    lines.push(`  ${from} --> ${to}`)
    if (i % 3 === 0 && i + 2 < 24) {
      lines.push(`  ${from} --> n${i + 2}[Stage ${index}-${i + 2}]`)
    }
  }
  return lines.join('\n')
}

function buildHeavySessionMarkdown() {
  const diagrams = []
  for (let i = 0; i < HEAVY_MERMAID_COUNT; i++) {
    diagrams.push('```mermaid\n' + heavyMermaidSource(i) + '\n```')
  }
  const parts = ['# Heavy session tab-switch fixture']
  let diagramCursor = 0
  while (parts.join('\n\n').length < HEAVY_SESSION_TARGET_CHARS) {
    const section = parts.length
    const items = []
    for (let i = 0; i < 8; i++) {
      items.push(
        `- item ${section}-${i}: \`sessionDoc.${section}_${i}\` keeps rendering state local ${'x'.repeat(90)}`,
      )
    }
    parts.push(`## Section ${section}`)
    parts.push(
      `Paragraph ${section} with \`inlineCode${section}\` and **bold** and a [link](https://example.com/${section}) ${'lorem ipsum dolor sit amet '.repeat(12)}`,
    )
    parts.push(items.join('\n'))
    if (diagramCursor < diagrams.length * 2) {
      parts.push(diagrams[diagramCursor % diagrams.length])
      diagramCursor++
    }
  }
  while (diagramCursor < diagrams.length * 2) {
    parts.push(diagrams[diagramCursor % diagrams.length])
    diagramCursor++
  }
  return parts.join('\n\n')
}

let cachedHeavySessionMarkdown = null

// Select options advertised on session/new when ECHO_AGENT_CONFIG_OPTIONS=1.
// The current values keep the bar's natural width between SIDEBAR_MIN (170px,
// guaranteed overflow) and a wide sidebar (everything inline); alternatives
// are deliberately long so an overflow-panel pick also renders long labels.
const ECHO_CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    category: 'model',
    currentValue: 'opus-4-6',
    options: [
      { value: 'opus-4-6', name: 'opus-4-6' },
      { value: 'opus-4-6-lts', name: 'claude-opus-4-6-longterm-support' },
    ],
  },
  {
    id: 'mode',
    name: 'Mode',
    type: 'select',
    category: 'mode',
    currentValue: 'plan',
    options: [
      { value: 'plan', name: 'plan' },
      { value: 'bypass', name: 'bypassPermissions (auto-approve everything)' },
      { value: 'bypassPermissions', name: 'bypassPermissions' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thought level',
    type: 'select',
    category: 'thought_level',
    currentValue: 'high',
    options: [
      { value: 'high', name: 'high' },
      { value: 'ultra', name: 'ultra deep reasoning (slowest)' },
    ],
  },
  {
    id: 'profile',
    name: 'Profile',
    type: 'select',
    category: 'profile',
    currentValue: 'mid',
    options: [
      { value: 'mid', name: 'mid' },
      { value: 'aggressive', name: 'aggressive optimization profile' },
    ],
  },
  {
    id: 'verbosity',
    name: 'Verbosity',
    type: 'select',
    category: 'verbosity',
    currentValue: 'fast',
    options: [
      { value: 'fast', name: 'fast' },
      { value: 'verbose', name: 'extremely verbose explanations' },
    ],
  },
  {
    id: 'style',
    name: 'Style',
    type: 'select',
    category: 'style',
    currentValue: 'safe',
    options: [
      { value: 'safe', name: 'safe' },
      { value: 'max', name: 'max creative' },
      { value: 'extreme', name: 'maximally creative exploration' },
    ],
  },
]

// sessionId -> Map(configId -> picked value), so session/set_config_option can
// answer with the updated bag (ECHO_AGENT_CONFIG_OPTIONS=1 only).
const sessionConfigOptionValues = new Map()

function buildConfigOptions(sessionId) {
  const overrides = sessionConfigOptionValues.get(sessionId)
  if (!overrides) return ECHO_CONFIG_OPTIONS
  return ECHO_CONFIG_OPTIONS.map((o) => {
    const v = overrides.get(o.id)
    return v === undefined || v === o.currentValue ? o : { ...o, currentValue: v }
  })
}

// 2×2 red PNG, tiled to fill the emit-image directive's requested payload.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWP8z8DwnwEImBigAAAfFwICgH3ifwAAAABJRU5ErkJggg=='

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

/** Agent->client request (e.g. elicitation/create): resolves with the client's result. */
function requestFromClient(method, params) {
  const id = 'agent-req-' + nextClientRequestId++
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

async function delay(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 等放行文件出现，返回 'released' | 'cancelled' | 'timeout'。 */
async function waitForRelease(path, turn) {
  const deadline = Date.now() + TURN_END_GATE_TIMEOUT_MS
  while (!turn.cancelled && !existsSync(path) && Date.now() < deadline) {
    await delay(TURN_END_GATE_POLL_MS)
  }
  if (existsSync(path)) return 'released'
  return turn.cancelled ? 'cancelled' : 'timeout'
}

/**
 * 收尾一次流式 turn：无 gate 时就是原来的固定 hold；超时写 stderr 并以 RPC error 结束
 * ——静默 end_turn 会把 spec 的采样窗口悄悄变回竞速状态。
 */
async function finishTurn(id, sessionId, turn) {
  if (TURN_END_GATE_PATH === '') {
    await delay(THOUGHT_HOLD_MS)
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }
  const outcome = await waitForRelease(TURN_END_GATE_PATH, turn)
  activeTurns.delete(sessionId)
  if (outcome === 'cancelled') return reply(id, { stopReason: 'cancelled' })
  if (outcome === 'timeout') {
    const message =
      'echoAgent: turn-end gate not released within ' +
      TURN_END_GATE_TIMEOUT_MS +
      'ms: ' +
      TURN_END_GATE_PATH
    process.stderr.write(message + '\n')
    return fail(id, -32603, message)
  }
  return reply(id, { stopReason: 'end_turn' })
}

/**
 * 首块门：发完首块先停下等放行文件（仅子代理渲染用例设置）。返回 false 表示请求已按
 * cancelled/error 收尾，调用方直接返回。
 */
async function holdAfterFirstChunk(id, sessionId, turn) {
  if (STREAM_CONTINUE_GATE_PATH === '') return true
  const outcome = await waitForRelease(STREAM_CONTINUE_GATE_PATH, turn)
  if (outcome === 'released') return true
  activeTurns.delete(sessionId)
  if (outcome === 'cancelled') {
    reply(id, { stopReason: 'cancelled' })
    return false
  }
  const message =
    'echoAgent: first-chunk gate not released within ' +
    TURN_END_GATE_TIMEOUT_MS +
    'ms: ' +
    STREAM_CONTINUE_GATE_PATH
  process.stderr.write(message + '\n')
  fail(id, -32603, message)
  return false
}

async function runPrompt(id, params) {
  const sessionId = params.sessionId
  messagedSessions.add(sessionId)
  const promptHistory = sessionPrompts.get(sessionId) ?? []
  promptHistory.push({ messageId: params._meta?.messageId, prompt: params.prompt ?? [] })
  sessionPrompts.set(sessionId, promptHistory)
  const userText = (params.prompt || [])
    .filter((b) => b && b.type === 'text')
    .map((b) => b.text)
    .join('')
  const turn = { cancelled: false }
  activeTurns.set(sessionId, turn)

  // 模拟 CLI：失败消息已接收，同 UUID 重试只会进入 idle，不执行新 turn。
  const retryDirective = /^retry-dedup:(\d+)$/.exec(userText)
  if (retryDirective) {
    const matching = promptHistory.filter((p) =>
      p.prompt.some((b) => b.type === 'text' && b.text === userText),
    )
    const duplicate = promptHistory
      .slice(0, -1)
      .some((p) => p.messageId === params._meta?.messageId)
    activeTurns.delete(sessionId)
    if (duplicate || matching.length <= Number(retryDirective[1])) {
      return send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: { errorKind: duplicate ? 'no_result' : 'server_error' },
        },
      })
    }
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'retry-dedup recovered' },
      },
    })
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "emit-image:<count>x<kb>" makes the agent stream <count>
  // image chunks of ~<kb> KB base64 each. This reproduces the resume path where
  // session/load replays stored images as full-base64 stdout lines — the case
  // that used to freeze the renderer via the protocol tracer.
  //
  // The payload tiles a real 2×2 PNG's base64 (never raw junk): a consumer that
  // copies the rendered image decodes the data-URI payload with nativeImage,
  // which yields an empty image for non-image bytes and would silently skip the
  // clipboard write. Real PNG bytes keep that path exercisable; the size still
  // scales with <kb> so the freeze repro is unchanged.
  const imageDirective = /^emit-image:(\d+)x(\d+)/.exec(userText)
  if (imageDirective) {
    const count = Number(imageDirective[1])
    const kb = Number(imageDirective[2])
    const targetLen = kb * 1024
    const data =
      targetLen <= PNG_BASE64.length
        ? PNG_BASE64.slice(0, targetLen)
        : PNG_BASE64.repeat(Math.ceil(targetLen / PNG_BASE64.length)).slice(0, targetLen)
    for (let i = 0; i < count; i++) {
      if (turn.cancelled) break
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'image', mimeType: 'image/png', data },
        },
      })
    }
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "emit-exec:<lines>" emits an `execute` tool_call whose output
  // is <lines> lines of text. Rendered via TerminalOutput, which mounts at full
  // height, then an async ResizeObserver clamps it to a fixed max-height — so the
  // row's measured height differs between fresh-mount and settled, and resets on
  // every virtualization remount. This is the shape that drives the scroll-jitter
  // limit cycle (plain text measures identically each mount and cannot).
  const execDirective = /^emit-exec:(\d+)/.exec(userText)
  if (execDirective) {
    const lines = Number(execDirective[1])
    const out = Array.from({ length: lines }, (_, k) => `output line ${k} ${'z'.repeat(60)}`).join(
      '\n',
    )
    // Unique id per turn: a fixed id makes every turn's tool_call collapse onto
    // the same timeline slot (the renderer keys by toolCallId), so N prompts
    // would show as one card.
    const execId = `exec-tool-${nextExecId++}`
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: execId,
        title: 'run command',
        kind: 'execute',
        status: 'in_progress',
      },
    })
    await delay(5)
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: execId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: out } }],
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "write-run-report" exercises the trigger output contract —
  // parse the rendered prompt's run directory (on the agent's own host) and
  // write the same result.json + report.md a real agent would produce.
  if (userText.includes('write-run-report')) {
    const runDirMatch = /运行目录[：:][ \t]*([^\r\n]+)/.exec(userText)
    let text
    if (!runDirMatch) {
      text = 'write-run-report: no run directory in prompt'
    } else {
      const runDir = runDirMatch[1].trim()
      mkdirSync(runDir, { recursive: true })
      writeFileSync(
        join(runDir, 'result.json'),
        JSON.stringify(
          {
            verdict: 'info',
            summary: 'E2E trigger run',
            reportPath: 'report.md',
          },
          null,
          2,
        ),
      )
      writeFileSync(join(runDir, 'report.md'), '# E2E trigger run report\n\nRemote trigger body.\n')
      text = 'write-run-report: ' + runDir
    }
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-mcp-servers" echoes back the mcpServers array this
  // session was created with, so E2E can assert what the editor forwarded on
  // session/new (e.g. one-shot env injections that never touch the persisted
  // acp.mcpServers setting).
  if (userText === 'report-mcp-servers') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(sessionMcpServers.get(sessionId) ?? []) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-cwd" echoes back the cwd this session was created
  // with, so E2E can assert deep-link working-directory routing end to end.
  if (userText === 'report-cwd') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: sessionCwds.get(sessionId) ?? '' },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  if (userText === 'approve-plan') {
    const result = await requestFromClient('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'echo-plan', title: 'Approve Plan', kind: 'switch_mode' },
      options: [
        {
          optionId: 'exit-plan-clear-auto',
          name: 'Yes, clear context (41% used) and use auto mode',
          kind: 'allow_always',
        },
        { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
        { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
        { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
        { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
      ],
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'approve-plan result: ' + JSON.stringify(result) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "approve-plan-codex" asks for plan approval the way the codex
  // fork does — a single approve option (implement_plan) plus a reject
  // (revise_plan), with none of Claude's exit-plan-* tiers. "-revise-only" drops
  // the approve option, which must fall back to a manual card. Both echo the
  // chosen optionId so a spec can assert what the client answered.
  if (userText === 'approve-plan-codex' || userText === 'approve-plan-codex-revise-only') {
    const codexPlanOptions = [
      { optionId: 'implement_plan', name: 'Yes, implement this plan', kind: 'allow_once' },
      {
        optionId: 'revise_plan',
        name: 'No, and tell Codex what to do differently',
        kind: 'reject_once',
      },
    ]
    const result = await requestFromClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'echo-plan-codex',
        title: 'Implement this plan?',
        kind: 'switch_mode',
      },
      options:
        userText === 'approve-plan-codex'
          ? codexPlanOptions
          : codexPlanOptions.filter((option) => option.optionId === 'revise_plan'),
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'approve-plan-codex result: ' + JSON.stringify(result) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "approve-shell" asks for a scoped shell approval the way the
  // Claude fork does for a command reading outside the workspace (allow_once →
  // allow-with-updates → reject). "approve-shell-danger" leads with the reject,
  // which is how the fork marks a CLI `defaultToNo` ask (its stable sort puts
  // every reject ahead of the approvals); "approve-shell-persistent-only" drops
  // the one-shot yes entirely. All echo the chosen optionId so a spec can assert
  // what the client answered.
  if (
    userText === 'approve-shell' ||
    userText === 'approve-shell-danger' ||
    userText === 'approve-shell-persistent-only'
  ) {
    const allowOptions = [
      { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      {
        optionId: 'allow-with-updates',
        name: 'Yes, and allow access to 05/ and 10/ commands',
        kind: 'allow_always',
      },
      { optionId: 'reject', name: 'No', kind: 'reject_once' },
    ]
    // "...-persistent-only" is the shape where the CLI can offer no one-shot yes
    // at all: the client must fall back to the card rather than take the durable
    // option (and never write a rule by itself).
    const options =
      userText === 'approve-shell-danger'
        ? [allowOptions[2], allowOptions[0], allowOptions[1]]
        : userText === 'approve-shell-persistent-only'
          ? [allowOptions[1], allowOptions[2]]
          : allowOptions
    const result = await requestFromClient('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'echo-shell', title: 'ls -la ~/.codex/sessions', kind: 'execute' },
      options,
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: userText + ' result: ' + JSON.stringify(result) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "approve-shell-once" asks for an unscoped shell approval the
  // way the Claude fork does when the CLI can offer no durable rule this time
  // (allow_once + reject only) and stamps the auto-approve marker on the tool
  // call. "...-nomarker" drops the whole `_meta` (an older fork, or an ask the
  // CLI wants a human to judge), "...-subagent" attributes the ask to a
  // sub-agent instead, which carries no marker, and "...-subagent-denied" is a
  // sub-agent ask the CLI explicitly marked as needing a human (the shape of a
  // suppressed always-allow rule: reject not leading). All echo the optionId.
  if (userText?.startsWith('approve-shell-once')) {
    const claudeCode =
      userText === 'approve-shell-once'
        ? { clientMayAutoApproveOnce: true }
        : userText === 'approve-shell-once-subagent'
          ? { parentToolUseId: 'echo-task' }
          : userText === 'approve-shell-once-subagent-denied'
            ? { parentToolUseId: 'echo-task', clientMayAutoApproveOnce: false }
            : {}
    const result = await requestFromClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'echo-shell',
        title: 'python3 - <<EOF',
        kind: 'execute',
        ...(Object.keys(claudeCode).length > 0 ? { _meta: { claudeCode } } : {}),
      },
      options: [
        { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
        { optionId: 'reject', name: 'No', kind: 'reject_once' },
      ],
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: userText + ' result: ' + JSON.stringify(result) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: plan-mode sub-agent web/MCP search permission asks, shaped
  // like the Claude fork's non-AIR requests — the raw tool name (MCP names not
  // folded) + parentToolUseId + the positive auto-approve marker on
  // toolCall._meta.claudeCode, with the tool's real kind (WebSearch/WebFetch are
  // `fetch`, the Brave MCP search is `other`). The editor may silently answer
  // allow-once for these; every variant drops one piece (parent, marker, a
  // truthful CLI denial, the user's ask rule, the decline-first order) or names
  // an untrusted MCP tool so the fail-closed branches stay exercised. All echo
  // the chosen optionId so a spec can assert what the client answered.
  const WEB_APPROVE_ASKS = {
    'approve-web-search': { toolName: 'WebSearch', kind: 'fetch' },
    'approve-web-fetch': { toolName: 'WebFetch', kind: 'fetch' },
    'approve-brave-search': {
      toolName: 'mcp__brave-search__brave_web_search',
      kind: 'other',
      twoOption: true,
    },
    'approve-web-main': { toolName: 'WebSearch', kind: 'fetch', noParent: true },
    'approve-web-nomarker': { toolName: 'WebSearch', kind: 'fetch', noMarker: true },
    'approve-web-denied': { toolName: 'WebSearch', kind: 'fetch', marker: false },
    'approve-web-ask': { toolName: 'WebSearch', kind: 'fetch', askRule: true },
    'approve-web-reject-first': { toolName: 'WebSearch', kind: 'fetch', rejectFirst: true },
    'approve-web-unknown-mcp': { toolName: 'mcp__other__search', kind: 'other', twoOption: true },
  }
  if (Object.prototype.hasOwnProperty.call(WEB_APPROVE_ASKS, userText)) {
    const spec = WEB_APPROVE_ASKS[userText]
    const claudeCode = {
      toolName: spec.toolName,
      ...(spec.noParent ? {} : { parentToolUseId: 'echo-task' }),
      ...(spec.noMarker ? {} : { clientMayAutoApproveOnce: spec.marker !== false }),
      ...(spec.askRule ? { matchedAskRule: true } : {}),
    }
    const options = spec.twoOption
      ? [
          { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
          { optionId: 'reject', name: 'No', kind: 'reject_once' },
        ]
      : [
          { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
          {
            optionId: 'allow-with-updates',
            name: 'Yes, and allow access to docs.example.com',
            kind: 'allow_always',
          },
          { optionId: 'reject', name: 'No', kind: 'reject_once' },
        ]
    if (spec.rejectFirst) options.unshift(options.pop())
    const result = await requestFromClient('session/request_permission', {
      sessionId,
      toolCall: {
        toolCallId: 'echo-web',
        title: 'Web search',
        kind: spec.kind,
        _meta: { claudeCode },
      },
      options,
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: userText + ' result: ' + JSON.stringify(result) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "elicit-form" asks the client a fixed form elicitation and
  // echoes the user's response (accept+content / decline / cancel).
  if (userText === 'elicit-form') {
    const echoText = (text) =>
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      })
    try {
      const result = await requestFromClient('elicitation/create', {
        sessionId,
        mode: 'form',
        message: 'Pick your settings',
        requestedSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', title: 'Name' },
            color: {
              type: 'string',
              title: 'Color',
              oneOf: [
                { const: 'red', title: 'Red' },
                { const: 'blue', title: 'Blue' },
              ],
            },
          },
          required: ['name'],
        },
      })
      echoText('elicit-form result: ' + JSON.stringify(result))
    } catch (err) {
      echoText('elicit-form error: ' + err.message)
    }
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "elicit-url" sends a url elicitation; after the user
  // accepts, the agent signals elicitation/complete like a real OAuth flow.
  if (userText === 'elicit-url') {
    const elicitationId = 'echo-elicit-' + nextExecId++
    const echoText = (text) =>
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      })
    try {
      const result = await requestFromClient('elicitation/create', {
        sessionId,
        mode: 'url',
        message: 'Authorize the echo agent',
        url: 'https://auth.example.test/flow?token=abc',
        elicitationId,
      })
      echoText('elicit-url result: ' + JSON.stringify(result))
      if (result && result.action === 'accept') {
        notify('elicitation/complete', { elicitationId })
      }
    } catch (err) {
      echoText('elicit-url error: ' + err.message)
    }
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "emit-thought:<count>x<kb>[,fence]" streams one long thought
  // message as <count> chunks of exactly <kb> KB each. This is the shape of the
  // 2026-09-12 renderer blow-up: thousands of thought chunks landing on a single
  // message, which the editor re-rendered in full every 16ms batch.
  //
  // The default form puts a blank line every 5th chunk, so the renderer's
  // incremental markdown parser has a safe split and the message seals as it
  // grows. `,fence` instead opens a code fence on the first chunk and never
  // closes it — no blank line is ever outside a fence, so nothing seals and the
  // whole message stays one growing tail. That is the case where every batch
  // re-tokenizes the entire fence.
  //
  // Every chunk carries an `L<i> ` marker so a spec can count the markers and
  // prove no content was dropped. The turn is held open after the last chunk — the
  // fixed hold, or ECHO_AGENT_TURN_END_GATE until the spec releases it — so a spec can
  // read the renderer's live counters before the message seals (sealing clears the
  // streaming state the counters describe).
  const thoughtDirective = /^emit-thought:(\d+)x(\d+)(,fence)?$/.exec(userText)
  if (thoughtDirective) {
    const count = Number(thoughtDirective[1])
    const chunkSize = Number(thoughtDirective[2]) * 1024
    const fenced = thoughtDirective[3] === ',fence'
    for (let i = 0; i < count; i++) {
      if (turn.cancelled) break
      const body = subagentChunk(i, chunkSize, fenced)
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: body },
        },
      })
      // Yield past the renderer's 16ms update batch so the stream lands as several
      // renders instead of folding into one. A yield shorter than that window does not
      // do it: with `delay(4)` a 300-chunk stream produced 2 renders on a fast machine
      // and 1 on a contended CI runner, where the spec asserting "more than one render
      // still parses each character about once" has nothing left to measure.
      if (i % 25 === 24) await delay(THOUGHT_YIELD_MS)
    }
    return finishTurn(id, sessionId, turn)
  }

  // Test directive: "emit-subagent:<count>x<kb>[,fence]" streams the same chunk storm
  // as `emit-thought`, but as a *sub-agent* message — chunks carrying
  // `_meta.claudeCode.parentToolUseId`, nested under a parent Task card.
  //
  // This is the path 0.14.4 left uncovered: a sub-agent message lives on its parent's
  // children list, not in `_messages`, so the top-level seal/flush machinery never
  // reached it and it kept the static, full-parse render path. The default form seals
  // as it grows; `,fence` stays one unsealed tail.
  const subagentDirective = /^emit-subagent:(\d+)x(\d+)(,fence)?$/.exec(userText)
  if (subagentDirective) {
    const count = Number(subagentDirective[1])
    const chunkSize = Number(subagentDirective[2]) * 1024
    const fenced = subagentDirective[3] === ',fence'
    const parentId = 'tcSub' + nextSubagentId++
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: parentId,
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
        _meta: { claudeCode: { subagent: true } },
      },
    })
    await delay(5)
    for (let i = 0; i < count; i++) {
      if (turn.cancelled) break
      // 首块之后停住（仅设了首块门时）；余下 chunk 保持原有 50ms 批节奏。
      if (i === 1 && !(await holdAfterFirstChunk(id, sessionId, turn))) return
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: subagentChunk(i, chunkSize, fenced) },
          _meta: { claudeCode: { parentToolUseId: parentId } },
        },
      })
      if (i % 25 === 24) await delay(THOUGHT_YIELD_MS)
    }
    return finishTurn(id, sessionId, turn)
  }

  // "emit-subagent-mixed:<count>x<kb>" streams a sub-agent message, interleaves a child
  // tool call at the halfway point, streams a second sub-agent message, and closes the
  // run with a second child tool call.
  //
  // A chunk merges only into a message that is still last under its parent, so an
  // appended tool call is the case a seal-on-append has to catch — miss it and the
  // message stays "growing" forever, re-parsing its tail and never highlighting its
  // fences again. Every tool call here interrupts a message, but only the **trailing**
  // one isolates that seal: the chunk after the halfway call would have re-sealed the
  // first message anyway on its way to opening a new one.
  const mixedDirective = /^emit-subagent-mixed:(\d+)x(\d+)$/.exec(userText)
  if (mixedDirective) {
    const count = Number(mixedDirective[1])
    const chunkSize = Number(mixedDirective[2]) * 1024
    const parentId = 'tcSub' + nextSubagentId++
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: parentId,
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
        _meta: { claudeCode: { subagent: true } },
      },
    })
    await delay(5)
    const half = Math.floor(count / 2)
    for (let i = 0; i < count; i++) {
      if (turn.cancelled) break
      if (i === half) {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: parentId + '-read',
            title: 'Read',
            kind: 'read',
            status: 'completed',
            _meta: { claudeCode: { parentToolUseId: parentId } },
          },
        })
        await delay(5)
      }
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: subagentChunk(i, chunkSize, false) },
          _meta: { claudeCode: { parentToolUseId: parentId } },
        },
      })
      if (i % 25 === 24) await delay(THOUGHT_YIELD_MS)
    }
    // Close the run with a tool call instead of more text. That is the shape the
    // append-time seal exists for: a chunk merges only into a message that is still
    // last under its parent, so this is the last moment anything can end the run —
    // and if the seal is missed, nothing else fires until the turn ends, which in a
    // real session can be minutes later. The interleaved call above cannot show it:
    // the chunk that follows re-seals the first message on its way to opening a new
    // one, so only this trailing call isolates the seal.
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: parentId + '-verify',
        title: 'Bash',
        kind: 'execute',
        status: 'completed',
        _meta: { claudeCode: { parentToolUseId: parentId } },
      },
    })
    return finishTurn(id, sessionId, turn)
  }

  // "emit-explore-result:<fillers>" reproduces the claude fork's Explore flow end
  // to end: an Agent/Task spawn card, enough unrelated messages to push the report
  // off screen, then the synthetic top-level result card the fork sends from its
  // SubagentStop hook — a real markdown file plus the `_universe/exploreResultOf`
  // back-link. The report lives in tmp so nothing writes into the user's workspace.
  const exploreDirective = /^emit-explore-result:(\d+)$/.exec(userText)
  if (exploreDirective) {
    const fillerCount = Number(exploreDirective[1])
    const parentId = 'tcSubExplore' + nextSubagentId++
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: parentId,
        title: 'Explore the repo',
        kind: 'think',
        status: 'in_progress',
        _meta: { claudeCode: { subagent: true, toolName: 'Agent' } },
      },
    })
    await delay(5)
    // Each filler is its own folded card rather than another text chunk: chunks
    // merge into one message and would not push the report off screen, which is
    // exactly the distance the back-link has to cover.
    for (let i = 0; i < fillerCount; i++) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `tcFiller-${parentId}-${i}`,
          title: `Read filler ${i + 1}`,
          kind: 'read',
          status: 'completed',
        },
      })
      await delay(5)
    }
    // The e2e harness overrides TEMP/TMP before spawning the agent, so tmpdir()
    // lands inside the per-run root the harness cleans up.
    const dir = join(tmpdir(), 'universe-editor-e2e-explore-results') // temp-root:allow
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `report-${process.pid}-${parentId}.md`)
    const report = '# Explore report\n\nA saved exploration result.\n'
    writeFileSync(filePath, report, 'utf8')
    const lines = report.split('\n')
    const toolResponse = {
      filePath,
      type: 'create',
      structuredPatch: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: lines.length,
          lines: lines.map((line) => `+${line}`),
        },
      ],
    }
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `explore-result-${parentId}`,
        title: `Saved Explore result: ${basename(filePath)}`,
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: filePath, oldText: null, newText: report }],
        _meta: {
          claudeCode: { toolName: 'Write', toolResponse },
          '_universe/exploreResultOf': parentId,
        },
      },
    })
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: parentId, status: 'completed' },
    })
    return finishTurn(id, sessionId, turn)
  }

  // Test directive: "report-prompt-blocks" echoes a metadata-only view of the
  // prompt blocks the editor forwarded (never raw image base64), so E2E can
  // assert phone attachments arrived as image/resource_link blocks.
  if (userText.startsWith('report-prompt-blocks')) {
    const blocks = (params.prompt || []).map((block) => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      if (block.type === 'image') {
        return {
          type: 'image',
          mimeType: block.mimeType,
          dataLength: typeof block.data === 'string' ? block.data.length : 0,
          mobileAttachment: block._meta?.mobileAttachment ?? null,
        }
      }
      if (block.type === 'resource_link') {
        return {
          type: 'resource_link',
          uri: block.uri,
          name: block.name,
          mimeType: block.mimeType,
          size: block.size,
          mobileAttachment: block._meta?.mobileAttachment ?? null,
        }
      }
      return { type: block.type }
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(blocks) },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-reply-image" emits one ACP image block (without
  // mobileAttachment meta) so E2E can assert agent images render and preview on
  // the phone through the session image endpoint.
  if (userText === 'report-reply-image') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: PNG_BASE64 },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-markdown-image" emits a data-URI markdown image so
  // E2E can assert inline images render and preview without a workspace read.
  if (userText === 'report-markdown-image') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `![demo](data:image/png;base64,${PNG_BASE64})` },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-heavy-session" emits a large markdown message with
  // 18 mermaid blocks so E2E can verify the session editor survives tab
  // switches without unmounting/rebuilding its DOM.
  if (userText === 'report-heavy-session') {
    if (cachedHeavySessionMarkdown === null)
      cachedHeavySessionMarkdown = buildHeavySessionMarkdown()
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: cachedHeavySessionMarkdown },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Test directive: "report-mermaid" emits a fenced diagram at line start so
  // the phone markdown renderer turns it into an SVG. The default echo path
  // prefixes "echo: ", which keeps the fence inline and unparseable.
  if (userText === 'report-mermaid') {
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '```mermaid\ngraph TD\n  A[Phone] --> B[PC]\n```' },
      },
    })
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'end_turn' })
  }

  // Emit two streaming chunks.
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'echo: ' },
    },
  })
  await delay(5)
  if (turn.cancelled) {
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'cancelled' })
  }
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: userText },
    },
  })

  // Emit a tool_call lifecycle (open + close).
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'echo-tool',
      title: 'echo',
      kind: 'other',
      status: 'in_progress',
    },
  })
  await delay(5)
  if (turn.cancelled) {
    activeTurns.delete(sessionId)
    return reply(id, { stopReason: 'cancelled' })
  }
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'echo-tool',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: userText } }],
    },
  })

  activeTurns.delete(sessionId)

  reply(id, { stopReason: 'end_turn' })
}

function anchorIndex(history, messageId) {
  if (typeof messageId !== 'string') return -1
  return history.findIndex((turn) => turn.messageId === messageId)
}

function replayUserTurns(sessionId, history) {
  for (const turn of history) {
    for (const content of turn.prompt) {
      notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content,
          ...(turn.messageId ? { messageId: turn.messageId } : {}),
        },
      })
    }
  }
}

/** `session/fork`: slice the in-memory prompt history before `_meta.rewindTo`. */
function forkSession(id, params) {
  if (!forkRpcEnabled) return fail(id, -32601, 'Method not found: session/fork')
  const history = sessionPrompts.get(params.sessionId) ?? []
  let kept = history
  const rewindTo = params._meta?.rewindTo
  if (rewindTo !== undefined) {
    const index = anchorIndex(history, rewindTo)
    // Like the real fork: an unresolvable anchor is refused, never a full copy.
    if (index < 0) return fail(id, -32602, 'fork anchor not found: ' + rewindTo)
    kept = history.slice(0, index)
  }
  const sessionId = 'echo-' + nextSessionId++
  sessionMcpServers.set(sessionId, params.mcpServers ?? [])
  sessionCwds.set(sessionId, params.cwd ?? '')
  if (kept.length > 0) {
    sessionPrompts.set(
      sessionId,
      kept.map((turn) => ({ ...turn })),
    )
    messagedSessions.add(sessionId)
  }
  return reply(id, { sessionId })
}

/** `universe-editor/rewind_session`: truncate before the anchor, then replay. */
function rewindSession(id, params) {
  if (!rewindRpcEnabled) {
    return fail(id, -32601, 'Method not found: universe-editor/rewind_session')
  }
  const sessionId = params.sessionId
  const history = sessionPrompts.get(sessionId) ?? []
  const index = anchorIndex(history, params.messageId)
  if (index < 0) return reply(id, { canRewind: false, error: 'rewind anchor not found' })
  if (params.dryRun === true) {
    return reply(id, {
      canRewind: true,
      filesChanged: ['src/a.ts'],
      insertions: 2,
      deletions: 1,
    })
  }
  sessionPrompts.set(sessionId, history.slice(0, index))
  replayUserTurns(sessionId, history.slice(0, index))
  return reply(id, {
    canRewind: true,
    filesChanged: ['src/a.ts'],
    insertions: 2,
    deletions: 1,
  })
}

function handle(msg) {
  // Response to an agent-initiated request (no method)?
  if (msg.method === undefined) {
    const p = pendingClientRequests.get(msg.id)
    if (p) {
      pendingClientRequests.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message))
      else p.resolve(msg.result)
    }
    return
  }
  // Notification?
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'session/cancel') {
      const t = activeTurns.get(msg.params?.sessionId)
      if (t) t.cancelled = true
    }
    return
  }
  // Request.
  switch (msg.method) {
    case 'initialize': {
      // Opt-in image capability via env so image-paste/drop E2E can exercise the
      // gated path; default stays capability-free for the other smoke specs.
      const promptCapabilities = process.env.ECHO_AGENT_IMAGE === '1' ? { image: true } : {}
      return reply(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities,
          ...(loadSessionEnabled ? { loadSession: true } : {}),
          ...(forkCapabilityEnabled ? { sessionCapabilities: { fork: {} } } : {}),
          ...(rewindCapabilityEnabled
            ? {
                _meta: {
                  'universe-editor/capabilities': {
                    rewind: { filesRolledBackByAgent: true },
                  },
                },
              }
            : {}),
        },
      })
    }
    case 'session/new': {
      const sessionId = 'echo-' + nextSessionId++
      sessionMcpServers.set(sessionId, msg.params?.mcpServers ?? [])
      sessionCwds.set(sessionId, msg.params?.cwd ?? '')
      if (configOptionsEnabled) sessionConfigOptionValues.set(sessionId, new Map())
      const result = configOptionsEnabled
        ? { sessionId, configOptions: buildConfigOptions(sessionId) }
        : { sessionId }
      if (commandsEnabled) {
        // Deliver after the session/new reply has been processed: the ACP client
        // registers the session there, and an update arriving in the same socket
        // chunk can otherwise be dropped before the session exists.
        setTimeout(() => {
          notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: ECHO_AVAILABLE_COMMANDS,
            },
          })
        }, 50)
      }
      const newDelayMs = Number(process.env.ECHO_AGENT_SESSION_NEW_DELAY_MS ?? 0)
      if (newDelayMs > 0) {
        setTimeout(() => reply(msg.id, result), newDelayMs)
        return
      }
      return reply(msg.id, result)
    }
    case 'session/set_config_option': {
      if (!configOptionsEnabled) {
        return fail(msg.id, -32601, 'Method not found: ' + msg.method)
      }
      const sessionId = msg.params?.sessionId
      const overrides = sessionConfigOptionValues.get(sessionId)
      if (!overrides) return fail(msg.id, -32602, 'session not found: ' + sessionId)
      if (typeof msg.params?.value === 'string')
        overrides.set(msg.params.configId, msg.params.value)
      return reply(msg.id, { configOptions: buildConfigOptions(sessionId) })
    }
    case 'session/load': {
      if (!loadSessionEnabled) {
        return fail(msg.id, -32601, 'Method not found: ' + msg.method)
      }
      const sessionId = msg.params?.sessionId
      // Real agents only persist a session once it has messages; loading an
      // empty session fails. The editor relies on this to discard ghost rows.
      if (!messagedSessions.has(sessionId)) {
        return fail(msg.id, -32602, 'session not found: ' + sessionId)
      }
      sessionMcpServers.set(sessionId, msg.params?.mcpServers ?? [])
      for (const turn of sessionPrompts.get(sessionId) ?? []) {
        for (const content of turn.prompt) {
          notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content,
              ...(turn.messageId ? { messageId: turn.messageId } : {}),
            },
          })
        }
      }
      return reply(msg.id, {})
    }
    case 'session/prompt':
      return void runPrompt(msg.id, msg.params || {})
    case 'session/fork':
      return forkSession(msg.id, msg.params || {})
    case 'universe-editor/rewind_session':
      return rewindSession(msg.id, msg.params || {})
    case 'universe-editor/subscription_usage': {
      if (process.env.ECHO_AGENT_ACCOUNT_USAGE !== '1') {
        return fail(msg.id, -32601, 'Method not found: ' + msg.method)
      }
      return reply(msg.id, {
        vendor: 'codex',
        supported: true,
        rateLimits: {
          primary: { usedPercent: 38, windowDurationMins: 300 },
          secondary: { usedPercent: 19, windowDurationMins: 10080 },
        },
      })
    }
    default:
      return fail(msg.id, -32601, 'Method not found: ' + msg.method)
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    try {
      const msg = JSON.parse(line)
      handle(msg)
    } catch (err) {
      process.stderr.write('echoAgent: bad json: ' + err.message + ' :: ' + line + '\n')
    }
  }
})

// ECHO_AGENT_IGNORE_STDIN_EOF=1: stay alive after the editor dies (a stand-in for an agent that
// does not honour stdin EOF), so only an OS-level mechanism can reap it.
if (process.env.ECHO_AGENT_IGNORE_STDIN_EOF === '1') {
  process.stdin.on('end', () => setInterval(() => {}, 1000))
} else {
  process.stdin.on('end', () => process.exit(0))
}
