/*---------------------------------------------------------------------------------------------
 *  Regression: when editor tabs overflow the tab bar, the scroll arrows must
 *  appear and the mouse wheel must scroll the tabs horizontally.
 *
 *  The original bug: every effect that wires up the tab bar's DOM (scroll +
 *  ResizeObserver listeners, the native wheel listener) ran mount-only, but on
 *  first mount a group has zero editors so the tab bar element does not exist
 *  yet — `tabBarRef.current` is null and the effects early-return forever. Once
 *  files opened past the overflow point the listeners were never attached, so
 *  the arrow-visibility state stayed false (arrows hidden) and the wheel did
 *  nothing.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const LONG_TAB_NAMES = Array.from(
  { length: 12 },
  (_, i) => `long-editor-tab-file-name-${String(i).padStart(2, '0')}.txt`,
)

async function openLongTabs(
  page: Page,
  workbench: WorkbenchPO,
  tmpDir: string,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    const fsPath = path.join(tmpDir, name).replace(/\\/g, '/')
    await page.evaluate((p) => window.__E2E__!.openFileUri(p, { pinned: true }), fsPath)
    await expect.poll(() => workbench.getActiveEditorUri(), { timeout: 5000 }).toContain(name)
  }
}

function readTabBar(
  page: Page,
): Promise<{ scrollLeft: number; activeInView: boolean; overflowing: boolean }> {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!
    const activeTab = bar.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    const overflowing = bar.scrollWidth > bar.clientWidth
    if (!activeTab) return { scrollLeft: bar.scrollLeft, activeInView: false, overflowing }
    const barRect = bar.getBoundingClientRect()
    const tabRect = activeTab.getBoundingClientRect()
    return {
      scrollLeft: bar.scrollLeft,
      activeInView: tabRect.left >= barRect.left - 1 && tabRect.right <= barRect.right + 1,
      overflowing,
    }
  })
}

test.describe('@p1 editor tab overflow scroll', () => {
  test('overflowing tabs show scroll arrows and respond to the wheel @regression', async ({
    page,
    workbench,
  }) => {
    const tmpDir = mkTempDir('ue2-taboverflow-')
    const names = LONG_TAB_NAMES
    // Long names + enough files to guarantee the tab bar overflows at any
    // reasonable window width.
    for (const n of names) {
      await fs.writeFile(path.join(tmpDir, n), 'x')
    }

    try {
      await workbench.waitForRestored()
      await workbench.openWorkspace(tmpDir)
      await expect
        .poll(() => workbench.getContextKey<boolean>('sideBarVisible'), { timeout: 5000 })
        .toBe(true)

      const tabBar = page.locator('[data-testid="editor-group-tabbar"]')
      const leftArrow = page.locator('button[aria-label="Scroll tabs left"]')
      const rightArrow = page.locator('button[aria-label="Scroll tabs right"]')

      // Open files one-by-one (the exact reproduction: adding a tab grows the
      // bar's scrollWidth without resizing its box).
      await openLongTabs(page, workbench, tmpDir, names)
      await expect(tabBar).toBeVisible({ timeout: 5000 })

      // Sanity: the tab bar really overflows now.
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const bar = document.querySelector<HTMLElement>(
                '[data-testid="editor-group-tabbar"]',
              )!
              return bar.scrollWidth > bar.clientWidth
            }),
          { timeout: 5000 },
        )
        .toBe(true)

      // Opening the last file scrolls the active (right-most) tab into view, so
      // the bar is scrolled away from the start → the LEFT arrow must be shown.
      await expect(leftArrow).toBeVisible({ timeout: 5000 })

      // Scrolling all the way back to the start must reveal the RIGHT arrow and
      // hide the left one — proving the scroll listener keeps arrow state live.
      await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!
        bar.scrollLeft = 0
        bar.dispatchEvent(new Event('scroll'))
      })
      await expect(rightArrow).toBeVisible({ timeout: 5000 })
      await expect(leftArrow).toBeHidden({ timeout: 5000 })

      // The mouse wheel (vertical delta) must scroll the tabs horizontally.
      const before = await page.evaluate(
        () =>
          document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!.scrollLeft,
      )
      await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!
        const r = bar.getBoundingClientRect()
        bar.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            deltaY: 200,
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
          }),
        )
      })
      await expect
        .poll(
          () =>
            page.evaluate(
              () =>
                document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!
                  .scrollLeft,
            ),
          { timeout: 5000 },
        )
        .toBeGreaterThan(before)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  test('closing a background tab keeps the tab bar scroll position @regression', async ({
    page,
    workbench,
  }) => {
    const tmpDir = mkTempDir('ue2-tabclose-')
    const names = LONG_TAB_NAMES
    for (const n of names) {
      await fs.writeFile(path.join(tmpDir, n), 'x')
    }

    try {
      await workbench.waitForRestored()
      await openLongTabs(page, workbench, tmpDir, names)
      await expect(page.locator('[data-testid="editor-group-tabbar"]')).toBeVisible({
        timeout: 5000,
      })
      await expect.poll(async () => (await readTabBar(page)).overflowing).toBe(true)

      // Scroll away from the active (last) tab so closing another tab would
      // expose a forced jump back to the active tab.
      await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="editor-group-tabbar"]')!
        bar.scrollLeft = 0
        bar.dispatchEvent(new Event('scroll'))
      })
      await expect.poll(async () => (await readTabBar(page)).activeInView).toBe(false)

      const firstClose = page.locator(`button[aria-label="Close ${names[0]}"]`)
      await firstClose.hover()
      await firstClose.click()
      await expect(page.locator('[data-testid="editor-group-tabbar"] [role="tab"]')).toHaveCount(
        names.length - 1,
      )
      await expect.poll(() => workbench.getActiveEditorUri()).toContain(names.at(-1)!)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          }),
      )
      expect((await readTabBar(page)).scrollLeft).toBe(0)

      // Closing the active tab must still reveal the newly active tab.
      await workbench.runCommand('workbench.action.closeActiveEditor')
      await expect.poll(async () => (await readTabBar(page)).activeInView).toBe(true)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
})
