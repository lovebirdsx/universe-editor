/*---------------------------------------------------------------------------------------------
 *  Quick Pick Vim dual state (@p1).
 *
 *  A filtering Quick Pick that Vim manages starts in FILTER (insert) where typing
 *  filters as usual; Escape enters BROWSE (normal, read-only input) where j/k walks
 *  the highlighted row, Enter accepts it, and i/a// returns to FILTER. Escape closes
 *  from BROWSE. Command palette is used for the dual-state flow; workspace Quick
 *  Open opts into `itemNavigation` and joins later (see vimQuickPickWorkspace).
 *  Quick-navigate pickers (Ctrl+Tab) are excluded too and keep their locked gesture.
 *--------------------------------------------------------------------------------------------*/

import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'
import { setVimConfig, setVimEnabled, statusText } from '../../pages/vimHelpers.js'

async function openCommandPalette(page: Page): Promise<void> {
  // showCommands awaits the pick internally; fire-and-forget.
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.showCommands')
  })
}

async function openQuickNavigateHoldingCtrl(page: Page, workbench: WorkbenchPO): Promise<void> {
  await page.keyboard.down('Control')
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.quickOpenRecentEditor')
  })
  await workbench.quickInput.waitForVisible()
}

test.describe('@p1 vim quick pick', () => {
  test.afterEach(async ({ page }) => {
    // A failure between down('Control') and up('Control') would otherwise leave
    // the modifier pressed for the next test on the shared page.
    await page.keyboard.up('Control')
  })

  test('command palette switches filter/browse, navigates, accepts with Enter and returns to filter with i', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)

    // Split Editor needs an active editor; all four Split Editor commands open a
    // second group, so accepting whichever row j lands on has an observable effect.
    await workbench.runCommand('workbench.action.files.newUntitledFile')
    await expect(workbench.editor.monacoEditor).toBeVisible()
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(1)
    await workbench.focusActiveEditorGroup()

    const dialog = workbench.quickInput.dialog
    const input = workbench.quickInput.input
    const navigationLabel = page.getByTestId('quick-input-navigation-label')
    const navigationHint = page.getByTestId('quick-input-navigation-hint')

    await openCommandPalette(page)
    await workbench.quickInput.waitForVisible()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('>')
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await expect(navigationLabel).toHaveText('FILTER')
    await expect(navigationHint).toBeVisible()
    await expect.poll(() => statusText(page)).toBe('FILTER')

    await page.keyboard.type('Split Editor')
    await expect(input).toHaveValue('>Split Editor')
    const rows = dialog.getByRole('option')
    await expect(rows.first()).toBeVisible()
    await expect
      .poll(() => rows.filter({ hasText: /Split Editor/ }).count())
      .toBeGreaterThanOrEqual(2)
    const selected = dialog.locator('[aria-selected="true"]')
    await expect(selected).toHaveCount(1)
    const initialSelected = await selected.textContent()
    expect(initialSelected).toBeTruthy()

    // FILTER -> BROWSE: the picker stays open, query and input focus stay put.
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect(navigationLabel).toHaveText('BROWSE')
    await expect(input).toHaveAttribute('readonly', '')
    await expect(input).toHaveValue('>Split Editor')
    await expect.poll(() => statusText(page)).toBe('BROWSE')

    await page.keyboard.press('j')
    await expect.poll(() => selected.textContent()).not.toBe(initialSelected)
    const nextSelected = await selected.textContent()
    await page.keyboard.press('k')
    await expect.poll(() => selected.textContent()).toBe(initialSelected)
    await page.keyboard.press('j')
    await expect.poll(() => selected.textContent()).toBe(nextSelected)

    await page.keyboard.press('Enter')
    await workbench.quickInput.waitForHidden()
    await expect.poll(() => workbench.getEditorGroupCount()).toBe(2)
    await expect.poll(() => statusText(page)).not.toBe('BROWSE')

    // Reopen: filter -> browse -> i returns to an editable filter that keeps typing.
    await openCommandPalette(page)
    await workbench.quickInput.waitForVisible()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('>')
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await expect.poll(() => statusText(page)).toBe('FILTER')

    await page.keyboard.press('Escape')
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect(input).toHaveAttribute('readonly', '')

    await page.keyboard.press('i')
    await expect(dialog).toHaveAttribute('data-navigation', 'filter')
    await expect(navigationLabel).toHaveText('FILTER')
    await expect(input).not.toHaveAttribute('readonly', '')
    await expect(input).toBeFocused()
    await page.keyboard.type('Split')
    await expect(input).toHaveValue('>Split')
    await expect(rows.filter({ hasText: /Split Editor/ }).first()).toBeVisible()

    // Escape in FILTER goes to BROWSE; a second Escape closes the picker.
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-navigation', 'browse')
    await expect.poll(() => statusText(page)).toBe('BROWSE')
    await page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })

  test('startMode browse opens in BROWSE and last follows the previous session mode', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)

    const dialog = workbench.quickInput.dialog
    const input = workbench.quickInput.input
    const navigationLabel = page.getByTestId('quick-input-navigation-label')

    try {
      await setVimConfig(page, 'vim.quickPick.startMode', 'browse')

      // Browse start: the very first rendered state is BROWSE with a read-only input.
      await openCommandPalette(page)
      await workbench.quickInput.waitForVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect(navigationLabel).toHaveText('BROWSE')
      await expect(input).toHaveAttribute('readonly', '')
      await expect.poll(() => statusText(page)).toBe('BROWSE')

      // i returns to an editable FILTER session.
      await page.keyboard.press('i')
      await expect(dialog).toHaveAttribute('data-navigation', 'filter')
      await expect(navigationLabel).toHaveText('FILTER')
      await expect(input).not.toHaveAttribute('readonly', '')
      await expect(input).toBeFocused()
      await expect.poll(() => statusText(page)).toBe('FILTER')

      // Escape enters BROWSE; Escape there closes, leaving BROWSE as the last mode.
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect.poll(() => statusText(page)).toBe('BROWSE')
      await page.keyboard.press('Escape')
      await workbench.quickInput.waitForHidden()

      await setVimConfig(page, 'vim.quickPick.startMode', 'last')

      // last follows the previous session's final mode (BROWSE).
      await openCommandPalette(page)
      await workbench.quickInput.waitForVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect(navigationLabel).toHaveText('BROWSE')
      await expect(input).toHaveAttribute('readonly', '')
      await expect.poll(() => statusText(page)).toBe('BROWSE')

      // i -> FILTER: typing filters as usual; Esc -> BROWSE keeps the query, Esc closes.
      await page.keyboard.press('i')
      await expect(dialog).toHaveAttribute('data-navigation', 'filter')
      await expect(input).not.toHaveAttribute('readonly', '')
      await page.keyboard.type('Split')
      await expect(input).toHaveValue('>Split')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect(input).toHaveValue('>Split')
      await page.keyboard.press('Escape')
      await workbench.quickInput.waitForHidden()

      // Reopen under last: the prior session ended in BROWSE, so it starts in BROWSE.
      await openCommandPalette(page)
      await workbench.quickInput.waitForVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect.poll(() => statusText(page)).toBe('BROWSE')

      // Changing the setting mid-session must not alter the open FILTER session;
      // the next open picks it up.
      await page.keyboard.press('i')
      await expect(dialog).toHaveAttribute('data-navigation', 'filter')
      await expect(input).not.toHaveAttribute('readonly', '')
      await setVimConfig(page, 'vim.quickPick.startMode', 'browse')
      await expect(dialog).toHaveAttribute('data-navigation', 'filter')
      await expect(navigationLabel).toHaveText('FILTER')
      await expect(input).not.toHaveAttribute('readonly', '')
      await expect.poll(() => statusText(page)).toBe('FILTER')
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await page.keyboard.press('Escape')
      await workbench.quickInput.waitForHidden()

      await openCommandPalette(page)
      await workbench.quickInput.waitForVisible()
      await expect(dialog).toHaveAttribute('data-navigation', 'browse')
      await expect(navigationLabel).toHaveText('BROWSE')
      await page.keyboard.press('Escape')
      await workbench.quickInput.waitForHidden()
    } finally {
      await setVimConfig(page, 'vim.quickPick.startMode', 'filter')
    }
  })

  test('quickNavigate (Ctrl+Tab) stays outside the Vim Quick Pick surface', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)

    await workbench.runCommand('workbench.action.files.newUntitledFile')
    await expect(workbench.editor.monacoEditor).toBeVisible()
    const first = await workbench.getActiveEditorUri()
    expect(first).toBeDefined()
    await workbench.runCommand('workbench.action.files.newUntitledFile')
    await expect.poll(() => workbench.getActiveEditorUri()).not.toBe(first)

    await openQuickNavigateHoldingCtrl(page, workbench)
    const dialog = workbench.quickInput.dialog
    const input = workbench.quickInput.input

    // Locked quick-navigate state is unchanged: read-only input with the footer
    // hint, and Vim has not switched it into browse.
    await expect(workbench.quickInput.hint).toBeVisible()
    await expect(input).toHaveAttribute('readonly', '')
    await expect(dialog).not.toHaveAttribute('data-navigation', 'browse')
    expect(await statusText(page)).not.toBe('BROWSE')

    // Escape still cancels the picker (an included surface would enter browse
    // and keep the panel open).
    await page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })
})
