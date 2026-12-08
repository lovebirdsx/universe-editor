/*---------------------------------------------------------------------------------------------
 *  Alt+F on a markdown preview (@p1).
 *
 *  Link hints capture the trigger's open target: `f` opens in place, Shift+F
 *  beside, and Alt+F re-dispatches the click with `altKey` so the shared
 *  `resolveOpenTarget` routes the link into a new auxiliary window. This drives
 *  the real keybinding → hint label → synthetic click pipeline and asserts the
 *  main window keeps its own preview.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreMarkdownApp.js'
import { auxWindows } from '../../pages/auxiliaryWindow.js'

const POLL = { timeout: 15000 }

test.describe('@p1 markdown preview — Alt+F opens a link in an auxiliary window', () => {
  test('the hint follows the link into a new window and leaves the main preview alone', async ({
    electronApp,
    page,
    workbench,
    scratchDir,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const dir = scratchDir('ue2-preview-link-new-window-')
    const index = join(dir, 'index.md')
    const target = join(dir, 'target.md')
    writeFileSync(index, '# Index\n\n[target](./target.md)\n')
    writeFileSync(target, '# Target\n\nbody\n')
    const fsPath = index.replace(/\\/g, '/')

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await workbench.runCommand('workbench.action.markdown.openPreviewToSide')
    const preview = page.locator('[data-testid="markdown-preview"]')
    await expect(preview).toBeVisible()

    // Hints only exist while the reader owns focus.
    await preview.focus()
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getContextKey('markdownLinkHintsAvailable')),
        POLL,
      )
      .toBe(true)

    await page.bringToFront()
    await page.keyboard.press('Alt+f')
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible')),
        POLL,
      )
      .toBe(true)
    const label = await page.evaluate(
      () =>
        document.querySelector('[data-testid="md-link-hint"]')?.getAttribute('data-link-label') ??
        '',
    )
    expect(label.length).toBeGreaterThan(0)

    // Activating the label synthesizes an Alt+click, which opens target.md's
    // preview in a fresh auxiliary window.
    const childPromise = electronApp.waitForEvent('window')
    await page.keyboard.press(label[0]!)
    const child = (await childPromise) as Page
    await child.waitForLoadState('domcontentloaded')
    await expect(child.locator('[data-testid="part-editorArea"]')).toBeVisible()
    await expect(child.locator('[data-testid="markdown-preview"]')).toBeVisible()

    const aux = await auxWindows(page)
    expect(aux).toHaveLength(1)
    const auxUris = aux[0]!.groups.flatMap((group) => group.editorUris)
    expect(
      auxUris.some((uri) => uri?.startsWith('markdown-preview:') && uri.includes('target.md')),
    ).toBe(true)

    // The link moved nothing: index.md's preview stays in the main window.
    await expect(page.locator('[data-testid="markdown-preview"]')).toBeVisible()
    await expect
      .poll(() =>
        page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible')),
      )
      .toBe(false)

    // The aux window owns the target preview; close it so its input is disposed
    // before the teardown leak gate.
    await page.evaluate(
      (token) => window.__E2E__!.requestCloseAuxiliaryWindow(token),
      aux[0]!.token,
    )
    await expect.poll(async () => (await auxWindows(page)).length).toBe(0)
  })
})
