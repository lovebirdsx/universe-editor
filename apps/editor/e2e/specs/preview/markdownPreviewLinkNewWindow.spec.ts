/*---------------------------------------------------------------------------------------------
 *  Alt+F on a markdown preview (@p1).
 *
 *  Link hints capture the trigger's open target: `f` opens in place, Shift+F
 *  beside, and Alt+F re-dispatches the click with `altKey` so the shared
 *  `resolveOpenTarget` routes the link into a new auxiliary window. This drives
 *  the real keybinding → hint label → synthetic click pipeline and asserts the
 *  main window keeps its own preview.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/coreMarkdownApp.js'
import { auxWindows } from '../../pages/auxiliaryWindow.js'

const POLL = { timeout: 15000 }
const OVERLAY = '[data-testid="mermaid-overlay"]'
const LINK_HINT = '[data-testid="md-link-hint"]'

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

  test('a Mermaid reference keeps the expanded viewer open when it opens a new window', async ({
    electronApp,
    page,
    workbench,
    scratchDir,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const dir = scratchDir('ue2-mermaid-overlay-new-window-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'foo.ts'), 'export const foo = 1\nexport const bar = 2\n')
    const diagram = join(dir, 'diagram.md')
    writeFileSync(
      diagram,
      [
        '# Diagram',
        '',
        '```mermaid',
        'graph TD',
        '  A[Start] --> B["src/foo.ts:2"]',
        '```',
        '',
      ].join('\n'),
    )
    const fsPath = diagram.replace(/\\/g, '/')

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect(page.locator('[data-testid="markdown-preview"]')).toBeVisible()
    const sourceLink = page.locator('[data-testid="mermaid-filepath-link"]').first()
    await expect(sourceLink).toBeVisible({ timeout: 15000 })

    await page.locator('[data-testid="mermaid-diagram"]').first().hover()
    await page.locator('[data-testid="mermaid-expand"]').first().click()
    const overlay = page.locator(OVERLAY)
    await expect(overlay).toBeVisible()
    await page.locator('[data-testid="mermaid-overlay-stage"]').click({ position: { x: 8, y: 8 } })

    await page.bringToFront()
    await page.keyboard.press('Alt+F')
    const hint = overlay.locator(LINK_HINT).first()
    await expect(hint).toBeVisible()
    const label = await hint.getAttribute('data-link-label')
    expect(label).toBeTruthy()

    const childPromise = electronApp.waitForEvent('window')
    await page.keyboard.press(label![0]!)
    const child = (await childPromise) as Page
    await child.waitForLoadState('domcontentloaded')
    await expect(child.locator('[data-testid="part-editorArea"]')).toBeVisible()

    const aux = await auxWindows(page)
    expect(aux).toHaveLength(1)
    const auxUris = aux[0]!.groups.flatMap((group) => group.editorUris)
    expect(auxUris.some((uri) => uri?.includes('foo.ts'))).toBe(true)

    // A parallel open leaves this window alone: hints go away, the viewer stays
    // (with its pan/zoom and keyboard handling) for further reading.
    await expect(overlay.locator(LINK_HINT)).toHaveCount(0)
    await expect(overlay).toBeVisible()

    await page.evaluate(
      (token) => window.__E2E__!.requestCloseAuxiliaryWindow(token),
      aux[0]!.token,
    )
    await expect.poll(async () => (await auxWindows(page)).length).toBe(0)
    await page.keyboard.press('Escape')
    await expect(overlay).toHaveCount(0)
  })
})
