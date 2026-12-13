/*---------------------------------------------------------------------------------------------
 *  Tests for scripts/check.mjs. Run with `node --test`.
 *  覆盖：静态检查清单完整性、命令构造、并发启动、失败码与 spawn error 聚合。
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STATIC_CHECKS, commandFor, runChecks } from '../check.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('STATIC_CHECKS: 名称唯一且脚本文件都存在', () => {
  const names = STATIC_CHECKS.map((c) => c.name)
  assert.equal(new Set(names).size, names.length)
  for (const check of STATIC_CHECKS) {
    assert.ok(check.name, 'missing name')
    if (check.testGlob) {
      assert.equal(typeof check.testGlob, 'string')
      continue
    }
    assert.ok(check.script, `${check.name} missing script`)
    assert.ok(existsSync(join(repoRoot, check.script)), `${check.name} 脚本不存在: ${check.script}`)
  }
})

test('commandFor: 脚本检查与 node --test 两种形态', () => {
  assert.deepEqual(commandFor({ script: 'a.mjs', args: ['--check'] }), {
    args: ['a.mjs', '--check'],
  })
  assert.deepEqual(commandFor({ testGlob: 'scripts/**/*.test.mjs' }), {
    args: ['--test', 'scripts/**/*.test.mjs'],
  })
})

test('runChecks: 所有检查同时启动，返回各自 exit code', async () => {
  const started = []
  const spawnImpl = (_cmd, args) => {
    started.push(args)
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', args.includes('fail') ? 2 : 0))
    return child
  }
  const checks = [
    { name: 'ok', script: 'ok.mjs', args: [] },
    { name: 'bad', script: 'bad.mjs', args: ['fail'] },
  ]
  const pending = runChecks({ checks, spawnImpl })
  assert.equal(started.length, 2, 'spawnImpl should be called synchronously for both checks')
  const results = await pending
  assert.deepEqual(results, [
    { name: 'ok', code: 0 },
    { name: 'bad', code: 2 },
  ])
})

test('runChecks: spawn error 记为 -1', async () => {
  const spawnImpl = () => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('error', new Error('boom')))
    return child
  }
  const results = await runChecks({ checks: [{ name: 'broken', script: 'x.mjs' }], spawnImpl })
  assert.deepEqual(results, [{ name: 'broken', code: -1 }])
})
