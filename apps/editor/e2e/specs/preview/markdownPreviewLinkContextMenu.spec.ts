/*---------------------------------------------------------------------------------------------
 *  Markdown preview link context menu (@p1).
 *
 *  Right-clicking a rendered link opens the shared link menu: Open / Copy for
 *  every link, plus Open Containing Folder for file links. Only real link
 *  targets are intercepted — a plain-text right-click must leave the surface
 *  untouched. Open reuses the anchor's own activation, so a markdown target is
 *  routed through the preview pipeline (a second preview tab, not the source).
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { WorkbenchPO } from '@universe-editor/e2e-harness'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { test, expect } from '../../fixtures/sharedApp.js'

const PREVIEW = '[data-testid="markdown-preview"]'

function writeDocs(): string {
  const dir = mkTempDir('universe-editor-e2e-md-link-menu-')
  writeFileSync(join(dir, 'target.md'), '# Target\n\nbody\n')
  const doc = join(dir, 'doc.md')
  writeFileSync(
    doc,
    [
      '# Link menu',
      '',
      '[file link](target.md)',
      '',
      '[external link](https://example.com/x)',
      '',
      'plain text here',
      '',
    ].join('\n'),
  )
  return doc.replace(/\\/g, '/')
}

async function openPreview(page: Page, workbench: WorkbenchPO, doc: string): Promise<void> {
  await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), doc)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 10_000 })
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
}

test.describe('@p1 markdown preview — link context menu', () => {
  test('file link offers reveal, external link does not, and Open follows the link', async ({
    page,
    workbench,
  }) => {
    test.setTimeout(120_000)
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openPreview(page, workbench, writeDocs())

    const preview = page.locator(PREVIEW)

    await test.step('file link shows Open / Copy / Open Containing Folder', async () => {
      await preview.getByRole('link', { name: 'file link', exact: true }).click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible({
        timeout: 3000,
      })
      await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible()
      await expect(
        page.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }),
      ).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toHaveCount(0)
    })

    await test.step('external link has no Open Containing Folder', async () => {
      await preview
        .getByRole('link', { name: 'external link', exact: true })
        .click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible({
        timeout: 3000,
      })
      await expect(
        page.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }),
      ).toHaveCount(0)
      await page.keyboard.press('Escape')
    })

    await test.step('plain text right-click opens no link menu', async () => {
      await preview.getByText('plain text here', { exact: true }).click({ button: 'right' })
      await expect(page.getByRole('menu')).toHaveCount(0)
    })

    await test.step('Open activates the link and opens the target preview', async () => {
      await preview.getByRole('link', { name: 'file link', exact: true }).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Open', exact: true }).click()
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
          timeout: 10_000,
        })
        .toBe('markdown.preview')
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), {
          timeout: 10_000,
        })
        .toContain('target.md')
    })
  })
})
