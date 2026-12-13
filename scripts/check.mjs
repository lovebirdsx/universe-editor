#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  check.mjs — run the independent repository guards concurrently.
 *
 *  `pnpm check` used to spawn ~10 pnpm processes serially: every `pnpm run` pays startup,
 *  and the two heavier guards (test:scripts ~4s, sensitive:check ~2.6s) add up even when
 *  all task caches hit (~12s before Turbo starts). These guards only read the tree, so fan
 *  them out in one process and skip the nested pnpm startups. `test-changed --check` runs
 *  last because it mutates Turbo/ESLint caches and depends on a clean static result.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const STATIC_CHECKS = [
  { name: 'docs:check', script: 'scripts/check-doc-links.mjs', args: [] },
  { name: 'sensitive:check', script: 'scripts/check-sensitive-strings.mjs', args: ['--check'] },
  {
    name: 'skills:policy:check',
    script: 'scripts/sync-codex-skill-policy.mjs',
    args: ['--check'],
  },
  { name: 'skills:lint', script: 'scripts/lint-skills.mjs', args: [] },
  { name: 'knowledge:check', script: 'scripts/check-knowledge-links.mjs', args: ['--check'] },
  { name: 'claude-md:check', script: 'scripts/check-claude-md-size.mjs', args: ['--check'] },
  {
    name: 'builtin-engines:check',
    script: 'scripts/check-builtin-extensions-engines.mjs',
    args: [],
  },
  { name: 'temp-root:check', script: 'scripts/check-temp-root.mjs', args: ['--check'] },
  { name: 'primitives-deps:check', script: 'scripts/check-primitives-deps.mjs', args: ['--check'] },
  {
    name: 'release:notes:check',
    script: 'scripts/release/release-notes/compile.mjs',
    args: ['--check'],
  },
  { name: 'test:scripts', testGlob: 'scripts/**/__tests__/**/*.test.mjs' },
]

export function commandFor(check) {
  if (check.testGlob) return { args: ['--test', check.testGlob] }
  return { args: [check.script, ...(check.args ?? [])] }
}

/** Run checks concurrently; resolves to [{ name, code }] (code -1 on spawn error). */
export function runChecks({ checks = STATIC_CHECKS, cwd = repoRoot, spawnImpl = spawn } = {}) {
  return Promise.all(
    checks.map(
      (check) =>
        new Promise((resolveResult) => {
          const { args } = commandFor(check)
          let settled = false
          const settle = (code) => {
            if (settled) return
            settled = true
            resolveResult({ name: check.name, code })
          }
          const child = spawnImpl(process.execPath, args, { cwd, stdio: 'inherit' })
          child.on('error', (err) => {
            console.error(`[check] ${check.name} failed to start: ${String(err)}`)
            settle(-1)
          })
          child.on('close', (code) => settle(code ?? -1))
        }),
    ),
  )
}

function runNodeScript(script, args) {
  return new Promise((resolveCode) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
    child.on('error', () => resolveCode(-1))
    child.on('close', (code) => resolveCode(code ?? -1))
  })
}

async function main() {
  // WSL clock normalization must happen before any tsgo/check runs.
  const freshCode = await runNodeScript('scripts/dev/ensure-fresh-mtimes.mjs', [])
  if (freshCode !== 0) process.exit(freshCode)

  const results = await runChecks()
  const failed = results.filter((r) => r.code !== 0)
  if (failed.length > 0) {
    for (const r of failed) console.error(`✖ ${r.name} (exit ${r.code})`)
    process.exit(1)
  }

  const checkCode = await runNodeScript('scripts/test-changed.mjs', ['--check'])
  process.exit(checkCode)
}

function assertKnownChecks() {
  for (const check of STATIC_CHECKS) {
    if (!check.testGlob && !existsSync(join(repoRoot, check.script))) {
      throw new Error(`[check] missing script: ${check.script}`)
    }
  }
}

const invokedDirectly =
  process.argv[1] &&
  realpathSync(process.argv[1]).split(sep).join('/') ===
    fileURLToPath(import.meta.url)
      .split(sep)
      .join('/')

if (invokedDirectly) {
  assertKnownChecks()
  main()
}
