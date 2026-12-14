/*---------------------------------------------------------------------------------------------
 *  S — Extension detail README as a markdown reader surface (P1).
 *
 *  The README shares useMarkdownReaderNav with the preview/doc center/release
 *  notes: focus lands in the scroll body, Vim resolves `reader`, `?` works, and
 *  switching to Contributions releases the surface/context keys again.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '../../fixtures/sharedApp.js'
import { setVimEnabled, statusText } from '../../pages/vimHelpers.js'

test.describe('@p1 extension detail README reader vim', () => {
  test('README is a reader surface and Contributions releases it', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)

    await workbench.activityBar.click('workbench.view.extensions')
    const searchBox = page.getByLabel('Search Extensions')
    await searchBox.fill('@builtin markdown')
    const row = page.getByTestId('extension-row').filter({ hasText: 'Markdown Language Features' })
    await expect(row).toHaveCount(1)
    await row.click()

    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 10000 })
      .toBe('extensionDetail')
    await expect
      .poll(() => workbench.getContextKey<boolean>('markdownPreviewFocused'), { timeout: 10000 })
      .toBe(true)

    const body = page.getByTestId('extension-editor-body')
    await expect(body).toBeFocused()

    await page.keyboard.press('j')
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('reader')
    await expect.poll(() => statusText(page)).toBe('NORMAL')

    await page.keyboard.press('?')
    await expect(page.getByTestId('md-preview-help')).toBeVisible()
    await page.keyboard.press('?')
    await expect(page.getByTestId('md-preview-help')).toHaveCount(0)

    // Contributions is not a markdown reader: the surface and both context keys go away.
    await page.getByRole('button', { name: 'Contributions' }).click()
    await expect.poll(() => workbench.getContextKey<boolean>('markdownPreviewFocused')).toBe(false)

    await page.getByRole('button', { name: 'Details' }).click()
    await expect.poll(() => workbench.getContextKey<boolean>('markdownPreviewFocused')).toBe(true)
    await expect(body).toBeFocused()

    // Ctrl+F is routed through the reader controller after the tab round-trip.
    await page.keyboard.press('Control+f')
    await expect(page.getByTestId('acp-find-input')).toBeFocused()
  })
})
