/*---------------------------------------------------------------------------------------------
 *  @p1 — Alt+Enter reuses the live auxiliary editor window instead of stacking a
 *  new one: a second open lands as a new tab in the same window, and reopening a
 *  file already shown there only focuses that window. Drag-out keeps creating a
 *  new window (unit-tested in auxiliaryEditorWindowService.test.ts).
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { URI } from '@universe-editor/platform'
import { test, expect } from '../../fixtures/electronApp.js'
import {
  clearFocusRequests,
  focusRequests,
  grantNativeFocus,
  installFocusProbe,
} from '../../pages/auxiliaryWindow.js'

const RESTORE_WINDOW_MS = 1700

function auxiliaryUris(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    window
      .__E2E__!.getAuxiliaryWindows()
      .flatMap((window) => window.groups.flatMap((group) => group.editorUris)),
  )
}

function workbenchWindows(page: Page) {
  return page.evaluate(() => window.__E2E__!.getWorkbenchWindows())
}

async function focusExplorerRow(page: Page, name: string): Promise<void> {
  const row = page.locator('[role="treeitem"]', { hasText: name })
  await expect(row).toBeVisible({ timeout: 10_000 })
  await row.click()
  const tree = page.locator('[role="tree"]').filter({ has: row }).first()
  await page.waitForTimeout(RESTORE_WINDOW_MS)
  await tree.focus()
  await expect(tree).toHaveAttribute('data-focused', 'true')
}

test.describe('@p1 auxiliary window reuse', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'alpha.ts'), 'export const alpha = 1\n')
        writeFileSync(join(dir, 'beta.ts'), 'export const beta = 2\n')
      },
    },
  })

  test('Alt+Enter opens a second file as a tab in the live auxiliary window', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder 未生效')
    await workbench.waitForRestored()
    await workbench.showExplorer()
    await focusExplorerRow(page, 'alpha.ts')

    await page.keyboard.press('Alt+Enter')
    const alphaUri = URI.file(launchWorkspace.file('alpha.ts')).toString()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAuxiliaryWindows().length), {
        timeout: 20_000,
      })
      .toBe(1)
    await expect.poll(() => auxiliaryUris(page), { timeout: 20_000 }).toContain(alphaUri)

    await page.locator('[data-testid="part-editorArea"]').click({ position: { x: 4, y: 4 } })
    await workbench.showExplorer()
    await focusExplorerRow(page, 'beta.ts')
    await page.keyboard.press('Alt+Enter')

    const betaUri = URI.file(launchWorkspace.file('beta.ts')).toString()
    await expect.poll(() => auxiliaryUris(page), { timeout: 20_000 }).toContain(betaUri)
    expect(await page.evaluate(() => window.__E2E__!.getAuxiliaryWindows().length)).toBe(1)
    expect(await auxiliaryUris(page)).toEqual(expect.arrayContaining([alphaUri, betaUri]))
  })

  test('Alt+Enter focuses the editor opened in the reused auxiliary window', async ({
    page,
    workbench,
    electronApp,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder 未生效')
    await workbench.waitForRestored()
    await workbench.showExplorer()
    await focusExplorerRow(page, 'alpha.ts')

    const alphaUri = URI.file(launchWorkspace.file('alpha.ts')).toString()
    const windowPromise = electronApp.waitForEvent('window')
    await page.keyboard.press('Alt+Enter')
    const child = await windowPromise
    await child.waitForLoadState('domcontentloaded')
    await expect.poll(() => auxiliaryUris(page), { timeout: 20_000 }).toContain(alphaUri)
    // The new-window path already focuses the editor.
    await expect
      .poll(
        () => child.evaluate(() => document.activeElement?.closest('.monaco-editor') !== null),
        { timeout: 20_000 },
      )
      .toBe(true)

    // Return to the main window, then Alt+Enter another file into the live one.
    await page.locator('[data-testid="part-editorArea"]').click({ position: { x: 4, y: 4 } })
    await workbench.showExplorer()
    await focusExplorerRow(page, 'beta.ts')
    const betaUri = URI.file(launchWorkspace.file('beta.ts')).toString()
    await page.keyboard.press('Alt+Enter')
    await expect.poll(() => auxiliaryUris(page), { timeout: 20_000 }).toContain(betaUri)

    // Reusing the window is an explicit open: the new tab must receive DOM focus
    // (the preserve-focus window-activation intent must not veto it).
    await expect
      .poll(
        () => child.evaluate(() => document.activeElement?.closest('.monaco-editor') !== null),
        { timeout: 20_000 },
      )
      .toBe(true)
  })

  test('Alt+Enter focuses the auxiliary window already showing the file', async ({
    page,
    workbench,
    electronApp,
    launchWorkspace,
  }) => {
    if (!launchWorkspace) throw new Error('workspaceSeeder 未生效')
    await workbench.waitForRestored()
    await workbench.showExplorer()
    await focusExplorerRow(page, 'alpha.ts')

    const alphaUri = URI.file(launchWorkspace.file('alpha.ts')).toString()
    const windowPromise = electronApp.waitForEvent('window')
    await page.keyboard.press('Alt+Enter')
    const child = await windowPromise
    await child.waitForLoadState('domcontentloaded')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAuxiliaryWindows().length), {
        timeout: 20_000,
      })
      .toBe(1)
    await expect.poll(() => auxiliaryUris(page), { timeout: 20_000 }).toContain(alphaUri)

    await page.locator('[data-testid="part-editorArea"]').click({ position: { x: 4, y: 4 } })
    await expect
      .poll(async () => (await workbenchWindows(page)).find((window) => window.isMain)?.active)
      .toBe(true)

    await workbench.showExplorer()
    await focusExplorerRow(page, 'alpha.ts')
    await installFocusProbe(electronApp)
    await clearFocusRequests(electronApp)
    await page.keyboard.press('Alt+Enter')

    await expect
      .poll(async () => (await focusRequests(electronApp)).some((request) => request.auxiliary))
      .toBe(true)
    await grantNativeFocus(child)
    await expect
      .poll(async () => (await workbenchWindows(page)).find((window) => !window.isMain)?.active, {
        timeout: 20_000,
      })
      .toBe(true)
    expect(await page.evaluate(() => window.__E2E__!.getAuxiliaryWindows().length)).toBe(1)
    expect((await auxiliaryUris(page)).filter((uri) => uri === alphaUri)).toHaveLength(1)
  })
})
