/*---------------------------------------------------------------------------------------------
 *  scripts/lib/wslIme.mjs 单测：探测决策表、fcitx5 启动参数/环境与字体提示判定。
 *  全部依赖注入（findExecutable / isRunning / spawn / log），不触碰真实系统进程。
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  WSL_IME_DAEMON_ARGS,
  WSL_IME_ENV,
  detectWslIme,
  ensureWslIme,
  hasWslCjkFonts,
} from '../wslIme.mjs'

const WSL_ENV = { WSL_DISTRO_NAME: 'Ubuntu-24.04', WSL_INTEROP: '/run/WSL/1_interop' }
const hasFcitx = { findExecutable: () => '/usr/bin/fcitx5' }
const noFcitx = { findExecutable: () => null }

test('detectWslIme: 非 linux / 非 WSL / UNIVERSE_WSL_IME=0 均不启用', () => {
  for (const c of [
    { platform: 'win32', env: WSL_ENV, ...hasFcitx },
    { platform: 'linux', env: {}, ...hasFcitx },
    { platform: 'linux', env: { ...WSL_ENV, UNIVERSE_WSL_IME: '0' }, ...hasFcitx },
  ]) {
    const r = detectWslIme(c)
    assert.equal(r.active, false)
    assert.deepEqual(r.env, {})
  }
})

test('detectWslIme: WSL 但未装 fcitx5 → inactive 且标记 missing', () => {
  const r = detectWslIme({ platform: 'linux', env: WSL_ENV, ...noFcitx })
  assert.equal(r.active, false)
  assert.equal(r.missing, true)
  assert.match(r.reason, /fcitx5 not found/)
})

test('detectWslIme: WSL + fcitx5 → active 并给出 IM 环境变量', () => {
  const r = detectWslIme({ platform: 'linux', env: WSL_ENV, ...hasFcitx })
  assert.equal(r.active, true)
  assert.equal(r.exe, '/usr/bin/fcitx5')
  assert.deepEqual(r.env, WSL_IME_ENV)
})

test('ensureWslIme: 未装 fcitx5 时打印安装提示且不 spawn', () => {
  const logs = []
  let spawned = false
  const r = ensureWslIme({
    platform: 'linux',
    env: WSL_ENV,
    ...noFcitx,
    spawn: () => {
      spawned = true
      return { status: 0 }
    },
    log: (m) => logs.push(m),
  })
  assert.equal(r.active, false)
  assert.equal(spawned, false)
  assert.match(logs.join('\n'), /bootstrap\.sh/)
})

test('ensureWslIme: fcitx5 已在运行 → 不重复启动，仍返回 env', () => {
  let spawned = false
  const r = ensureWslIme({
    platform: 'linux',
    env: WSL_ENV,
    ...hasFcitx,
    isRunning: () => true,
    spawn: () => {
      spawned = true
      return { status: 0 }
    },
    log: () => {},
  })
  assert.equal(r.active, true)
  assert.equal(r.started, false)
  assert.deepEqual(r.env, WSL_IME_ENV)
  assert.equal(spawned, false)
})

test('ensureWslIme: 以 X11 模式启动 fcitx5（禁用 wayland/waylandim、去掉 WAYLAND_DISPLAY）', () => {
  const calls = []
  const logs = []
  const r = ensureWslIme({
    platform: 'linux',
    env: { ...WSL_ENV, WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
    ...hasFcitx,
    isRunning: () => false,
    spawn: (exe, args, opts) => {
      calls.push({ exe, args, opts })
      return { status: 0 }
    },
    log: (m) => logs.push(m),
  })
  assert.equal(r.active, true)
  assert.equal(r.started, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].exe, '/usr/bin/fcitx5')
  assert.deepEqual(calls[0].args, WSL_IME_DAEMON_ARGS)
  assert.deepEqual(calls[0].args, ['-d', '--disable=waylandim,wayland'])
  assert.equal(calls[0].opts.env.WAYLAND_DISPLAY, undefined)
  assert.equal(calls[0].opts.env.DISPLAY, ':0')
  for (const [key, value] of Object.entries(WSL_IME_ENV)) {
    assert.equal(calls[0].opts.env[key], value)
  }
  assert.match(logs.join('\n'), /X11/)
})

test('ensureWslIme: 启动失败 → 回退 inactive 且不阻断调用方', () => {
  const logs = []
  const r = ensureWslIme({
    platform: 'linux',
    env: WSL_ENV,
    ...hasFcitx,
    isRunning: () => false,
    spawn: () => ({ status: 1 }),
    log: (m) => logs.push(m),
  })
  assert.equal(r.active, false)
  assert.deepEqual(r.env, {})
  assert.match(logs.join('\n'), /启动失败/)
})

test('hasWslCjkFonts: 非 WSL 返回 null；WSL 按 fc-list 输出判定；命令失败不误报', () => {
  assert.equal(hasWslCjkFonts({ platform: 'linux', env: {} }), null)
  assert.equal(
    hasWslCjkFonts({
      platform: 'linux',
      env: WSL_ENV,
      spawn: () => ({ status: 0, stdout: 'Noto Sans CJK SC\n' }),
    }),
    true,
  )
  assert.equal(
    hasWslCjkFonts({
      platform: 'linux',
      env: WSL_ENV,
      spawn: () => ({ status: 0, stdout: '  \n' }),
    }),
    false,
  )
  assert.equal(
    hasWslCjkFonts({
      platform: 'linux',
      env: WSL_ENV,
      spawn: () => ({ status: 1, stdout: '' }),
    }),
    null,
  )
})
