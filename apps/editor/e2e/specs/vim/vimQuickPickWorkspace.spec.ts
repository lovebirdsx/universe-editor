/*---------------------------------------------------------------------------------------------
 *  Vim dual state for workspace Quick Open (@p1).
 *
 *  With a workspace open, FileQuickAccessProvider filters on the host
 *  (`filterExternally`) but opts into `itemNavigation`, so the file picker joins
 *  the Vim Quick Pick surface: FILTER by default, Escape -> BROWSE (read-only
 *  input, j/k navigate the host list), Enter accepts the highlighted row, i
 *  returns to FILTER. The workspace is seeded at launch (`workspaceSeeder`) so
 *  the file listing is real and no post-boot workspace switch is involved.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { URI } from '@universe-editor/platform'
import { test, expect } from '../../fixtures/electronApp.js'
import { setVimEnabled, statusText } from '../../pages/vimHelpers.js'

async function openQuickOpen(page: Page): Promise<void> {
  // quickOpen awaits the pick internally; fire-and-forget.
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.quickOpen')
  })
}

test.describe('@p1 vim quick pick workspace', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'alpha.ts'), 'export const alpha = 1\n', 'utf8')
        writeFileSync(join(dir, 'beta.ts'), 'export const beta = 2\n', 'utf8')
        writeFileSync(join(dir, 'gamma.ts'), 'export const gamma = 3\n', 'utf8')
      },
    },
  })

  test('workspace file quick open joins the dual state, filters, accepts and navigates in browse', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder 未生效')
    await workbench.waitForRestored()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getCurrentWorkspaceUri()), {
        timeout: 10_000,
      })
      .toBe(URI.file(launchWorkspace.dir).toString())
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)

    const dialog = workbench.quickInput.dialog
    const input = workbench.quickInput.input
    const navigationLabel = page.getByTestId('quick-input-navigation-label')

    // Host-filtered workspace file list is included: it opens in FILTER.
    await openQuickOpen(page)
    await workbench.quickInput.waitForVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await expect(navigationLabel).toHaveText('FILTER')
    await expect.poll(() => statusText(page)).toBe('FILTER')

    // Escape -> BROWSE (read-only input); i -> editable FILTER again.
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect(navigationLabel).toHaveText('BROWSE')
    await expect(input).toHaveAttribute('readonly', '')
    await expect.poll(() => statusText(page)).toBe('BROWSE')
    await page.keyboard.press('i')
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await expect(navigationLabel).toHaveText('FILTER')
    await expect(input).not.toHaveAttribute('readonly', '')
    await expect(input).toBeFocused()
    await expect.poll(() => statusText(page)).toBe('FILTER')

    // Filter by name; wait out the async file listing. Esc keeps the query in BROWSE.
    await page.keyboard.type('alpha')
    await expect(input).toHaveValue('alpha')
    const alphaOption = dialog.getByRole('option', { name: /alpha\.ts/ }).first()
    await expect(alphaOption).toBeVisible({ timeout: 15_000 })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect(input).toHaveAttribute('readonly', '')
    await expect(input).toHaveValue('alpha')
    await expect(dialog.locator('[aria-selected="true"]')).toContainText('alpha.ts')

    // Enter in browse accepts the highlighted row and opens the file.
    await page.keyboard.press('Enter')
    await workbench.quickInput.waitForHidden()
    await expect
      .poll(() => workbench.getActiveEditorUri(), { timeout: 10_000 })
      .toBe(URI.file(launchWorkspace.file('alpha.ts')).toString())

    // Reopen and exercise j/k navigation over the host-provided list in BROWSE.
    await openQuickOpen(page)
    await workbench.quickInput.waitForVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect(input).toHaveAttribute('readonly', '')

    const rows = dialog.getByRole('option')
    await expect(rows.filter({ hasText: 'alpha.ts' })).toBeVisible()
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2)
    const selected = dialog.locator('[aria-selected="true"]')
    await expect(selected).toHaveCount(1)
    const initialSelected = await selected.textContent()
    expect(initialSelected).toBeTruthy()
    await page.keyboard.press('j')
    await expect.poll(() => selected.textContent()).not.toBe(initialSelected)
    await page.keyboard.press('k')
    await expect.poll(() => selected.textContent()).toBe(initialSelected)

    await page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })
})
