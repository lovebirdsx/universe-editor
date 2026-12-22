/*---------------------------------------------------------------------------------------------
 *  Markdown source document-link click targets.
 *
 *  Monaco's LinkDetector hands file links to the workbench through
 *  IOpenerService → ICodeEditorService.openCodeEditor. Ctrl+Alt+Click must
 *  open beside the source group, Ctrl+Shift+Click must open a reusable
 *  auxiliary window, and external http links must bypass editor targets.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreMarkdownApp.js'
import { auxWindows } from '../../pages/auxiliaryWindow.js'

const LINKS = [
  '[target](target.md#L2)', // 1
  '', // 2
  '[web](https://example.com)', // 3
  '',
].join('\n')

const TARGET = ['# Target', '', 'line 3', ''].join('\n')

const TARGET_LINE = 1
const TARGET_COL = 12
const WEB_LINE = 3
const WEB_COL = 10
const TRIGGER = process.platform === 'darwin' ? 'Meta' : 'Control'

type ClickModifier = 'Control' | 'Meta' | 'Alt' | 'Shift'

async function openFile(
  page: Page,
  workbench: { getContextKey<T = unknown>(key: string): Promise<T> },
  fsPath: string,
): Promise<string> {
  await page.evaluate((path) => window.__E2E__!.openFileUri(path), fsPath)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
    .toContain('links.md')
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 30_000 })
    .toBe('markdown')
  const uri = (await page.evaluate(() => window.__E2E__!.getActiveEditorUri())) as string
  await expect
    .poll(
      () =>
        page
          .evaluate((u) => window.__E2E__!.getMarkdownDocumentLinks(u), uri)
          .then((targets) => targets.some((target) => target.includes('target.md'))),
      { timeout: 30_000, intervals: [500, 1000, 2000] },
    )
    .toBe(true)
  return uri
}

async function waitForLinkDecoration(
  page: Page,
  uri: string,
  lineNumber: number,
  column: number,
): Promise<void> {
  await expect
    .poll(
      () =>
        page
          .evaluate((u) => window.__E2E__!.getEditorDecorations(u), uri)
          .then((decorations) =>
            decorations.some(
              (d) =>
                d.startLineNumber <= lineNumber &&
                d.endLineNumber >= lineNumber &&
                d.startColumn <= column &&
                d.endColumn >= column &&
                d.description?.includes('Follow') === true,
            ),
          ),
      { timeout: 30_000, intervals: [250, 500, 1000] },
    )
    .toBe(true)
}

async function clickLink(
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

test.describe('markdown document-link click targets', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'links.md'), LINKS)
        writeFileSync(join(dir, 'target.md'), TARGET)
      },
    },
  })

  test('Document links honor side and auxiliary targets while external links stay external @p1', async ({
    electronApp,
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    const linksPath = launchWorkspace.file('links.md')
    let linksUri = await openFile(page, workbench, linksPath)
    await waitForLinkDecoration(page, linksUri, TARGET_LINE, TARGET_COL)

    await clickLink(page, TARGET_LINE, TARGET_COL, [TRIGGER, 'Alt'])
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('target.md')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber))
      .toBe(2)

    linksUri = await openFile(page, workbench, linksPath)
    await waitForLinkDecoration(page, linksUri, WEB_LINE, WEB_COL)
    await page.evaluate(() => {
      const state = globalThis as unknown as {
        __originalWindowOpen?: typeof window.open
        __openedUrls?: string[]
      }
      state.__originalWindowOpen = window.open
      state.__openedUrls = []
      window.open = ((url?: string | URL) => {
        state.__openedUrls!.push(String(url))
        return null
      }) as typeof window.open
    })
    const windowsBeforeExternal = await auxWindows(page)
    try {
      await clickLink(page, WEB_LINE, WEB_COL, [TRIGGER, 'Shift'])
      await expect
        .poll(() =>
          page.evaluate(
            () => (globalThis as unknown as { __openedUrls?: string[] }).__openedUrls ?? [],
          ),
        )
        .toContainEqual(expect.stringContaining('example.com'))
      expect((await auxWindows(page)).length).toBe(windowsBeforeExternal.length)
      expect(await workbench.getEditorGroupCount()).toBe(2)
    } finally {
      await page.evaluate(() => {
        const state = globalThis as unknown as { __originalWindowOpen?: typeof window.open }
        if (state.__originalWindowOpen) window.open = state.__originalWindowOpen
      })
    }

    linksUri = await openFile(page, workbench, linksPath)
    await waitForLinkDecoration(page, linksUri, TARGET_LINE, TARGET_COL)
    const windowsBeforeAux = await auxWindows(page)
    const windowOpened = electronApp.waitForEvent('window')
    await clickLink(page, TARGET_LINE, TARGET_COL, [TRIGGER, 'Shift'])
    const auxPage = await windowOpened
    await auxPage.waitForLoadState('domcontentloaded')
    await expect(auxPage.locator('[data-testid="part-editorArea"]')).toBeVisible()
    await expect.poll(async () => (await auxWindows(page)).length).toBe(windowsBeforeAux.length + 1)
    expect(
      (await auxWindows(page))
        .at(-1)!
        .groups.some((group) => group.editorUris.some((uri) => uri.includes('target.md'))),
    ).toBe(true)
  })

  test('multiCursorModifier=ctrlCmd remaps document-link click gestures @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    const linksPath = launchWorkspace.file('links.md')
    const linksUri = await openFile(page, workbench, linksPath)
    await waitForLinkDecoration(page, linksUri, TARGET_LINE, TARGET_COL)
    await page.evaluate(() =>
      window.__E2E__!.updateConfigValue('editor.multiCursorModifier', 'ctrlCmd'),
    )
    await expect
      .poll(() =>
        page.evaluate(() => window.__E2E__!.getConfigurationValue('editor.multiCursorModifier')),
      )
      .toBe('ctrlCmd')

    const sideModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await clickLink(page, TARGET_LINE, TARGET_COL, ['Alt', sideModifier])
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('target.md')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber))
      .toBe(2)
  })
})
