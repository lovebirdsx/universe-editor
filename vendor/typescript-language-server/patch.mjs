import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const before =
  '    const actions = await this.codeActionsManager.provideCodeActions(document, params.range, params.context, token);'
const after = `    const version = document.version;
${before}
    // 等待诊断时文档可能已被撤销、关闭或重开，原 range 不再有效。
    if (token.isCancellationRequested || document.version !== version || this.tsClient.toOpenDocument(params.textDocument.uri) !== document) {
      this.logger.log('Discarding stale codeAction', document.uri, version, document.version, params.range);
      return [];
    }`

export function patchCodeAction(source) {
  if (source.split(after).length === 2) return source
  if (source.includes("'Discarding stale codeAction'")) {
    throw new Error('TSLS 已有不同版本补丁，请重新运行 npm ci')
  }
  if (source.split(before).length !== 2) {
    throw new Error('TSLS codeAction 补丁锚点不唯一或已变化，请检查上游实现')
  }
  return source.replace(before, after)
}

const workspaceSymbolAnchor = '      kind: toSymbolKind(item.kind),\n      name: item.name'
const workspaceSymbolAfter =
  '      kind: toSymbolKind(item.kind),\n      name: item.name,\n' +
  '      ...(item.containerName ? { containerName: item.containerName } : {})'

export function patchWorkspaceSymbol(source) {
  const start = source.indexOf('  async workspaceSymbol(params, token) {')
  const end = source.indexOf('  async foldingRanges(params, token) {', start)
  if (start < 0 || end < 0) {
    throw new Error('TSLS workspaceSymbol 补丁锚点不唯一或已变化，请检查上游实现')
  }
  const handler = source.slice(start, end)
  if (handler.includes(workspaceSymbolAfter)) return source
  // 别的补丁/上游已经在这个 handler 里写过 containerName：不叠加，要求重装。
  if (handler.includes('containerName')) {
    throw new Error('TSLS workspaceSymbol 已有不同版本补丁，请重新运行 npm ci')
  }
  if (handler.split(workspaceSymbolAnchor).length !== 2) {
    throw new Error('TSLS workspaceSymbol 补丁锚点不唯一或已变化，请检查上游实现')
  }
  return (
    source.slice(0, start) +
    handler.replace(workspaceSymbolAnchor, workspaceSymbolAfter) +
    source.slice(end)
  )
}

const declarationProjectRootCapabilityAnchor =
  '    const initializeResult = {\n      capabilities: {'
const declarationProjectRootCapabilityAfter =
  '    const initializeResult = {\n      capabilities: {\n' +
  '        experimental: { universeDeclarationProjectRoot: true },'
const declarationProjectRootAnchor = '      projectRootPath: this.getProjectRootPath(document.uri)'
const declarationProjectRootAfter =
  '      projectRootPath: textDocument.universeDeclarationProjectRoot === true && ' +
  '/\\.d\\.[cm]?ts$/i.test(filepath)\n' +
  '        ? path__default.dirname(filepath)\n' +
  '        : this.getProjectRootPath(document.uri)'

export function patchDeclarationProjectRoot(source) {
  const capabilityCount = source.split(declarationProjectRootCapabilityAfter).length - 1
  const openCount = source.split(declarationProjectRootAfter).length - 1
  if (capabilityCount > 1 || openCount > 1) {
    throw new Error('TSLS declarationProjectRoot 补丁重复，请重新运行 npm ci')
  }
  if (capabilityCount === 1 && openCount === 1) return source
  if (source.includes('universeDeclarationProjectRoot')) {
    throw new Error('TSLS declarationProjectRoot 补丁不完整或已有不同版本补丁，请重新运行 npm ci')
  }
  if (source.split(declarationProjectRootCapabilityAnchor).length !== 2) {
    throw new Error('TSLS declarationProjectRoot 补丁锚点不唯一或已变化，请检查上游实现')
  }
  if (source.split(declarationProjectRootAnchor).length !== 2) {
    throw new Error('TSLS declarationProjectRoot 补丁锚点不唯一或已变化，请检查上游实现')
  }
  return source
    .replace(declarationProjectRootCapabilityAnchor, declarationProjectRootCapabilityAfter)
    .replace(declarationProjectRootAnchor, declarationProjectRootAfter)
}

export function applyPatch() {
  const cli = new URL('./node_modules/typescript-language-server/lib/cli.mjs', import.meta.url)
  const source = readFileSync(cli, 'utf8')
  const withCodeAction = patchCodeAction(source)
  if (withCodeAction !== source) {
    console.log('[tsls-patch] 已添加 codeAction 文档版本守卫')
  }
  const withWorkspaceSymbol = patchWorkspaceSymbol(withCodeAction)
  if (withWorkspaceSymbol !== withCodeAction) {
    console.log('[tsls-patch] 已透传 workspaceSymbol 的 containerName')
  }
  const patched = patchDeclarationProjectRoot(withWorkspaceSymbol)
  if (patched !== withWorkspaceSymbol) {
    console.log('[tsls-patch] 已声明 declarationProjectRoot 能力并按参数收窄打开根')
  }
  if (patched !== source) writeFileSync(cli, patched)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) applyPatch()
