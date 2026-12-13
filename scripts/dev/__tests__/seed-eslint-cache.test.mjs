/*---------------------------------------------------------------------------------------------
 *  Tests for scripts/dev/seed-eslint-cache.mjs. Run with `node --test`.
 *  覆盖：路径前缀重写（含 JSON 转义 / 正斜杠 / 大小写）、前缀边界（universe-editor vs
 *  universe-editor.worktrees）、缺失缓存播种、外部路径缓存重写、本地缓存不误改。
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkTempDir } from '../../lib/temp-root.mjs'
import { rewriteWorktreePaths, seedEslintCaches } from '../seed-eslint-cache.mjs'

function cacheText(paths) {
  return JSON.stringify(paths.map((p, i) => ({ [p]: String(i + 1) })))
}

/** JSON 文本里的路径是转义的（Windows 反斜杠会变成两个）。 */
const inCache = (p) => JSON.stringify(p).slice(1, -1)

function makePair() {
  const parent = mkTempDir('ue-seed-eslint-cache-')
  const primary = join(parent, 'universe-editor')
  const linked = join(parent, 'universe-editor.worktrees', 'task2')
  mkdirSync(primary, { recursive: true })
  mkdirSync(linked, { recursive: true })
  return { parent, primary, linked }
}

test('rewriteWorktreePaths: 重写 JSON 转义的反斜杠路径', () => {
  const { primary, linked } = makePair()
  const before = cacheText([join(primary, 'apps', 'editor', 'a.ts')])
  const { text, changed } = rewriteWorktreePaths(before, primary, linked)
  assert.equal(changed, true)
  assert.equal(text, cacheText([join(linked, 'apps', 'editor', 'a.ts')]))
})

test('rewriteWorktreePaths: 重写正斜杠路径', () => {
  const { primary, linked } = makePair()
  const before = cacheText([`${primary.replaceAll('\\', '/')}/apps/editor/a.ts`])
  const { text, changed } = rewriteWorktreePaths(before, primary, linked)
  assert.equal(changed, true)
  assert.equal(text, cacheText([`${linked.replaceAll('\\', '/')}/apps/editor/a.ts`]))
})

test('rewriteWorktreePaths: 不以裸字符串前缀匹配，兄弟 worktree 不被污染', () => {
  // primary 是 `…/universe-editor`，另一个 worktree 是 `…/universe-editor.worktrees/task1`。
  // 若用裸 substring 替换，task1 会变成 `…/universe-editor.worktrees/task2.worktrees/task1`。
  const { parent, primary, linked } = makePair()
  const sibling = join(parent, 'universe-editor.worktrees', 'task1')
  mkdirSync(sibling, { recursive: true })
  const siblingFile = join(sibling, 'apps', 'editor', 'b.ts')
  const before = cacheText([join(primary, 'apps', 'editor', 'a.ts'), siblingFile])
  const { text } = rewriteWorktreePaths(before, primary, linked)
  assert.ok(text.includes(JSON.stringify(siblingFile).slice(1, -1)))
  assert.ok(!text.includes('task2.worktrees'))
})

test('rewriteWorktreePaths: 无匹配时 changed=false', () => {
  const { primary, linked } = makePair()
  const before = cacheText([join(linked, 'apps', 'editor', 'a.ts')])
  const result = rewriteWorktreePaths(before, primary, linked)
  assert.equal(result.changed, false)
  assert.equal(result.text, before)
})

test('seedEslintCaches: 缺失的缓存从主 worktree 播种并重写路径', () => {
  const { primary, linked } = makePair()
  const rel = 'apps/editor'
  mkdirSync(join(primary, rel), { recursive: true })
  mkdirSync(join(linked, rel), { recursive: true })
  writeFileSync(
    join(primary, rel, '.eslintcache'),
    cacheText([join(primary, rel, 'src/a.ts'), join(primary, rel, 'src/b.ts')]),
  )

  const result = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    packageDirs: [rel],
    log: () => {},
  })
  assert.deepEqual(result, { seeded: [rel], rewritten: [] })
  const seeded = readFileSync(join(linked, rel, '.eslintcache'), 'utf8')
  assert.ok(seeded.includes(inCache(join(linked, rel, 'src/a.ts'))))
  assert.ok(!seeded.includes(inCache(join(primary, rel, 'src/a.ts'))))

  const second = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    packageDirs: [rel],
    log: () => {},
  })
  assert.deepEqual(second, { seeded: [], rewritten: [] })
})

test('seedEslintCaches: 已存在的外来缓存被重写', () => {
  const { primary, linked } = makePair()
  const rel = 'packages/platform'
  mkdirSync(join(primary, rel), { recursive: true })
  mkdirSync(join(linked, rel), { recursive: true })
  writeFileSync(join(primary, rel, '.eslintcache'), cacheText([join(primary, rel, 'src/x.ts')]))
  writeFileSync(join(linked, rel, '.eslintcache'), cacheText([join(primary, rel, 'src/x.ts')]))

  const result = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    packageDirs: [rel],
    log: () => {},
  })
  assert.deepEqual(result, { seeded: [], rewritten: [rel] })
  assert.ok(
    readFileSync(join(linked, rel, '.eslintcache'), 'utf8').includes(
      inCache(join(linked, rel, 'src/x.ts')),
    ),
  )
})

test('seedEslintCaches: 本地缓存（无主路径）保持原样', () => {
  const { primary, linked } = makePair()
  const rel = 'packages/workbench-ui'
  mkdirSync(join(primary, rel), { recursive: true })
  mkdirSync(join(linked, rel), { recursive: true })
  writeFileSync(join(primary, rel, '.eslintcache'), cacheText([join(primary, rel, 'src/x.ts')]))
  const local = cacheText([join(linked, rel, 'src/x.ts')])
  writeFileSync(join(linked, rel, '.eslintcache'), local)

  const result = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    packageDirs: [rel],
    log: () => {},
  })
  assert.deepEqual(result, { seeded: [], rewritten: [] })
  assert.equal(readFileSync(join(linked, rel, '.eslintcache'), 'utf8'), local)
})

test('seedEslintCaches: 缓存来自另一个 linked worktree 时也能重写', () => {
  const { parent, primary, linked } = makePair()
  const sibling = join(parent, 'universe-editor.worktrees', 'task1')
  mkdirSync(sibling, { recursive: true })
  const rel = 'apps/editor'
  mkdirSync(join(linked, rel), { recursive: true })
  // 主 worktree 无该包缓存；本 worktree 的缓存是旧 Turbo 从 task1 恢复的
  writeFileSync(join(linked, rel, '.eslintcache'), cacheText([join(sibling, rel, 'src/x.ts')]))

  const result = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    worktreeRoots: [primary, sibling],
    packageDirs: [rel],
    log: () => {},
  })
  assert.deepEqual(result, { seeded: [], rewritten: [rel] })
  assert.ok(
    readFileSync(join(linked, rel, '.eslintcache'), 'utf8').includes(
      inCache(join(linked, rel, 'src/x.ts')),
    ),
  )
})

test('seedEslintCaches: 主 worktree 没有缓存时跳过', () => {
  const { primary, linked } = makePair()
  const result = seedEslintCaches({
    root: linked,
    primaryRoot: primary,
    packageDirs: ['apps/editor'],
    log: () => {},
  })
  assert.deepEqual(result, { seeded: [], rewritten: [] })
  assert.equal(existsSync(join(linked, 'apps/editor/.eslintcache')), false)
})
