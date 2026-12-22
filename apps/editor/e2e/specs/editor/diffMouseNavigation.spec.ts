import type { Page } from '@playwright/test'
import { expect, test } from '../../fixtures/sharedApp.js'
import { pressSideButton } from '../../pages/mouseHelpers.js'

const LINE_COUNT = 120
const FIRST_CHANGE_LINE = 40
const SECOND_CHANGE_LINE = 80

function makeOriginal(): string {
  return Array.from({ length: LINE_COUNT }, (_, i) => `line ${i + 1}`).join('\n')
}

function makeModified(): string {
  return Array.from({ length: LINE_COUNT }, (_, i) => {
    const lineNumber = i + 1
    return lineNumber === FIRST_CHANGE_LINE || lineNumber === SECOND_CHANGE_LINE
      ? `line ${lineNumber} CHANGED`
      : `line ${lineNumber}`
  }).join('\n')
}

async function cursorLine(page: Page): Promise<number | undefined> {
  const state = await page.evaluate(() => window.__E2E__!.getActiveDiffViewState())
  return state?.cursorLine
}

test.describe('@p1 editor mouse navigation', () => {
  test('Alt + side buttons walk diff hunks', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    const original = makeOriginal()
    const modified = makeModified()
    await page.evaluate(
      ([original, modified]) =>
        window.__E2E__!.runCommand('_workbench.openDiff', {
          title: 'long.txt',
          originalUri: 'file:///ws/long.txt',
          original,
          modified,
          pinned: true,
        }),
      [original, modified] as const,
    )
    await expect.poll(() => cursorLine(page), { timeout: 10_000 }).toBe(FIRST_CHANGE_LINE)
    await workbench.runCommand('workbench.action.focusSideBar')
    await expect.poll(() => workbench.getContextKey<string>('focusedPart')).toBe('sideBar')

    const point = await page.evaluate(
      (line) => window.__E2E__!.getActiveDiffTextPoint('modified', line, 1),
      FIRST_CHANGE_LINE + 5,
    )
    expect(point).toBeDefined()
    const cdp = await page.context().newCDPSession(page)
    try {
      await pressSideButton(cdp, point!.x, point!.y, 'back', 1, 0)
      await expect.poll(() => cursorLine(page), { timeout: 10_000 }).toBe(SECOND_CHANGE_LINE)

      await pressSideButton(cdp, point!.x, point!.y, 'forward', 1, 1)
      await expect.poll(() => cursorLine(page), { timeout: 10_000 }).toBe(FIRST_CHANGE_LINE)
    } finally {
      await cdp.detach()
    }
  })
})
