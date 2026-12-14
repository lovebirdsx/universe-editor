/*---------------------------------------------------------------------------------------------
 *  Markdown inline-code symbol navigation (@p1).
 *
 *  Backticked identifier-shaped spans (`` `TargetSymbol` ``) resolve through
 *  every workspace symbol provider. The preview renders them as `a[href]`
 *  (so the shared link hints pick them up) and the markdown source editor gets
 *  a definition provider (F12 / Ctrl+Click). This spec drives the three user
 *  paths against a real tsserver: preview click, preview Ctrl+Click, `f` hint,
 *  and F12 in the source editor.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { LaunchWorkspace, WorkbenchPO } from '@universe-editor/e2e-harness'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'

const SYMBOL = 'TargetSymbol'
const DEF_LINE = 3
const DOC_SYMBOL_LINE = 3
const SYMBOL_COLUMN = 8
const QUALIFIED = 'UiRenderServiceAdapter.DispatchEvent'
const QUALIFIED_LINE = 8
const POLL = { timeout: 30_000, intervals: [250, 500, 1000, 2000] }

const DEFS = [
  'export const seed = 1',
  '',
  'export interface TargetSymbol {',
  '  value: number',
  '}',
  '',
  'export class UiRenderServiceAdapter {',
  '  DispatchEvent(): void {}',
  '}',
  '',
].join('\n')

const DOC = ['# Symbol Doc', '', `See \`${SYMBOL}\` for details.`, ''].join('\n')
const QUALIFIED_DOC = ['# Qualified Doc', '', `See \`${QUALIFIED}\` for details.`, ''].join('\n')

function defsIsActive(page: Page): Promise<boolean> {
  return page.evaluate(() => window.__E2E__!.getActiveEditorUri()?.endsWith('/defs.ts') ?? false)
}

test.use({
  workspaceSeeder: {
    seed(dir) {
      writeFileSync(join(dir, 'defs.ts'), DEFS)
      writeFileSync(join(dir, 'doc.md'), DOC)
      writeFileSync(join(dir, 'qualified.md'), QUALIFIED_DOC)
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
      )
    },
  },
})

/** Open defs.ts to activate tsserver, then a doc and its preview. */
async function openDocPreview(
  page: Page,
  workbench: WorkbenchPO,
  launchWorkspace: LaunchWorkspace,
  docName = 'doc.md',
): Promise<void> {
  await page.evaluate((p) => window.__E2E__!.openFileUri(p), launchWorkspace.file('defs.ts'))
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), POLL)
    .toBe('typescript')

  await page.evaluate((p) => window.__E2E__!.openFileUri(p), launchWorkspace.file(docName))
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), POLL)
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), POLL)
    .toBe('markdown.preview')
}

/** tsserver indexes asynchronously; wait until the symbol is actually found. */
async function waitForWorkspaceSymbol(page: Page): Promise<void> {
  await expect
    .poll(
      () => page.evaluate((query) => window.__E2E__!.queryMarkdownWorkspaceSymbols(query), SYMBOL),
      POLL,
    )
    .toContain(SYMBOL)
}

test.describe('@p1 markdown preview — inline-code symbol navigation', () => {
  // Spawns a real tsserver; cold start is slow on contended CI runners.
  test.slow()

  test('clicking a backticked symbol jumps to its definition', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await openDocPreview(page, workbench, launchWorkspace)
    await waitForWorkspaceSymbol(page)

    await page.locator('[data-testid="md-symbol"]').click()

    await expect.poll(() => defsIsActive(page), POLL).toBe(true)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1),
        POLL,
      )
      .toBe(DEF_LINE)
  })

  test('clicking a container-qualified backticked symbol jumps to the member', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await openDocPreview(page, workbench, launchWorkspace, 'qualified.md')
    // tsserver indexes asynchronously; wait until navto reports the leaf. The
    // probe returns names only — the container re-application is proven by the
    // cursor landing on the containing member's line below.
    await expect
      .poll(
        () =>
          page.evaluate(
            (query) => window.__E2E__!.queryMarkdownWorkspaceSymbols(query),
            'DispatchEvent',
          ),
        POLL,
      )
      .toContain('DispatchEvent')

    await page.locator('[data-testid="md-symbol"]', { hasText: QUALIFIED }).click()

    await expect.poll(() => defsIsActive(page), POLL).toBe(true)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1),
        POLL,
      )
      .toBe(QUALIFIED_LINE)
  })

  test('ctrl-clicking a backticked symbol opens it in the side group', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await openDocPreview(page, workbench, launchWorkspace)
    await waitForWorkspaceSymbol(page)

    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.locator('[data-testid="md-symbol"]').click({ modifiers: [modifier] })

    await expect.poll(() => workbench.getEditorGroupCount(), POLL).toBe(2)
    await expect.poll(() => defsIsActive(page), POLL).toBe(true)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1),
        POLL,
      )
      .toBe(DEF_LINE)
  })

  test('the f link hint activates the symbol anchor', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await openDocPreview(page, workbench, launchWorkspace)
    await waitForWorkspaceSymbol(page)

    const preview = page.locator('[data-testid="markdown-preview"]')
    await preview.focus()
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getContextKey('markdownLinkHintsAvailable')),
        POLL,
      )
      .toBe(true)

    await page.bringToFront()
    await page.keyboard.press('f')
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible')),
        POLL,
      )
      .toBe(true)
    const label = await page.evaluate(
      () =>
        document.querySelector('[data-testid="md-link-hint"]')?.getAttribute('data-link-label') ??
        '',
    )
    expect(label.length).toBeGreaterThan(0)

    await page.keyboard.press(label[0]!)
    await expect.poll(() => defsIsActive(page), POLL).toBe(true)
    // Wait for the mounted editor and the deferred reveal to settle: ending the
    // test on the tab-activation turn leaves revealSelectionInInput's 30s mount
    // wait pending, and the teardown leak gate flags its subscriptions.
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1),
        POLL,
      )
      .toBe(DEF_LINE)
  })

  test('F12 inside the backticked symbol in the source editor jumps to the definition', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await page.evaluate((p) => window.__E2E__!.openFileUri(p), launchWorkspace.file('defs.ts'))
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), POLL)
      .toBe('typescript')
    await page.evaluate((p) => window.__E2E__!.openFileUri(p), launchWorkspace.file('doc.md'))
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), POLL)
      .toBe('markdown')

    await waitForWorkspaceSymbol(page)
    await expect
      .poll(() =>
        page.evaluate(([line, column]) => window.__E2E__!.setActiveEditorCursor(line, column), [
          DOC_SYMBOL_LINE,
          SYMBOL_COLUMN,
        ] as const),
      )
      .toBe(true)

    await workbench.runCommand('editor.action.revealDefinition')

    await expect.poll(() => defsIsActive(page), POLL).toBe(true)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1),
        POLL,
      )
      .toBe(DEF_LINE)
  })
})
