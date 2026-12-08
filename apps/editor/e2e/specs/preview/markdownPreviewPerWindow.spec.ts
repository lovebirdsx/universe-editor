/*---------------------------------------------------------------------------------------------
 *  Regression: previews are unique per editor window, not globally. Opening the
 *  preview of a file in the main window must keep (and not reveal) an existing
 *  preview of the same file in an auxiliary window — the preview command acts on
 *  the window it runs in, matching VSCode's auxiliary-window behavior.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/coreMarkdownApp.js'
import { activateMainWindow, auxWindows, waitForAuxWindow } from '../../pages/auxiliaryWindow.js'

test.describe('@p1 markdown preview — per-window uniqueness', () => {
  test('opening preview in the main window keeps the auxiliary preview', async ({
    electronApp,
    page,
    workbench,
    scratchDir,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const path = join(scratchDir('ue2-preview-per-window-'), 'per-window.md')
    writeFileSync(path, '# Per window\n\nBody\n')
    const fsPath = path.replace(/\\/g, '/')

    // Main window: source + side-by-side preview.
    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await workbench.runCommand('workbench.action.markdown.openPreviewToSide')
    await expect(page.locator('[data-testid="markdown-preview"]')).toBeVisible()

    // Copy the preview into an auxiliary window, then remove the main copy so
    // only the source tab remains here.
    await page
      .locator('[data-testid="editor-group-tabbar"] [role="tab"]', {
        hasText: 'Preview per-window.md',
      })
      .click()
    const child = await waitForAuxWindow(
      electronApp,
      workbench,
      'workbench.action.copyEditorToNewWindow',
    )
    await expect(child.locator('[data-testid="markdown-preview"]')).toBeVisible()

    await activateMainWindow(page)
    await page
      .locator('[data-testid="editor-group-tabbar"] [role="tab"]', {
        hasText: 'Preview per-window.md',
      })
      .click()
    await workbench.runCommand('workbench.action.closeActiveEditor')
    await page
      .locator('[data-testid="editor-group-tabbar"] [role="tab"]')
      .filter({ hasText: 'per-window.md' })
      .filter({ hasNotText: 'Preview' })
      .first()
      .click()
    await expect(page.locator('[data-testid="markdown-preview"]')).toHaveCount(0)

    // Opening the preview in the main window must create a main-window preview
    // and leave the auxiliary window alone (it used to steal focus there).
    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect(page.locator('[data-testid="markdown-preview"]')).toBeVisible()
    await expect(child.locator('[data-testid="markdown-preview"]')).toBeVisible()

    const aux = await auxWindows(page)
    expect(aux).toHaveLength(1)
    const auxHasPreview = aux[0]!.groups.some((group) =>
      group.editorUris.some((uri) => uri?.startsWith('markdown-preview:')),
    )
    expect(auxHasPreview).toBe(true)
    const mainWindow = (await page.evaluate(() => window.__E2E__!.getWorkbenchWindows())).find(
      (win) => win.isMain,
    )
    expect(mainWindow?.active).toBe(true)
  })
})
