/*---------------------------------------------------------------------------------------------
 *  Vim `m` — the editor context menu (@p1).
 *
 *  FileEditor replaced Monaco's native menu with the MenuRegistry-driven one, so
 *  `m` must raise the same menu Shift+F10 does: under the Normal caret, and for
 *  a Visual selection with the selection-only entries. Diff / Output also render
 *  their context menu through workbench ListMenu, so Vim navigation works there
 *  too.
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
    const active = page.locator('[role="menuitem"][data-active]')

    await test.step('Normal m opens at the caret without selection entries', async () => {
      await page.keyboard.press('m')
      await expect(menu).toHaveCount(1)
      await expect(menu).toContainText(MENU_LABEL)
      await expect(page.getByRole('menuitem', { name: SORT_ASC })).toHaveCount(0)
      // Keyboard-raised: the first row is active and the editor keeps text focus
      // while the menu only paints virtual focus.
      await expect(active).toHaveCount(1)
      await expect.poll(() => workbench.getContextKey<boolean>('editorTextFocus')).toBe(true)
    })

    await test.step('j/k, gg/G, p and Esc drive the menu without editing the buffer', async () => {
      const first = await active.textContent()
      await page.keyboard.press('j')
      await expect.poll(() => active.textContent()).not.toBe(first)
      await page.keyboard.press('k')
      await expect.poll(() => active.textContent()).toBe(first)
      await page.keyboard.press('G')
      await expect(active).toContainText(MENU_LABEL)
      await page.keyboard.press('g')
      await page.keyboard.press('g')
      await expect.poll(() => active.textContent()).toBe(first)
      await expect.poll(() => text(page)).toBe(BODY)

      await page.keyboard.press('G')
      await page.keyboard.press('p')
      await expect(menu).toHaveCount(0)
      await workbench.quickInput.waitForVisible()
      await expect.poll(() => text(page)).toBe(BODY)
      await page.keyboard.press('Escape')
      await workbench.quickInput.waitForHidden()
      await expect.poll(() => statusText(page)).toBe('NORMAL')
      await expect.poll(() => workbench.getContextKey<boolean>('editorTextFocus')).toBe(true)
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

  test('m opens the workbench menu with Vim navigation in diff and Output editors', async ({
    page,
    workbench,
  }) => {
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

    const menu = page.getByRole('menu')
    const active = page.locator('[role="menuitem"][data-active]')

    const expectMenuNavigates = async (): Promise<void> => {
      await expect(menu).toBeVisible({ timeout: 10_000 })
      await expect(menu.getByRole('menuitem', { name: /^Copy\b|复制/ }).first()).toBeVisible()
      const first = await active.textContent()
      await page.keyboard.press('j')
      await expect.poll(() => active.textContent()).not.toBe(first)
      await page.keyboard.press('k')
      await expect.poll(() => active.textContent()).toBe(first)
      await page.keyboard.press('G')
      await expect.poll(() => active.textContent()).not.toBe(first)
      await page.keyboard.press('g')
      await page.keyboard.press('g')
      await expect.poll(() => active.textContent()).toBe(first)
      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
    }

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
      await expectMenuNavigates()
      expect((await page.evaluate(() => window.__E2E__!.getActiveDiffContent()))?.modified).toBe(
        'alpha\ngamma\n',
      )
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
      await expectMenuNavigates()
    })
  })
})
