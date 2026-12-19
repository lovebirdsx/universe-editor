import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { patchDeclarationProjectRoot } from '../../../vendor/typescript-language-server/patch.mjs'

const initializeAnchor = '    const initializeResult = {\n      capabilities: {'
const projectRootAnchor = '      projectRootPath: this.getProjectRootPath(document.uri)'

const INITIALIZE = `  initialize(params) {
    const initializeResult = {
      capabilities: {
        textDocumentSync: 2
      }
    };
    return initializeResult;
  }`

const OPEN = `  openTextDocument(textDocument) {
    const filepath = this.client.toTsFilePath(textDocument.uri);
    const document = { uri: textDocument.uri, filepath };
    this.client.executeWithoutWaitingForResponse(CommandTypes.Open, {
      file: filepath,
      fileContent: textDocument.text,
      scriptKindName: mode2ScriptKind(textDocument.languageId),
      projectRootPath: this.getProjectRootPath(document.uri)
    });
  }`

const fixture = ({ initialize = INITIALIZE, open = OPEN } = {}) =>
  ['class LspServer {', initialize, '}', 'class LspDocuments {', open, '}'].join('\n')

test('declarationProjectRoot 补丁幂等，重复应用不重复插入', () => {
  const source = fixture()
  assert.ok(source.includes(initializeAnchor))
  assert.ok(source.includes(projectRootAnchor))
  const patched = patchDeclarationProjectRoot(source)
  assert.notEqual(patched, source)
  assert.equal(patchDeclarationProjectRoot(patched), patched)
})

test('declarationProjectRoot 上游锚点缺失或重复必须报错', () => {
  assert.throws(() => patchDeclarationProjectRoot('upstream changed'), /补丁锚点/)
  assert.throws(() => patchDeclarationProjectRoot(fixture({ initialize: '' })), /补丁锚点/)
  assert.throws(() => patchDeclarationProjectRoot(fixture({ open: '' })), /补丁锚点/)
  assert.throws(
    () => patchDeclarationProjectRoot(fixture({ initialize: `${INITIALIZE}\n${INITIALIZE}` })),
    /补丁锚点/,
  )
  assert.throws(
    () => patchDeclarationProjectRoot(fixture({ open: `${OPEN}\n${OPEN}` })),
    /补丁锚点/,
  )
})

test('declarationProjectRoot 半打补丁或异版补丁必须报错', () => {
  const half = fixture().replace(
    '      capabilities: {\n',
    '      capabilities: {\n        experimental: { universeDeclarationProjectRoot: true },\n',
  )
  assert.throws(() => patchDeclarationProjectRoot(half), /已有不同版本补丁/)
  const conflict = half.replace(
    'universeDeclarationProjectRoot: true',
    'universeDeclarationProjectRoot: false',
  )
  assert.throws(() => patchDeclarationProjectRoot(conflict), /已有不同版本补丁/)
  const patched = patchDeclarationProjectRoot(fixture())
  const corrupted = `${patched}\n${patched.slice(patched.indexOf('class LspDocuments'))}`
  assert.throws(() => patchDeclarationProjectRoot(corrupted), /补丁重复/)
})

function loadPatched() {
  const patched = patchDeclarationProjectRoot(fixture())
  return new Function(
    'CommandTypes',
    'path__default',
    'mode2ScriptKind',
    `${patched}\nreturn { LspServer, LspDocuments }`,
  )({ Open: 'open' }, path, () => 'TS')
}

test('initialize 声明 experimental.universeDeclarationProjectRoot 能力', () => {
  const { LspServer } = loadPatched()
  const result = new LspServer().initialize({})
  assert.equal(result.capabilities.experimental.universeDeclarationProjectRoot, true)
})

function openProjectRoot(
  textDocument,
  filepath = '/workspace/packages/app/src/generated/api.d.ts',
) {
  const { LspDocuments } = loadPatched()
  const calls = []
  const docs = new LspDocuments()
  docs.client = {
    toTsFilePath: () => filepath,
    executeWithoutWaitingForResponse: (command, args) => calls.push({ command, args }),
  }
  docs.getProjectRootPath = () => '/workspace'
  docs.openTextDocument({
    uri: 'file:///workspace/packages/app/src/generated/api.d.ts',
    languageId: 'typescript',
    text: '',
    ...textDocument,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'open')
  return calls[0].args.projectRootPath
}

test('didOpen 仅在布尔标记且文件为声明文件时收窄到文件父目录', () => {
  const filepath = '/workspace/packages/app/src/generated/api.d.ts'
  for (const ext of ['d.ts', 'd.mts', 'd.cts']) {
    const decl = filepath.replace(/api\.d\.ts$/, `api.${ext}`)
    assert.equal(
      openProjectRoot({ universeDeclarationProjectRoot: true }, decl),
      path.dirname(filepath),
    )
  }
  for (const other of ['/workspace/main.ts', '/workspace/types/globals.d.tsx']) {
    assert.equal(openProjectRoot({ universeDeclarationProjectRoot: true }, other), '/workspace')
  }
})

test('didOpen 非 true 标记不接受任意目录，保持默认项目根', () => {
  for (const flag of [undefined, false, '/arbitrary/root']) {
    assert.equal(openProjectRoot({ universeDeclarationProjectRoot: flag }), '/workspace')
  }
  assert.equal(openProjectRoot({}), '/workspace')
})

const cli = new URL(
  '../../../vendor/typescript-language-server/node_modules/typescript-language-server/lib/cli.mjs',
  import.meta.url,
)

test('真实 TSLS 源可应用 declarationProjectRoot 补丁且幂等', { skip: !existsSync(cli) }, () => {
  const source = readFileSync(cli, 'utf8')
  const patched = patchDeclarationProjectRoot(source)
  assert.equal(patchDeclarationProjectRoot(patched), patched)
  assert.match(patched, /experimental:\s*\{\s*universeDeclarationProjectRoot:\s*true\s*\}/)
  assert.match(
    patched,
    /projectRootPath:\s*textDocument\.universeDeclarationProjectRoot\s*===\s*true/,
  )
  assert.match(patched, /path__default\.dirname\(filepath\)/)
})
