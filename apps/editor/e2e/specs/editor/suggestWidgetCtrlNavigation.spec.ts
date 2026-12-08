/*---------------------------------------------------------------------------------------------
 *  Ctrl+J/K in the Monaco completion list (@p1).
 *
 *  Real key presses are required here: the fix works by claiming the stroke on
 *  window capture, before the document-capture dispatcher resolves Toggle Panel
 *  / the Ctrl+K chord. The unit tests cover which Monaco command each key
 *  dispatches; this spec guards the observable leak surface — the panel must not
 *  toggle, no chord may start, and both effects must return once the widget is
 *  closed.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '../../fixtures/sharedApp.js'
import { expectStableFor, openTextEditor } from '../../pages/vimHelpers.js'

const BODY = 'alpha beta\ngamma delta\nepsilon zeta\n'

test.describe('@p1 suggest widget ctrl navigation', () => {
  test('Ctrl+J/K step the completion list without touching panel or chord', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await openTextEditor(page, workbench, BODY)
    await page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 1))

    const suggestVisible = () => workbench.getContextKey<boolean>('suggestWidgetVisible')
    const panelVisible = () =>
      page.evaluate(() => window.__E2E__!.getContextKey('panelVisible') as boolean)

    await page.evaluate(() => void window.__E2E__!.runCommand('editor.action.triggerSuggest'))
    await expect.poll(suggestVisible).toBe(true)
    const panelBefore = await panelVisible()
    const editorUri = await workbench.getActiveEditorUri()

    await test.step('Ctrl+J is claimed by the suggest widget, not Toggle Panel', async () => {
      await page.keyboard.press('Control+j')
      await expect.poll(suggestVisible).toBe(true)
      await expectStableFor(panelVisible, panelBefore)
      await expect.poll(() => workbench.getContextKey<boolean>('editorTextFocus')).toBe(true)
    })

    await test.step('Ctrl+K does not start a chord', async () => {
      await page.keyboard.press('Control+k')
      await expect.poll(suggestVisible).toBe(true)
      // A leaked Ctrl+K chord would turn this into ctrl+k ctrl+s (Open Keyboard
      // Shortcuts); plain Ctrl+S only saves the unchanged file.
      await page.keyboard.press('Control+s')
      await expectStableFor(() => workbench.getActiveEditorUri(), editorUri)
      await expect.poll(suggestVisible).toBe(true)
    })

    await test.step('with the widget closed Ctrl+J toggles the panel again', async () => {
      await page.keyboard.press('Escape')
      await expect.poll(suggestVisible).toBe(false)
      await page.keyboard.press('Control+j')
      await expect.poll(panelVisible).toBe(!panelBefore)
    })
  })
})
