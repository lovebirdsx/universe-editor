/*---------------------------------------------------------------------------------------------
 *  Vim on the empty editor area (@p0).
 *
 *  With no editor open the group body hosts the Welcome fallback. It must keep the
 *  workbench-level Vim keys alive (leader, Ctrl+O/I, status bar NORMAL, unmapped
 *  keys swallowed as `Unsupported`), and closing the last editor must hand focus
 *  to the body only when focus was in the editor area.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '../../fixtures/sharedApp.js'
import type { Page } from '@playwright/test'
import {
  closeVimQuickPick,
  feedbackText,
  focusExplorerTree,
  openTextEditor,
  setVimEnabled,
  statusText,
} from '../../pages/vimHelpers.js'

const BODY = 'alpha beta\ngamma delta\n'

const activeTestId = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '')

test.describe('@p0 vim empty editor area', () => {
  test('closing the last editor keeps workbench Vim keys on the blank page', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await openTextEditor(page, workbench, BODY)

    await workbench.runCommand('workbench.action.closeAllEditors')

    await expect.poll(() => activeTestId(page)).toBe('editor-group-body')
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('editorArea')
    await expect.poll(() => workbench.getContextKey<string>('vimMode')).toBe('normal')
    await expect.poll(() => statusText(page)).toBe('NORMAL')

    // No list to navigate: an unmapped printable key is swallowed and reported.
    await page.keyboard.press('j')
    await expect.poll(() => feedbackText(page)).toBe('Unsupported: j')
    await expect.poll(() => workbench.getContextKey<boolean>('quickInputVisible')).toBe(false)

    // Leader sequences still reach workbench commands.
    await page.keyboard.press('Space')
    await page.keyboard.press('p')
    await workbench.quickInput.waitForVisible()
    await expect(workbench.quickInput.input).toBeFocused()
    await closeVimQuickPick(page, workbench)
  })

  test('leader stays reachable when focus is left on document.body', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await page.evaluate(() => {
      const active = document.activeElement
      if (active instanceof HTMLElement) active.blur()
    })

    await expect
      .poll(() => page.evaluate(() => document.activeElement === document.body))
      .toBe(true)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')

    await page.keyboard.press('Space')
    await page.keyboard.press('p')
    await workbench.quickInput.waitForVisible()
    await expect(workbench.quickInput.input).toBeFocused()
    await closeVimQuickPick(page, workbench)

    await page.keyboard.press('Space')
    await expect.poll(() => feedbackText(page)).toBeTruthy()
    await page.keyboard.press('Escape')
    await expect.poll(() => feedbackText(page)).toBeUndefined()
  })

  test('closing editors while the Explorer is focused does not steal focus', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await openTextEditor(page, workbench, BODY)
    await focusExplorerTree(page, 'vim.txt')

    await workbench.runCommand('workbench.action.closeAllEditors')

    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'))
      .toBe('workbench.view.explorer.tree')
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('list')
    expect(
      await page.evaluate(() => document.activeElement?.closest('[role="tree"]') !== null),
    ).toBe(true)
  })
})
