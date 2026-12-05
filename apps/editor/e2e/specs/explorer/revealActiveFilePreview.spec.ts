/*---------------------------------------------------------------------------------------------
 *  Regression guard: "Reveal Active File in Explorer" resolves the source file
 *  of a preview editor. A markdown preview's EditorInput carries a virtual
 *  `markdown-preview:` resource, so the command used to see no file and no-op.
 *
 *  `explorer.autoReveal` is disabled in the setup: with its default (true),
 *  opening the source file already selects its Explorer row, which would let the
 *  spec pass even without the fix.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

test.describe('@regression explorer reveal active preview', () => {
  test('Reveal Active File reveals the source of an active markdown preview @regression', async ({
    page,
    workbench,
  }) => {
    const tmpDir = mkTempDir('ue2-reveal-preview-')
    const readme = path.join(tmpDir, 'README.md')
    await fs.writeFile(readme, '# Title\n')

    await workbench.waitForRestored()
    await workbench.openWorkspace(tmpDir)

    await expect
      .poll(() => workbench.getContextKey<boolean>('sideBarVisible'), { timeout: 5000 })
      .toBe(true)

    await page.evaluate(() => window.__E2E__!.updateUserConfigValue('explorer.autoReveal', false))
    await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), readme)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 5000 })
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
        timeout: 5000,
      })
      .toBe('markdown.preview')

    const row = page.locator('[role="treeitem"]', { hasText: 'README.md' })
    await expect(row).toBeVisible({ timeout: 5000 })
    await expect(row).not.toHaveAttribute('aria-selected', 'true')

    await workbench.runCommand('workbench.files.action.revealActiveFileInExplorer')

    await expect(row).toHaveAttribute('aria-selected', 'true', { timeout: 5000 })

    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
})
