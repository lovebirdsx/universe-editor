/*---------------------------------------------------------------------------------------------
 *  Editor follow-link click gestures.
 *
 *  Ctrl/Cmd+Click keeps monaco's in-place definition jump; Ctrl/Cmd+Alt+Click
 *  opens the target to the side; Ctrl/Cmd+Shift+Click opens it in a reusable
 *  auxiliary window. These drive the real tsserver so the gesture goes through
 *  Monaco's definition-link path, not just the workbench command layer.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'
import { auxWindows } from '../../pages/auxiliaryWindow.js'

const TRIGGER = process.platform === 'darwin' ? 'Meta' : 'Control'
type ClickModifier = 'Control' | 'Meta' | 'Alt' | 'Shift'

const LIB = [
  'export function helper() {', // 1
  '  return 42', // 2
  '}', // 3
  '',
].join('\n')

const USE = [
  "import { helper } from './lib'", // 1
  '', // 2
  'export const value = helper()', // 3
  '',
].join('\n')

const SAME = [
  'export function target() {', // 1
  '  return 1', // 2
  '}', // 3
  '', // 4
  'export function caller() {', // 5
  '  return target()', // 6
  '}', // 7
  '',
].join('\n')

const MULTI = [
  'interface Dup { a: string }',
  'interface Dup { b: number }',
  'declare const d: Dup',
  'export const x = d',
  '',
].join('\n')

const USE_LINE = 3
const USE_COL = USE.split('\n')[USE_LINE - 1]!.lastIndexOf('helper') + 1
const SAME_REF_LINE = 6
const SAME_REF_COL = SAME.split('\n')[SAME_REF_LINE - 1]!.lastIndexOf('target') + 1
const MULTI_LINE = 3
const MULTI_COL = MULTI.split('\n')[MULTI_LINE - 1]!.indexOf('Dup') + 1

async function openFile(
  page: Page,
  workbench: { getContextKey<T = unknown>(key: string): Promise<T> },
  fsPath: string,
  name: string,
): Promise<void> {
  await page.evaluate((path) => window.__E2E__!.openFileUri(path), fsPath)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
    .toContain(name)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20_000 })
    .toBe('typescript')
}

async function waitForDefinition(
  page: Page,
  lineNumber: number,
  column: number,
  minCount = 1,
): Promise<void> {
  const uri = (await page.evaluate(() => window.__E2E__!.getActiveEditorUri())) as string
  await expect
    .poll(
      () =>
        page.evaluate(([u, l, c]) => window.__E2E__!.getDefinition(u, l, c).then((r) => r.length), [
          uri,
          lineNumber,
          column,
        ] as const),
      { timeout: 30_000, intervals: [500, 1000, 1000, 2000] },
    )
    .toBeGreaterThanOrEqual(minCount)
}

async function clickText(
  page: Page,
  lineNumber: number,
  column: number,
  modifiers: readonly ClickModifier[],
): Promise<void> {
  const point = await page.waitForFunction(
    ([line, col]) => window.__E2E__!.getActiveEditorTextPoint(line, col),
    [lineNumber, column] as const,
    { timeout: 10_000 },
  )
  const { x, y } = (await point.jsonValue()) as { x: number; y: number }
  await point.dispose()
  for (const key of modifiers) await page.keyboard.down(key)
  try {
    await page.mouse.click(x, y)
  } finally {
    for (const key of [...modifiers].reverse()) await page.keyboard.up(key)
  }
}

test.describe('editor follow-link click targets', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'lib.ts'), LIB)
        writeFileSync(join(dir, 'use.ts'), USE)
        writeFileSync(join(dir, 'same.ts'), SAME)
        writeFileSync(join(dir, 'multi.ts'), MULTI)
        writeFileSync(join(dir, 'plain.ts'), 'export const plain = 1\n')
        writeFileSync(
          join(dir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
        )
      },
    },
  })

  test('Modifier clicks route definitions in place, to the side, and to an auxiliary window @p1', async ({
    electronApp,
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    const usePath = launchWorkspace.file('use.ts')
    await openFile(page, workbench, usePath, 'use.ts')
    await waitForDefinition(page, USE_LINE, USE_COL)

    await clickText(page, USE_LINE, USE_COL, [TRIGGER])
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('lib.ts')
    expect(await workbench.getEditorGroupCount()).toBe(1)

    await openFile(page, workbench, usePath, 'use.ts')
    const sourceGroup = await workbench.getActiveGroupId()
    await clickText(page, USE_LINE, USE_COL, [TRIGGER, 'Alt'])
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('lib.ts')
    expect(await workbench.getActiveGroupId()).not.toBe(sourceGroup)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber))
      .toBe(1)

    await openFile(page, workbench, usePath, 'use.ts')
    const windowsBefore = await auxWindows(page)
    const windowOpened = electronApp.waitForEvent('window')
    await clickText(page, USE_LINE, USE_COL, [TRIGGER, 'Shift'])
    const auxPage = await windowOpened
    await auxPage.waitForLoadState('domcontentloaded')
    await expect(auxPage.locator('[data-testid="part-editorArea"]')).toBeVisible()
    await expect.poll(async () => (await auxWindows(page)).length).toBe(windowsBefore.length + 1)
    const afterOpen = await auxWindows(page)
    const auxSnapshot = afterOpen.at(-1)!
    expect(
      auxSnapshot.groups.some((group) => group.editorUris?.some((uri) => uri.includes('lib.ts'))),
    ).toBe(true)

    // A second gesture reuses the live auxiliary window instead of stacking one.
    await openFile(page, workbench, usePath, 'use.ts')
    await clickText(page, USE_LINE, USE_COL, [TRIGGER, 'Shift'])
    await expect.poll(async () => (await auxWindows(page)).length).toBe(afterOpen.length)
  })

  test('Explicit destinations open a second view for a same-file definition @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await openFile(page, workbench, launchWorkspace.file('same.ts'), 'same.ts')
    await waitForDefinition(page, SAME_REF_LINE, SAME_REF_COL)

    const groups = await workbench.getEditorGroupCount()
    await clickText(page, SAME_REF_LINE, SAME_REF_COL, [TRIGGER, 'Alt'])
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(groups + 1)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('same.ts')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber))
      .toBe(1)
  })

  test('Multiple definitions peek waits for a choice before opening the target @p1', async ({
    electronApp,
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await openFile(page, workbench, launchWorkspace.file('multi.ts'), 'multi.ts')
    await waitForDefinition(page, MULTI_LINE, MULTI_COL)

    const windowsBefore = await auxWindows(page)
    const windowOpened = electronApp.waitForEvent('window')
    await clickText(page, MULTI_LINE, MULTI_COL, [TRIGGER, 'Shift'])
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.isReferencePeekFocused()), {
        timeout: 15_000,
      })
      .toBe(true)
    expect(await workbench.getEditorGroupCount()).toBe(1)
    expect((await auxWindows(page)).length).toBe(windowsBefore.length)

    await page.keyboard.press('Enter')
    const auxPage = await windowOpened
    await auxPage.waitForLoadState('domcontentloaded')
    await expect(auxPage.locator('[data-testid="part-editorArea"]')).toBeVisible()
    await expect.poll(async () => (await auxWindows(page)).length).toBe(windowsBefore.length + 1)
    expect(
      (await auxWindows(page))
        .at(-1)!
        .groups.some((group) => group.editorUris.some((uri) => uri.includes('multi.ts'))),
    ).toBe(true)
  })

  test('Alt+Enter opens the focused peek reference in an auxiliary window @p1', async ({
    electronApp,
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await openFile(page, workbench, launchWorkspace.file('multi.ts'), 'multi.ts')
    await waitForDefinition(page, MULTI_LINE, MULTI_COL)
    const windowsBefore = await auxWindows(page)
    const windowOpened = electronApp.waitForEvent('window')
    await clickText(page, MULTI_LINE, MULTI_COL, [TRIGGER])
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.isReferencePeekFocused()), {
        timeout: 15_000,
      })
      .toBe(true)
    expect((await auxWindows(page)).length).toBe(windowsBefore.length)

    await page.keyboard.press('Alt+Enter')
    const auxPage = await windowOpened
    await auxPage.waitForLoadState('domcontentloaded')
    await expect(auxPage.locator('[data-testid="part-editorArea"]')).toBeVisible()
    await expect.poll(async () => (await auxWindows(page)).length).toBe(windowsBefore.length + 1)
    expect(
      (await auxWindows(page))
        .at(-1)!
        .groups.some((group) => group.editorUris.some((uri) => uri.includes('multi.ts'))),
    ).toBe(true)
  })

  test('A modifier click on plain text leaves groups and windows untouched @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await openFile(page, workbench, launchWorkspace.file('plain.ts'), 'plain.ts')
    const groups = await workbench.getEditorGroupCount()
    const windows = (await auxWindows(page)).length
    await clickText(page, 1, 8, [TRIGGER, 'Alt'])
    await page.waitForTimeout(400)
    expect(await workbench.getEditorGroupCount()).toBe(groups)
    expect((await auxWindows(page)).length).toBe(windows)
  })
})
