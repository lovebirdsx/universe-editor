/*---------------------------------------------------------------------------------------------
 *  Vim `m` — the editor context menu (@p1).
 *
 *  FileEditor replaced Monaco's native menu with the MenuRegistry-driven one, so
 *  `m` must raise the same menu Shift+F10 does: under the Normal caret, and for
 *  a Visual selection with the selection-only entries. Diff / Output keep the
 *  native menu, which can only anchor at the cursor.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { test, expect } from '../../fixtures/sharedApp.js'
import { openTextEditor, setVimEnabled, statusText, text } from '../../pages/vimHelpers.js'

const MENU_LABEL = /Show All Commands|显示所有命令/
const SORT_ASC = /Sort Selected Lines: Ascending|按升序排序所选行/
const BODY = 'bbb\naaa\nccc\n'

test.describe('@p1 vim editor context menu', () => {
  test('m opens the FileEditor menu in Normal and for the Visual selection', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await expect.poll(() => statusText(page)).toBe('NORMAL')
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    const menu = page.getByRole('menu')

    await test.step('Normal m opens at the caret without selection entries', async () => {
      await page.keyboard.press('m')
      await expect(menu).toHaveCount(1)
      await expect(menu).toContainText(MENU_LABEL)
      await expect(page.getByRole('menuitem', { name: SORT_ASC })).toHaveCount(0)
      // Keyboard-raised: the first row is active and the editor keeps text focus
      // while the menu only paints virtual focus.
      await expect(page.locator('[role="menuitem"][data-active]')).toHaveCount(1)
      await expect.poll(() => workbench.getContextKey<boolean>('editorTextFocus')).toBe(true)

      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expect.poll(() => statusText(page)).toBe('NORMAL')
    })

    await test.step('Visual m keeps V-LINE and offers selection commands', async () => {
      await page.keyboard.press('V')
      await page.keyboard.press('j')
      await expect.poll(() => statusText(page)).toBe('V-LINE')

      await page.keyboard.press('m')
      await expect(menu).toHaveCount(1)
      await expect(menu).toContainText(MENU_LABEL)
      await expect(page.getByRole('menuitem', { name: SORT_ASC })).toBeVisible()

      // Dismissing without picking leaves Visual mode in place.
      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expect.poll(() => statusText(page)).toBe('V-LINE')
      await page.keyboard.press('j')
      await expect.poll(() => statusText(page)).toBe('V-LINE')
    })

    await test.step('a menu command that edits the buffer leaves Visual', async () => {
      await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))
      await page.keyboard.press('V')
      await page.keyboard.press('j')
      await page.keyboard.press('m')
      await page.getByRole('menuitem', { name: SORT_ASC }).click()

      await expect.poll(() => text(page)).toBe('aaa\nbbb\nccc\n')
      await expect.poll(() => statusText(page)).toBe('NORMAL')
    })
  })

  test('m opens Monaco’s native menu in diff and Output editors', async ({ page, workbench }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const dir = mkTempDir('ue2-vim-context-menu-')
    const left = join(dir, 'left.txt')
    const right = join(dir, 'right.txt')
    writeFileSync(left, 'alpha\nbeta\n', 'utf8')
    writeFileSync(right, 'alpha\ngamma\n', 'utf8')
    await workbench.openWorkspace(dir)
    await setVimEnabled(page, true)

    const nativeMenu = page.locator('.context-view .monaco-menu')

    await test.step('diff modified pane', async () => {
      await workbench.runCommand('_workbench.openDiff', {
        title: 'right.txt',
        originalUri: pathToFileURL(left).toString(),
        original: 'alpha\nbeta\n',
        modified: 'alpha\ngamma\n',
        openableUri: pathToFileURL(right).toString(),
        liveModified: false,
        pinned: true,
      })
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveDiffContent()), {
          timeout: 10_000,
        })
        .toBeTruthy()

      await page.keyboard.press('m')
      await expect(nativeMenu).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
    })

    await test.step('Output editor', async () => {
      await workbench.runCommand('workbench.action.toggleOutput')
      await workbench.panel.waitForVisible()
      await page.evaluate(() => {
        window.__E2E__!.triggerUnexpectedError('E2E vim context menu probe')
      })
      const outputLines = page.getByTestId('part-panel').locator('.monaco-editor .view-lines')
      await expect(outputLines).toBeAttached({ timeout: 10_000 })

      // The keyboard must be inside the Output Monaco editor, not the view body.
      await expect
        .poll(() =>
          page.evaluate(() => {
            const view = document.querySelector('[data-view-id="workbench.view.output.main"]')
            const active = document.activeElement
            return view !== null && active !== null && view.contains(active)
              ? active.classList.contains('native-edit-context')
              : false
          }),
        )
        .toBe(true)

      await page.keyboard.press('m')
      await expect(nativeMenu).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
    })
  })
})
