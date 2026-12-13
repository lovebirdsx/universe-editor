#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  seed-eslint-cache.mjs — Copy .eslintcache from the primary worktree into a linked worktree.
 *
 *  ESLint keys its cache by absolute path, so a cache produced in another checkout misses
 *  every file. Turbo's shared worktree cache restores artifacts verbatim (including absolute
 *  paths), and lint used to archive .eslintcache: every cache hit replaced this worktree's
 *  cache with the primary's, so the next source edit re-linted the whole package (editor
 *  ~87s cold vs ~2s warm). Lint no longer caches .eslintcache; seed it once per linked
 *  worktree instead, rewriting the primary's path prefix to this checkout.
 *
 *  The rewrite only matches the root followed by a separator, so a primary root that is a
 *  string prefix of another worktree (…/universe-editor vs …/universe-editor.worktrees/x)
 *  cannot corrupt those paths.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const PACKAGE_GROUPS = ['apps', 'packages', 'extensions']
const CACHE_FILE = '.eslintcache'

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.error || r.status !== 0) return undefined
  return r.stdout
}

function samePath(a, b) {
  const normalize = (p) => {
    let resolved
    try {
      resolved = realpathSync(p)
    } catch {
      resolved = resolve(p)
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(a) === normalize(b)
}

/** Parse `git worktree list --porcelain`; the first entry is the primary checkout. */
export function listWorktrees({ cwd = repoRoot } = {}) {
  const out = git(['worktree', 'list', '--porcelain'], cwd)
  if (out === undefined) return []
  const entries = []
  let current
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length) }
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length)
    }
  }
  if (current) entries.push(current)
  return entries
}

/** Returns the primary worktree only when cwd lives in a linked worktree. */
export function primaryWorktree({ cwd = repoRoot } = {}) {
  const entries = listWorktrees({ cwd })
  const primary = entries[0]
  if (!primary || samePath(primary.path, cwd)) return undefined
  return primary
}

function jsonEscaped(value) {
  return JSON.stringify(value).slice(1, -1)
}

function replacePrefix(text, from, to) {
  // The cache is JSON, so Windows separators are escaped as `\\`. Match the root only when
  // followed by a separator; a bare substring replace would turn
  // `…/universe-editor.worktrees/x` into `…/universe-editor.worktrees/<to>.worktrees/x`.
  const nativeFrom = resolve(from)
  const nativeTo = resolve(to)
  const forwardFrom = nativeFrom.replaceAll('\\', '/')
  const forwardTo = nativeTo.replaceAll('\\', '/')

  const pairs = [
    [jsonEscaped(nativeFrom) + '\\\\', jsonEscaped(nativeTo) + '\\\\'],
    [jsonEscaped(forwardFrom) + '/', jsonEscaped(forwardTo) + '/'],
  ]
  if (process.platform === 'win32') {
    for (const [fromText, toText] of [...pairs]) {
      const lowerFrom = fromText[0].toLowerCase() + fromText.slice(1)
      if (lowerFrom === fromText) continue
      pairs.push([lowerFrom, toText[0].toLowerCase() + toText.slice(1)])
    }
  }

  let next = text
  let changed = false
  for (const [fromText, toText] of pairs) {
    if (!next.includes(fromText)) continue
    const replaced = next.split(fromText).join(toText)
    if (replaced !== next) {
      next = replaced
      changed = true
    }
  }
  return { text: next, changed }
}

/** Rewrites path prefixes in a cache file's raw JSON text. Exported for tests. */
export function rewriteWorktreePaths(text, fromRoot, toRoot) {
  return replacePrefix(text, fromRoot, toRoot)
}

export function discoverPackageDirs(root) {
  const dirs = []
  for (const group of PACKAGE_GROUPS) {
    const groupDir = join(root, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const rel = join(group, entry.name)
      if (existsSync(join(root, rel, 'package.json'))) dirs.push(rel)
    }
  }
  return dirs
}

/**
 * Copies missing caches from the primary worktree and rewrites caches left behind by a
 * previous Turbo restore from any worktree. Returns relative paths touched, for tests/logging.
 */
export function seedEslintCaches({
  root = repoRoot,
  primaryRoot,
  worktreeRoots,
  packageDirs = discoverPackageDirs(root),
  log = console.log,
} = {}) {
  const roots = new Set(
    (worktreeRoots ?? listWorktrees({ cwd: root }).map((w) => w.path)).filter(
      (p) => !samePath(p, root),
    ),
  )
  const primary = primaryRoot ?? primaryWorktree({ cwd: root })?.path
  if (primary && !samePath(primary, root)) roots.add(primary)
  if (roots.size === 0) return { seeded: [], rewritten: [] }

  const seeded = []
  const rewritten = []
  for (const rel of packageDirs) {
    const target = join(root, rel, CACHE_FILE)
    if (existsSync(target)) {
      let text = readFileSync(target, 'utf8')
      let changed = false
      for (const from of roots) {
        const result = rewriteWorktreePaths(text, from, root)
        text = result.text
        changed ||= result.changed
      }
      if (changed) {
        writeFileSync(target, text)
        rewritten.push(rel)
      }
      continue
    }
    if (!primary || samePath(primary, root)) continue
    const source = join(primary, rel, CACHE_FILE)
    if (!existsSync(source)) continue
    const result = rewriteWorktreePaths(readFileSync(source, 'utf8'), primary, root)
    writeFileSync(target, result.text)
    seeded.push(rel)
  }
  if (seeded.length > 0 || rewritten.length > 0) {
    log(
      `[seed-eslint-cache] seeded ${seeded.length}, rewrote ${rewritten.length} cache(s) from ${primary ?? 'other worktrees'}`,
    )
  }
  return { seeded, rewritten }
}

function main() {
  seedEslintCaches()
}

const invokedDirectly =
  process.argv[1] &&
  realpathSync(process.argv[1]).split(sep).join('/') ===
    fileURLToPath(import.meta.url)
      .split(sep)
      .join('/')

if (invokedDirectly) main()
