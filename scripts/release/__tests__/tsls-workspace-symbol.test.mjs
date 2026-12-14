import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { patchWorkspaceSymbol } from '../../../vendor/typescript-language-server/patch.mjs'

const anchor = '      kind: toSymbolKind(item.kind),\n      name: item.name'
const patchedAnchor =
  '      kind: toSymbolKind(item.kind),\n      name: item.name,\n' +
  '      ...(item.containerName ? { containerName: item.containerName } : {})'

function handlerWith(body) {
  return [
    '  async workspaceSymbol(params, token) {',
    body,
    '  }',
    '  async foldingRanges(params, token) {',
    '  }',
  ].join('\n')
}

test('workspaceSymbol 补丁幂等，重复应用不重复插入', () => {
  const source = handlerWith(anchor)
  const patched = patchWorkspaceSymbol(source)
  assert.notEqual(patched, source)
  assert.ok(patched.includes(patchedAnchor))
  assert.equal(patchWorkspaceSymbol(patched), patched)
})

test('workspaceSymbol 上游锚点缺失或重复必须报错', () => {
  assert.throws(() => patchWorkspaceSymbol('upstream changed'), /补丁锚点/)
  assert.throws(() => patchWorkspaceSymbol(handlerWith(`${anchor}\n${anchor}`)), /补丁锚点/)
})

test('workspaceSymbol 只认 handler 内的锚点，不替换别处的同形代码', () => {
  const source = `${handlerWith('    return []')}\n${anchor}`
  assert.throws(() => patchWorkspaceSymbol(source), /补丁锚点/)
})

test('workspaceSymbol 已有不同版本补丁时要求重装', () => {
  const handler = [
    '  async workspaceSymbol(params, token) {',
    '    return response.body.map(item => ({',
    '      kind: toSymbolKind(item.kind),',
    '      name: item.name,',
    '      containerName: item.containerName',
    '    }))',
    '  }',
    '  async foldingRanges(params, token) {',
    '  }',
  ].join('\n')
  assert.throws(() => patchWorkspaceSymbol(handler), /已有不同版本补丁/)
})

const cli = new URL(
  '../../../vendor/typescript-language-server/node_modules/typescript-language-server/lib/cli.mjs',
  import.meta.url,
)

function loadWorkspaceSymbol(source) {
  const patched = patchWorkspaceSymbol(source)
  const start = patched.indexOf('  async workspaceSymbol(params, token) {')
  const end = patched.indexOf('  async foldingRanges(params, token) {', start)
  assert.ok(start >= 0 && end > start, 'TSLS workspaceSymbol 锚点已变化')
  return new Function(
    'CommandTypes',
    'Position',
    'toSymbolKind',
    `return ({${patched.slice(start, end)}}).workspaceSymbol`,
  )({ Navto: 'navto' }, { fromLocation: (location) => location }, () => 0)
}

test(
  'workspaceSymbol 把 navto 的 containerName 透传给 LSP 且不改查询串',
  { skip: !existsSync(cli) },
  async () => {
    const handler = loadWorkspaceSymbol(readFileSync(cli, 'utf8'))
    const calls = []
    const items = [
      {
        name: 'DispatchEvent',
        kind: 'method',
        file: '/workspace/a.ts',
        start: { line: 2, offset: 3 },
        end: { line: 2, offset: 16 },
        containerName: 'UiRenderServiceAdapter',
      },
      {
        name: 'topLevel',
        kind: 'function',
        file: '/workspace/a.ts',
        start: { line: 1, offset: 1 },
        end: { line: 1, offset: 9 },
      },
    ]
    const result = await handler.call(
      {
        tsClient: {
          lastFileOrDummy: () => '/workspace/a.ts',
          execute: async (command, args) => {
            calls.push({ command, args })
            return { type: 'response', body: items }
          },
          toResourceUri: (file) => `file://${file}`,
        },
      },
      { query: 'DispatchEvent' },
      {},
    )

    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'navto')
    assert.equal(calls[0].args.searchValue, 'DispatchEvent')
    assert.equal(result[0].containerName, 'UiRenderServiceAdapter')
    assert.equal(result[0].name, 'DispatchEvent')
    assert.equal('containerName' in result[1], false)
  },
)
