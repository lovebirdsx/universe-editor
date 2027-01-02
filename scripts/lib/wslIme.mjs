/*---------------------------------------------------------------------------------------------
 *  在 WSLg 下为 Electron 准备可用的中文输入法（fcitx5）。
 *
 *  背景：WSLg 的 Weston 会拒绝发行版客户端绑定 zwp_input_method_v1（microsoft/wslg#1552），
 *  任何 Linux 输入法都无法在 Wayland 下工作。可行路线是让 fcitx5 只走 X11/XWayland，
 *  Electron 也回退到 X11（见 wslElectronArgs.mjs 的 imeFallback），通过 GTK IM 模块
 *  （GTK_IM_MODULE=fcitx）与 D-Bus 接入。fcitx5 因此必须以 --disable=waylandim
 *  --disable=wayland 启动，否则 waylandim 尝试绑定 input-method 会直接崩溃退出。
 *
 *  没有装 fcitx5 时返回 inactive，不改变现有 Wayland 启动路径；UNIVERSE_WSL_IME=0 可关闭。
 *  字体检查（fc-list :lang=zh）只负责在缺中文字体时打印一行提示，不参与启动决策。
 *--------------------------------------------------------------------------------------------*/

import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, join } from 'node:path'

export const WSL_IME_ENV = {
  GTK_IM_MODULE: 'fcitx',
  QT_IM_MODULE: 'fcitx',
  XMODIFIERS: '@im=fcitx',
  SDL_IM_MODULE: 'fcitx',
}

// WSLg 的 Weston 不支持可用的 Wayland 输入法协议；两个 wayland 相关 addon 必须关掉。
export const WSL_IME_DAEMON_ARGS = ['-d', '--disable=waylandim,wayland']

function isWsl(env) {
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP)
}

function inactive(reason, extra = {}) {
  return { active: false, env: {}, reason, ...extra }
}

function defaultFindExecutable(name, env) {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // 继续找下一个 PATH 项
    }
  }
  return null
}

function isFcitx5Running() {
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (readFileSync(`/proc/${entry}/comm`, 'utf8').trim() === 'fcitx5') return true
    } catch {
      // 进程可能已退出
    }
  }
  return false
}

export function detectWslIme({
  platform = process.platform,
  env = process.env,
  findExecutable = (name, e) => defaultFindExecutable(name, e),
} = {}) {
  if (platform !== 'linux') return inactive('not linux')
  if (env.UNIVERSE_WSL_IME === '0') return inactive('UNIVERSE_WSL_IME=0')
  if (!isWsl(env)) return inactive('not WSL')
  const exe = findExecutable('fcitx5', env)
  if (!exe) return inactive('fcitx5 not found', { missing: true })
  return { active: true, exe, env: { ...WSL_IME_ENV }, reason: `fcitx5 (${exe})` }
}

/**
 * 探测并确保 fcitx5 在 X11 模式下运行。返回的对象带 env（需合并进 Electron 启动环境）
 * 与 active（决定 Electron 是否回退 X11）。
 */
export function ensureWslIme({
  platform = process.platform,
  env = process.env,
  findExecutable = (name, e) => defaultFindExecutable(name, e),
  isRunning = isFcitx5Running,
  spawn = spawnSync,
  log = (message) => console.log(message),
} = {}) {
  const detected = detectWslIme({ platform, env, findExecutable })
  if (!detected.active) {
    if (detected.missing) {
      log('WSL 未检测到 fcitx5：无法输入中文，运行 bash scripts/wsl/bootstrap.sh 安装字体与输入法')
    }
    return detected
  }
  if (isRunning()) return { ...detected, started: false }

  const daemonEnv = { ...env, ...detected.env }
  // fcitx5 只走 X11：清掉 Wayland 变量，避免任何组件误连 Weston 的 Wayland socket。
  delete daemonEnv.WAYLAND_DISPLAY
  const result = spawn(detected.exe, WSL_IME_DAEMON_ARGS, {
    stdio: 'ignore',
    env: daemonEnv,
    timeout: 3000,
  })
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? `exit ${result.status ?? 'signal'}`
    log(`fcitx5 启动失败（${detail}），继续以当前输入法环境启动`)
    return { ...detected, active: false, env: {}, reason: `fcitx5 failed to start: ${detail}` }
  }
  log('fcitx5 已启动（X11 模式，禁用 wayland/waylandim）')
  return { ...detected, started: true }
}

/** 仅 WSL：fc-list 是否一个中文字体都找不到。非 WSL / fc-list 不可用时返回 null（不误报）。 */
export function hasWslCjkFonts({
  platform = process.platform,
  env = process.env,
  spawn = spawnSync,
} = {}) {
  if (platform !== 'linux' || !isWsl(env)) return null
  const result = spawn('fc-list', [':lang=zh'], { env, encoding: 'utf8' })
  if (result.error || result.status !== 0) return null
  return (result.stdout ?? '').trim().length > 0
}
