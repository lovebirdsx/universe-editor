import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { getResourceComparisonKey, normalizePlatform, URI } from '@universe-editor/platform'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'

const SOURCE = [
  'export function helper() {',
  '  return 1',
  '}',
  '',
  'export const local = helper()',
  '',
].join('\n')
const BASELINE = SOURCE.replace('return 1', 'return 0')
const UNSAVED = `// Unsaved comment\n\n${SOURCE}`
const CONSUMER = [
  'import { helper } from "./lib"',
  '',
  'export const first = helper()',
  'export const second = helper()',
  '',
].join('\n')

async function clickSymbol(
  page: Page,
  side: 'original' | 'modified',
  lineNumber: number,
  column: number,
): Promise<void> {
  const point = await page.waitForFunction(
    ({ side, lineNumber, column }) =>
      window.__E2E__!.getActiveDiffTextPoint(side, lineNumber, column),
    { side, lineNumber, column },
    { timeout: 10_000 },
  )
  const { x, y } = (await point.jsonValue())!
  await point.dispose()
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.down(modifier)
  try {
    await page.mouse.click(x, y)
  } finally {
    await page.keyboard.up(modifier)
  }
}

async function waitForTypescript(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.hasSymbolLocationProviders('typescript')), {
      timeout: 20_000,
    })
    .toBe(true)
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          window.__E2E__!.getStatusBarEntries().some(({ text }) => text === '$(bracket)'),
        ),
      { timeout: 30_000 },
    )
    .toBe(true)
}

test.use({
  workspaceSeeder: {
    seed(dir) {
      writeFileSync(join(dir, 'lib.ts'), SOURCE)
      writeFileSync(join(dir, 'main.ts'), CONSUMER)
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }))
    },
  },
})

test('Ctrl/Cmd+click navigates in a working-tree diff and peeks references @p1', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  await workbench.waitForRestored()

  // Leave enough room for the baseline pane instead of Monaco's narrow inline diff.
  if (await workbench.getContextKey<boolean>('sideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSidebarVisibility')
  }
  if (await workbench.getContextKey<boolean>('secondarySideBarVisible')) {
    await workbench.runCommand('workbench.action.toggleSecondarySidebarVisibility')
  }
  const sourcePath = launchWorkspace.file('lib.ts')
  const sourceResource = URI.file(sourcePath)
  const sourceUri = sourceResource.toString()
  const platform = normalizePlatform(process.platform)
  const sourceKey = getResourceComparisonKey(sourceResource, platform)
  const consumerKey = getResourceComparisonKey(URI.file(launchWorkspace.file('main.ts')), platform)
  const resourceKey = (uri: string | undefined) =>
    uri === undefined ? undefined : getResourceComparisonKey(URI.parse(uri), platform)
  await workbench.runCommand('_workbench.openDiff', {
    title: 'lib.ts',
    originalUri: sourceUri,
    original: BASELINE,
    modified: SOURCE,
    openableUri: sourceUri,
    liveModified: true,
    pinned: true,
  })

  await waitForTypescript(page)

  const diffUri = await workbench.getActiveEditorUri()
  expect(diffUri).toMatch(/^diff:/)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(SOURCE)
  expect(
    await page.evaluate((text) => window.__E2E__!.setActiveDiffModifiedText(text), UNSAVED),
  ).toBe(true)

  // Both positions have moved by two lines, so disk text cannot answer the click.
  await clickSymbol(page, 'modified', 7, 24)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified')), {
      timeout: 15_000,
    })
    .toEqual({ lineNumber: 3, column: 17 })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  expect(readFileSync(sourcePath, 'utf8')).toBe(SOURCE)

  // Wait for the native action's no-result announcement, not just the mouse-up.
  await clickSymbol(page, 'original', 5, 24)
  await expect(page.getByRole('alert').filter({ hasText: /^No results found$/ })).toHaveCount(1, {
    timeout: 10_000,
  })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)

  await clickSymbol(page, 'modified', 3, 19)
  const peekState = async () => {
    const state = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    if (!state) return state
    const { focusedUri, previewUri, ...position } = state
    return { ...position, focusedKey: resourceKey(focusedUri), previewKey: resourceKey(previewUri) }
  }
  await expect
    .poll(peekState, { timeout: 15_000 })
    .toMatchObject({ focusedKey: sourceKey, previewKey: sourceKey })
  const references = page.getByRole('tree', { name: 'References', exact: true })
  await references.getByRole('treeitem', { name: /symbols? in main\.ts,/ }).click()
  await references.getByRole('treeitem', { name: /in main\.ts on line 3 at column 22$/ }).click()
  await expect.poll(peekState, { timeout: 10_000 }).toMatchObject({
    focusedKey: consumerKey,
    focusedLine: 3,
    previewKey: consumerKey,
    previewLine: 3,
  })
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  expect(await page.evaluate(() => window.__E2E__!.isReferencePeekFocused())).toBe(true)

  await page.keyboard.press('Enter')
  await expect
    .poll(async () => resourceKey(await workbench.getActiveEditorUri()), { timeout: 10_000 })
    .toBe(consumerKey)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()))
    .toMatchObject({ startLineNumber: 3, startColumn: 22 })
})

test('Back and Forward restore both sides of a definition jump in the same diff @regression', async ({
  page,
  workbench,
  launchWorkspace,
}) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  await workbench.waitForRestored()

  const previousUri = URI.file(launchWorkspace.file('main.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'main.ts',
    originalUri: previousUri,
    original: '',
    modified: CONSUMER,
    pinned: true,
  })
  const previousDiff = await workbench.getActiveEditorUri()
  expect(previousDiff).toMatch(/^diff:/)

  const sourceUri = URI.file(launchWorkspace.file('lib.ts')).toString()
  await workbench.runCommand('_workbench.openDiff', {
    title: 'lib.ts',
    originalUri: sourceUri,
    original: BASELINE,
    modified: SOURCE,
    openableUri: sourceUri,
    liveModified: true,
    pinned: true,
  })
  const diffUri = await workbench.getActiveEditorUri()
  expect(diffUri).toMatch(/^diff:/)
  expect(diffUri).not.toBe(previousDiff)

  await waitForTypescript(page)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(SOURCE)
  expect(
    await page.evaluate((text) => window.__E2E__!.setActiveDiffModifiedText(text), UNSAVED),
  ).toBe(true)

  const cursor = () => page.evaluate(() => window.__E2E__!.getActiveDiffCursor('modified'))
  const origin = { lineNumber: 7, column: 24 }
  const definition = { lineNumber: 3, column: 17 }
  expect(await cursor()).not.toEqual(origin)
  await clickSymbol(page, 'modified', origin.lineNumber, origin.column)
  await expect.poll(cursor, { timeout: 15_000 }).toEqual(definition)

  await workbench.runCommand('workbench.action.goBack')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(origin)

  await workbench.runCommand('workbench.action.goForward')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(definition)

  // Leave the live Diff, then replay into its remounted modified pane.
  await workbench.runCommand('workbench.action.goBack')
  await workbench.runCommand('workbench.action.goBack')
  expect(await workbench.getActiveEditorUri()).toBe(previousDiff)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()?.modified))
    .toBe(CONSUMER)
  await workbench.runCommand('workbench.action.goForward')
  expect(await workbench.getActiveEditorUri()).toBe(diffUri)
  await expect.poll(cursor).toEqual(origin)
})
