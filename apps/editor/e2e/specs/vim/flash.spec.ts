/*---------------------------------------------------------------------------------------------
 *  Vim flash labels (@p0 / @p1).
 *
 *  `s` opens a pattern box, `Tab` freezes the visible matches into labels, and a
 *  label key jumps to it. The same session powers remote operators, f/t tags and
 *  search-box labels. All of it is off with `vim.flash.enabled=false`.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '../../fixtures/sharedApp.js'
import {
  cursor,
  openTextEditor,
  setText,
  setVimConfig,
  setVimEnabled,
  statusIcon,
  text,
} from '../../pages/vimHelpers.js'

const BODY = 'foo bar foo\nbaz foo\n'

test.describe('@p0 vim flash', () => {
  test('s jumps to a picked label', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('s')
    await expect(page.locator('.vim-flash-input')).toBeFocused()
    await page.keyboard.type('foo')
    await page.keyboard.press('Tab')
    // Labels for [1:1, 1:9, 2:5] are a, d, s; d is the second match.
    await page.keyboard.press('d')

    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 9 })
    await expect(page.locator('.vim-flash-input')).toHaveCount(0)
  })

  test('Escape cancels and cl still substitutes', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)

    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))
    await page.keyboard.press('s')
    await expect(page.locator('.vim-flash-input')).toBeFocused()
    await page.keyboard.type('foo')
    await page.keyboard.press('Escape')
    await expect(page.locator('.vim-flash-input')).toHaveCount(0)
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 1 })

    await page.keyboard.press('c')
    await page.keyboard.press('l')
    await expect.poll(() => statusIcon(page)).toBe('vim-insert')
    await page.keyboard.type('X')
    await page.keyboard.press('Escape')
    await expect.poll(() => text(page)).toBe('Xoo bar foo\nbaz foo\n')
  })

  test('disabling flash restores the original s', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await setVimConfig(page, 'vim.flash.enabled', false)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('s')
    await expect.poll(() => statusIcon(page)).toBe('vim-insert')
    await page.keyboard.type('Z')
    await page.keyboard.press('Escape')
    await expect.poll(() => text(page)).toBe('Zoo bar foo\nbaz foo\n')
  })
})

test.describe('@p1 vim flash', () => {
  test('f labels the matches on the current line and jumps to the first', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('f')
    await page.keyboard.press('o')
    // `foo bar foo` has four o's at 1:2, 1:3, 1:10, 1:11; the first one is the
    // automatic landing, and the rest take the fresh labels a/d/s.
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 2 })
    await expect(page.locator('.vim-flash-label')).toHaveCount(3)
    await page.keyboard.press('s')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 11 })
  })

  test('a non-label key after f runs normally in Vim', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('f')
    await page.keyboard.press('o')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 2 })

    await page.keyboard.press('i')
    await expect.poll(() => statusIcon(page)).toBe('vim-insert')
    await page.keyboard.type('X')
    await page.keyboard.press('Escape')
    await expect.poll(() => text(page)).toBe('fXoo bar foo\nbaz foo\n')
  })

  test('a leader stroke after f releases the labels and opens the sequence', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('f')
    await page.keyboard.press('o')
    await expect(page.locator('.vim-flash-label')).toHaveCount(3)

    // The landed match still has labels, but Space is the leader and must win.
    await page.keyboard.press('Space')
    await page.keyboard.press('p')
    await workbench.quickInput.waitForVisible()
    await expect(workbench.quickInput.input).toBeFocused()
    await expect(page.locator('.vim-flash-label')).toHaveCount(0)

    await page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })

  test('vim.flash.find.jumpToFirst=false keeps the cursor until a label is picked', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await setVimConfig(page, 'vim.flash.find.jumpToFirst', false)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('f')
    await page.keyboard.press('o')
    await expect(page.locator('.vim-flash-label')).toHaveCount(4)
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 1 })
    await page.keyboard.press('Escape')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 1 })
    await page.keyboard.press(';')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 2 })
  })

  test('remote operator and search labels apply to the picked match', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('d')
    await page.keyboard.press('r')
    await expect(page.locator('.vim-flash-input')).toBeFocused()
    await page.keyboard.type('bar')
    await page.keyboard.press('Tab')
    await page.keyboard.press('a')
    await expect.poll(() => text(page)).toBe(' foo\nbaz foo\n')

    await setText(page, BODY)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))
    await page.keyboard.press('/')
    await expect(page.locator('.vim-search-input')).toBeFocused()
    await page.keyboard.type('foo')
    await page.keyboard.press('Tab')
    // Labels a, d, s for [1:1, 1:9, 2:5]; d picks the second match.
    await page.keyboard.press('d')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 9 })
  })

  test('spaces in the pattern stay in the input instead of starting a leader sequence', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('s')
    await expect(page.locator('.vim-flash-input')).toBeFocused()
    await page.keyboard.type('foo bar')
    await expect(page.locator('.vim-flash-input')).toHaveValue('foo bar')
    await page.keyboard.press('Escape')
    await expect(page.locator('.vim-flash-input')).toHaveCount(0)
  })

  test('vim.flash.search.enabled=false leaves the search box without labels', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await setVimEnabled(page, true)
    await setVimConfig(page, 'vim.flash.search.enabled', false)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    await page.keyboard.press('/')
    await page.keyboard.type('foo')
    await page.keyboard.press('Tab')
    await expect(page.locator('.vim-flash-label')).toHaveCount(0)
    await page.keyboard.press('Enter')
    await expect.poll(() => cursor(page)).toEqual({ lineNumber: 1, column: 9 })
  })
})
