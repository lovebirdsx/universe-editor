/** Localization stub for the TypeScript extension. Keys + English defaults
 *  establish the translation contract; ZH_CN provides the Chinese surface.
 *  Mirrors the git extension's `nls.ts`. */

const ZH_CN: Readonly<Record<string, string>> = {
  'ts.status.starting.tooltip': '正在启动 TypeScript 语言服务…（{server}）',
  'ts.status.error.tooltip': 'TypeScript 语言服务启动失败（{server}）',
  'ts.status.version': '版本',
  'ts.oom.notification': 'TypeScript 语言服务内存不足（上限 {limitMb} MB）。{hint}',
  'ts.oom.notification.native':
    'TypeScript 语言服务（tsgo）内存不足——请缩小工程/tsconfig 范围后重新启动。',
  'ts.oom.hint.raise':
    '可在设置中调大 "js/ts.tsserver.maxMemory"（最高约 {capMb} MB，内置 Electron 运行时会在该值钳制 V8 堆）。',
  'ts.oom.hint.atCap':
    '内置 Electron 运行时的 V8 堆上限约为 {capMb} MB，继续调大 "js/ts.tsserver.maxMemory" 不会生效——可改用 "js/ts.experimental.useTsgo"（Go 原生语言服务器）或缩小工程范围。',
  'ts.btn.openLog': '打开 TypeScript 日志',
  'ts.restart.progress': '正在重启 TypeScript 语言服务…',
  'ts.restart.failed': '重启 TypeScript 语言服务失败：{message}',
  'ts.fileReferences.unsupported':
    '查找文件引用需要 typescript-language-server；当前使用的是 tsgo，暂不支持该命令。',
  'ts.fileReferences.failed': '查找文件引用失败：{message}',
}

const useZhCn = (process.env.UNIVERSE_DISPLAY_LOCALE ?? '').toLowerCase().startsWith('zh')

export function localize(
  key: string,
  defaultMessage: string,
  vars?: Record<string, unknown>,
): string {
  const template = (useZhCn ? ZH_CN[key] : undefined) ?? defaultMessage
  if (!vars) return template
  return template.replace(/\{([^}]+)\}/g, (match, rawKey) => {
    const k = String(rawKey).trim()
    const v = vars[k]
    return v === undefined ? match : String(v)
  })
}
