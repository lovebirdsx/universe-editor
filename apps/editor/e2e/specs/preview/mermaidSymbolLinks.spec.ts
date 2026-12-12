/*---------------------------------------------------------------------------------------------
 *  Mermaid symbol references (@p1): a whole-label backtick name becomes an anchor
 *  that resolves through the real TypeScript workspace-symbol provider. Cold
 *  launch + seeded workspace because the provider needs tsconfig + tsserver; the
 *  file-path half lives in mermaidRefLinks.spec.ts and runs on the core fixture.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'

const SYMBOL_LINK = '[data-testid="mermaid-symbol-link"]'
const DIAGRAM = '[data-testid="mermaid-diagram"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'
const OVERLAY_CONTENT = '[data-testid="mermaid-overlay-content"]'
const SYMBOL_URI = '/src/editorService.ts'

test.use({
  workspaceSeeder: {
    seed(dir) {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
            },
            include: ['src/**/*.ts'],
          },
          null,
          2,
        ),
      )
      writeFileSync(
        join(dir, 'src', 'editorService.ts'),
        ['export class EditorService {', '  run(): void {}', '}', ''].join('\n'),
      )
      writeFileSync(
        join(dir, 'diagram.md'),
        [
          '# Mermaid symbol',
          '',
          '```mermaid',
          'graph TD',
          '  A["`EditorService`"]',
          '```',
          '',
        ].join('\n'),
      )
    },
  },
})

async function openPreview(page: Page, workbench: WorkbenchPO, diagramPath: string): Promise<void> {
  await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), diagramPath)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 10_000 })
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
  await expect(page.locator(SYMBOL_LINK)).toHaveCount(1, { timeout: 12_000 })
}

async function waitForSymbolProvider(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.hasSymbolLocationProviders('typescript')), {
      timeout: 30_000,
    })
    .toBe(true)
  await expect
    .poll(
      () => page.evaluate(() => window.__E2E__!.queryMarkdownWorkspaceSymbols('EditorService')),
      { timeout: 30_000 },
    )
    .toContain('EditorService')
}

test.describe('mermaid symbol links', () => {
  test('opens the unique workspace symbol, including from the expanded overlay @p1', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    // Activate the TypeScript extension on a real file before previewing the diagram.
    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('src/editorService.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 30_000 })
      .toBe('typescript')
    await waitForSymbolProvider(page)

    const diagram = launchWorkspace.file('diagram.md')
    await openPreview(page, workbench, diagram)
    await page.locator(SYMBOL_LINK).click()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber),
        { timeout: 10_000 },
      )
      .toBe(1)

    // The expanded overlay carries the same anchors and closes on activation.
    await openPreview(page, workbench, diagram)
    await page.locator(DIAGRAM).first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await expect(page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`)).toHaveCount(1)
    await page.locator(`${OVERLAY_CONTENT} ${SYMBOL_LINK}`).click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
      .toContain(SYMBOL_URI)
  })
})
