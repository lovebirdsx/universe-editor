/*---------------------------------------------------------------------------------------------
 *  Tests for test-changed.mjs — --check classification (classifyCheck) and the
 *  plain `pnpm test:changed` planner (buildPlans). Run with `node --test`.
 *
 *  These guard the safety boundary of the fast path:
 *    1. OVER-scoping is cheap, UNDER-scoping is a false green — anything vitest's
 *       static import graph cannot track (config alias stubs, cross-package dist
 *       imports, deleted sources, vitest/tsconfig/package.json changes) must set
 *       `packageLevel` and run package-level `turbo --affected` tests.
 *    2. Command construction: related files go through as forward-slash absolute
 *       paths (the integration config's root is integration/, relative paths are
 *       ambiguous), targeted files stay package-relative.
 *    3. A changed file may belong to several domains at once — editor's src feeds
 *       both the unit and the integration suites, and both must run.
 *    4. Empty change sets are a no-op (CI is the full-run safety net).
 *--------------------------------------------------------------------------------------------*/

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import {
  buildLeafSet,
  buildPlans,
  classifyCheck,
  classifyCheckWithBase,
  parseDiffNameStatus,
} from '../test-changed.mjs'

const PKGS = [
  {
    name: '@universe-editor/editor',
    root: 'apps/editor',
    deps: ['@universe-editor/platform', '@universe-editor/git'],
    hasTest: true,
  },
  { name: '@universe-editor/platform', root: 'packages/platform', deps: [], hasTest: true },
  {
    name: '@universe-editor/git',
    root: 'extensions/git',
    deps: ['@universe-editor/platform'],
    hasTest: true,
  },
  {
    name: '@universe-editor/perforce',
    root: 'extensions/perforce',
    deps: ['@universe-editor/platform'],
    hasTest: true,
  },
  { name: '@universe-editor/e2e-harness', root: 'packages/e2e-harness', deps: [], hasTest: false },
]
const LEAF = buildLeafSet(PKGS)
const exists = () => true

const changed = (...paths) => paths.map((p) => ({ path: p, deleted: false }))
const classify = (files) => classifyCheck(files, PKGS, LEAF, exists)

test('buildLeafSet: only packages nobody depends on are leaves', () => {
  assert.ok(LEAF.has('@universe-editor/editor'))
  assert.ok(LEAF.has('@universe-editor/perforce'))
  assert.ok(LEAF.has('@universe-editor/e2e-harness'))
  assert.ok(!LEAF.has('@universe-editor/platform'))
  assert.ok(!LEAF.has('@universe-editor/git'))
})

test('pure test-file change → targeted plan, package-relative paths', () => {
  const cls = classify(changed('apps/editor/src/renderer/services/__tests__/foo.test.ts'))
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.plans.length, 1)
  const [plan] = cls.plans
  assert.equal(plan.pkgName, '@universe-editor/editor')
  assert.equal(plan.label, 'unit targeted')
  assert.deepEqual(plan.args, [
    'exec',
    'vitest',
    'run',
    'src/renderer/services/__tests__/foo.test.ts',
  ])
  assert.deepEqual(cls.buildFilters, ['@universe-editor/editor...'])
})

test('editor src change → related plans for BOTH unit and integration domains', () => {
  const cls = classify(changed('apps/editor/src/renderer/services/explorer/explorerService.ts'))
  assert.equal(cls.mode, 'fast')
  const labels = cls.plans.map((p) => p.label).sort()
  assert.deepEqual(labels, ['integration related', 'unit related'])
  const unit = cls.plans.find((p) => p.label === 'unit related')
  assert.deepEqual(unit.args.slice(0, 5), [
    'exec',
    'vitest',
    'related',
    '--run',
    '--passWithNoTests',
  ])
  const file = unit.args[5]
  assert.ok(!file.includes('\\'), `expected forward slashes, got ${file}`)
  assert.ok(file.endsWith('apps/editor/src/renderer/services/explorer/explorerService.ts'))
  assert.ok(isAbsolute(file), `expected absolute path, got ${file}`)
  const integration = cls.plans.find((p) => p.label === 'integration related')
  assert.ok(integration.args.includes('--config'))
  assert.ok(integration.args.includes('integration/vitest.config.ts'))
  // vitest compiles src directly; only upstream dists are needed, not editor's own build
  assert.deepEqual(cls.buildFilters, ['@universe-editor/editor^...'])
})

test('non-.test helper under __tests__/ → related (statically imported by tests)', () => {
  const cls = classify(changed('apps/editor/src/renderer/services/__tests__/helpers.ts'))
  assert.equal(cls.mode, 'fast')
  assert.ok(cls.plans.some((p) => p.label === 'unit related'))
})

test('integration fixture change → integration related only', () => {
  const cls = classify(changed('apps/editor/integration/fixtures/createTestWorkbench.ts'))
  assert.equal(cls.mode, 'fast')
  assert.deepEqual(
    cls.plans.map((p) => p.label),
    ['integration related'],
  )
})

test('test-stubs change → package-level tests (injected via config resolve.alias)', () => {
  const cls = classify(changed('apps/editor/test-stubs/monaco-editor.ts'))
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.packageLevel, true)
})

test('config-level files → package-level tests, not a global full run', () => {
  for (const p of [
    'apps/editor/vitest.config.ts',
    'apps/editor/vitest.renderer-setup.ts',
    'apps/editor/package.json',
    'apps/editor/tsconfig.web.json',
    'apps/editor/integration/vitest.config.ts',
    'apps/editor/integration/tsconfig.json',
    'extensions/perforce/vitest.config.ts',
  ]) {
    const cls = classify(changed(p))
    assert.equal(cls.mode, 'fast', p)
    assert.equal(cls.packageLevel, true, p)
  }
})

test('non-leaf package source → package-level tests (downstream imports its dist)', () => {
  for (const p of ['packages/platform/src/base/event.ts', 'extensions/git/src/gitService.ts']) {
    const cls = classify(changed(p))
    assert.equal(cls.mode, 'fast', p)
    assert.equal(cls.packageLevel, true, p)
  }
})

test('leaf extension source → single-domain related with --passWithNoTests', () => {
  const cls = classify(changed('extensions/perforce/src/p4Service.ts'))
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.plans.length, 1)
  assert.equal(cls.plans[0].label, 'test related')
  assert.ok(cls.plans[0].args.includes('--passWithNoTests'))
  assert.deepEqual(cls.buildFilters, ['@universe-editor/perforce^...'])
})

test('global files → full', () => {
  for (const p of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'turbo.json']) {
    assert.equal(classify(changed(p)).mode, 'full', p)
  }
})

test('mixed leaf src + non-leaf src → package-level tests, not global full', () => {
  const cls = classify(
    changed('apps/editor/src/renderer/main.tsx', 'packages/platform/src/index.ts'),
  )
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.packageLevel, true)
})

test('e2e / bench / docs / non-test-package files → outside, no plans', () => {
  const cls = classify(
    changed(
      'apps/editor/e2e/specs/vim/foo.spec.ts',
      'apps/editor/bench/startup.bench.ts',
      'docs/user/getting-started.md',
      'packages/e2e-harness/src/playwrightConfig.ts',
    ),
  )
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.plans.length, 0)
  assert.equal(cls.outside.length, 4)
})

test('deleted source file → package-level tests (no import graph for a file that is gone)', () => {
  const cls = classifyCheck(
    [{ path: 'apps/editor/src/renderer/gone.ts', deleted: true }],
    PKGS,
    LEAF,
    () => false,
  )
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.packageLevel, true)
})

test('deleted test file → skipped, no plans', () => {
  const cls = classifyCheck(
    [{ path: 'apps/editor/src/renderer/__tests__/gone.test.ts', deleted: true }],
    PKGS,
    LEAF,
    () => false,
  )
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.plans.length, 0)
})

test('mixed targeted + related in one package → both plans, ^... build filter', () => {
  const cls = classify(
    changed(
      'apps/editor/src/renderer/services/foo.ts',
      'apps/editor/src/main/__tests__/bar.test.ts',
    ),
  )
  assert.equal(cls.mode, 'fast')
  const labels = cls.plans.map((p) => p.label).sort()
  assert.deepEqual(labels, ['integration related', 'unit related', 'unit targeted'])
  assert.deepEqual(cls.buildFilters, ['@universe-editor/editor^...'])
})

test('empty change set → none (CI is the full-run safety net)', () => {
  assert.equal(classify([]).mode, 'none')
})

test('parseDiffNameStatus: 已提交的删除不被丢弃，rename 取新路径', () => {
  assert.deepEqual(parseDiffNameStatus('M\0apps/editor/src/a.ts\0'), [
    { path: 'apps/editor/src/a.ts', deleted: false },
  ])
  assert.deepEqual(parseDiffNameStatus('D\0apps/editor/src/gone.ts\0'), [
    { path: 'apps/editor/src/gone.ts', deleted: true },
  ])
  assert.deepEqual(parseDiffNameStatus('R100\0apps/editor/src/old.ts\0apps/editor/src/new.ts\0'), [
    { path: 'apps/editor/src/new.ts', deleted: false },
  ])
  assert.deepEqual(parseDiffNameStatus(''), [])
})

test('classifyCheckWithBase: 无基线且无变更 → full（无法区分「没变」与「没比到」）', () => {
  assert.equal(classifyCheckWithBase([], undefined, PKGS, LEAF, exists).mode, 'full')
  assert.equal(classifyCheckWithBase([], 'main', PKGS, LEAF, exists).mode, 'none')
})

test('classifyCheckWithBase: 无基线但有未提交变更 → 按变更分类', () => {
  const cls = classifyCheckWithBase(
    changed('apps/editor/src/main/__tests__/bar.test.ts'),
    undefined,
    PKGS,
    LEAF,
    exists,
  )
  assert.equal(cls.mode, 'fast')
  assert.ok(cls.plans.some((p) => p.label === 'unit targeted'))
})

test('packageLevel 与无关包的 targeted plan 同时存在（两者都不能丢）', () => {
  const cls = classify(
    changed('packages/platform/src/index.ts', 'extensions/perforce/src/__tests__/p4.test.ts'),
  )
  assert.equal(cls.mode, 'fast')
  assert.equal(cls.packageLevel, true)
  assert.deepEqual(
    cls.plans.map((p) => p.pkgName),
    ['@universe-editor/perforce'],
  )
})

/* ---- buildPlans (the plain `pnpm test:changed` path, no --check) ---- */

const plansFor = (files) => buildPlans(files, PKGS, exists)

test('buildPlans: editor src change → BOTH unit and integration domains go full', () => {
  // Regression: a required DI param added to a renderer service broke the
  // integration scenarios while `test:changed` stayed green, because src only
  // triggered the unit domain. A file may match several domains' affects.
  const { plans } = plansFor(changed('apps/editor/src/renderer/services/explorer/foo.ts'))
  assert.equal(plans.length, 1)
  const domains = plans[0].domains
  assert.deepEqual(domains.map((d) => d.label).sort(), ['integration', 'unit'])
  assert.ok(
    domains.every((d) => d.full),
    'both domains must run in full',
  )
})

test('buildPlans: integration-only change leaves the unit domain idle', () => {
  const { plans } = plansFor(changed('apps/editor/integration/fixtures/explorerTree.ts'))
  assert.deepEqual(
    plans[0].domains.map((d) => d.label),
    ['integration'],
  )
})

test('buildPlans: editor pkg-level file → BOTH domains go full', () => {
  const { plans } = plansFor(changed('apps/editor/package.json'))
  assert.deepEqual(plans[0].domains.map((d) => d.label).sort(), ['integration', 'unit'])
})

test('buildPlans: editor test file → targeted only, no domain goes full', () => {
  const { plans } = plansFor(changed('apps/editor/src/main/__tests__/bar.test.ts'))
  const domains = plans[0].domains
  assert.deepEqual(
    domains.map((d) => d.label),
    ['unit'],
  )
  assert.equal(domains[0].full, false)
  assert.deepEqual(domains[0].targeted, ['src/main/__tests__/bar.test.ts'])
})
