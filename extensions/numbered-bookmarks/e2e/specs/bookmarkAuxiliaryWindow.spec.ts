/*---------------------------------------------------------------------------------------------
 *  A bookmark in an auxiliary window must be jumpable while the main window
 *  owns keyboard input. Jumping is global navigation: it does not depend on a
 *  text editor being focused, unlike toggling the bookmark under the cursor.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { test, expect } from '../fixtures/bookmarksApp.js'

function seedFile(name: string, content: string): string {
  const dir = mkTempDir('universe-editor-e2e-bookmarks-')
  const path = join(dir, name)
  writeFileSync(path, content)
  return path.replace(/\\/g, '/')
}

async function waitForAuxWindow(
  electronApp: ElectronApplication,
  workbench: { runCommand(id: string, ...args: unknown[]): Promise<unknown> },
  command: string,
): Promise<Page> {
  const pagePromise = electronApp.waitForEvent('window')
  await workbench.runCommand(command)
  const child = (await pagePromise) as Page
  await child.waitForLoadState('domcontentloaded')
  await expect(child.locator('[data-testid="part-editorArea"]')).toBeVisible()
  return child
}

async function auxWindows(page: Page) {
  return page.evaluate(() => window.__E2E__!.getAuxiliaryWindows())
}

async function installFocusProbe(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }) => {
    const holder = globalThis as unknown as { __ueFocusRequests?: unknown[] }
    holder.__ueFocusRequests = []
    type WinLike = { id: number; webContents: { getURL(): string } }
    const prototype = BrowserWindow.prototype as unknown as {
      focus(this: WinLike): void
      showInactive(this: WinLike): void
    }
    const originalFocus = prototype.focus
    const originalShowInactive = prototype.showInactive
    const record = (win: WinLike, method: 'focus' | 'showInactive'): void => {
      holder.__ueFocusRequests!.push({
        id: win.id,
        auxiliary: win.webContents.getURL() === 'about:blank',
        method,
      })
    }
    prototype.focus = function (this: WinLike) {
      record(this, 'focus')
      return originalFocus.call(this)
    }
    prototype.showInactive = function (this: WinLike) {
      record(this, 'showInactive')
      return originalShowInactive.call(this)
    }
  })
}

async function focusRequests(electronApp: ElectronApplication) {
  return electronApp.evaluate(() => {
    const holder = globalThis as unknown as { __ueFocusRequests?: unknown[] }
    return (holder.__ueFocusRequests ?? []) as { auxiliary: boolean }[]
  })
}

async function grantNativeFocus(target: Page): Promise<void> {
  await target.evaluate(() => {
    globalThis.dispatchEvent(new Event('focus'))
  })
}

async function editorUris(page: Page, auxiliary: boolean): Promise<string[]> {
  if (auxiliary) {
    return (await auxWindows(page))[0]?.groups.flatMap((g) => g.editorUris) ?? []
  }
  const main = (await page.evaluate(() => window.__E2E__!.getWorkbenchWindows())).find(
    (window) => window.isMain,
  )!
  const lists = await Promise.all(
    main.groupIds.map((id) =>
      page.evaluate((group) => window.__E2E__!.getEditorGroupEditorUris(String(group)), id),
    ),
  )
  return lists.flat()
}

test('jumps to an auxiliary-window bookmark when the main window sidebar has focus @regression', async ({
  electronApp,
  workbench,
  page,
}) => {
  await workbench.waitForRestored()
  const mainFile = seedFile('bookmark-main.txt', 'main one\nmain two\n')
  const auxFile = seedFile('bookmark-aux.txt', 'aux one\naux two\n')

  await page.evaluate((path) => window.__E2E__!.openFileUri(path), mainFile)
  await expect(workbench.editor.monacoEditor).toBeVisible()
  await page.evaluate((path) => window.__E2E__!.openFileUri(path), auxFile)
  await expect.poll(() => workbench.getActiveEditorUri()).toContain('bookmark-aux.txt')

  const child = await waitForAuxWindow(
    electronApp,
    workbench,
    'workbench.action.moveEditorToNewWindow',
  )
  await expect.poll(() => editorUris(page, true)).toContainEqual(
    expect.stringContaining('bookmark-aux.txt'),
  )
  await expect.poll(() => editorUris(page, false)).toContainEqual(
    expect.stringContaining('bookmark-main.txt'),
  )

  await child.locator('[data-testid="file-editor"]').first().click()
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.hasCommand('numberedBookmarks.toggleBookmark1')))
    .toBe(true)
  await grantNativeFocus(child)
  await child.keyboard.press('Control+Shift+1')
  await expect
    .poll(async () => {
      const uri = (await workbench.getActiveEditorUri()) ?? ''
      const decorations = await page.evaluate(
        (editorUri) => window.__E2E__!.getEditorDecorations(editorUri),
        uri,
      )
      return decorations.filter((d) => d.glyphMarginClassName?.startsWith('ext-deco-gutter-'))
        .length
    })
    .toBeGreaterThan(0)

  // The main window owns input, but its focus is in the sidebar, not an editor.
  await workbench.showExplorer()
  await workbench.runCommand('workbench.action.focusSideBar')
  await grantNativeFocus(page)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('extensionTextEditorFocus')))
    .toBe(false)

  await installFocusProbe(electronApp)
  await page.keyboard.press('Control+1')

  await expect
    .poll(async () => (await focusRequests(electronApp)).some((request) => request.auxiliary))
    .toBe(true)
  await grantNativeFocus(child)
  await expect.poll(() => workbench.getActiveEditorUri()).toContain('bookmark-aux.txt')
})
