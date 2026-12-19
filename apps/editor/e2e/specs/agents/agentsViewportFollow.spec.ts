/*---------------------------------------------------------------------------------------------
 *  ACP timeline viewport-follow selection smoke (@p1).
 *
 *  With `acp.timeline.followSelectionOnScroll` enabled, manual scrolling moves the
 *  selected card to the top visible top-level card. Explicit selections stay locked
 *  through programmatic scrolls until the next real manual scroll. Driven with a
 *  real mouse wheel because synthetic scroll events cannot prove the source gate.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')
const TIMELINE = '[data-testid="acp-timeline"]'
const FOLLOW_KEY = 'acp.timeline.followSelectionOnScroll'

async function openLongSession(
  page: Page,
  workbench: { waitForRestored: () => Promise<void> },
): Promise<void> {
  await workbench.waitForRestored()
  await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
    'echo',
    ECHO_AGENT_PATH,
  ] as const)
  await page.evaluate((key) => window.__E2E__!.updateConfigValue(key, true), FOLLOW_KEY)
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.agent.newSession')
  })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 10000 })
    .toBe(1)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
    .toBe('acp.session')

  for (let turn = 0; turn < 4; turn++) {
    const prompt = [
      `turn ${turn}`,
      ...Array.from({ length: 24 }, (_, line) => `line ${line} ${'x'.repeat(40)}`),
    ].join('\n')
    await page.evaluate((text) => window.__E2E__!.sendAcpPrompt(text), prompt)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), {
        timeout: 10000,
      })
      .toBe((turn + 1) * 2)
  }

  await expect
    .poll(
      () =>
        page.evaluate((sel) => {
          const el = document.querySelector(sel)?.parentElement
          return el ? el.scrollHeight - el.clientHeight : 0
        }, TIMELINE),
      { timeout: 15000 },
    )
    .toBeGreaterThan(1200)
}

/** Top-level timeline rows intersecting the scroller viewport, in DOM order. */
function visibleTimelineKeys(page: Page): Promise<string[]> {
  return page.evaluate((sel) => {
    const scroller = document.querySelector(sel)?.parentElement
    if (!scroller) return []
    const view = scroller.getBoundingClientRect()
    const keys: string[] = []
    for (const el of scroller.querySelectorAll<HTMLElement>('[data-timeline-key]')) {
      const rect = el.getBoundingClientRect()
      if (rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom) {
        const key = el.getAttribute('data-timeline-key')
        if (key) keys.push(key)
      }
    }
    return keys
  }, TIMELINE)
}

/** The card currently drawing the strong selection outline, or null. */
function focusedKey(page: Page): Promise<string | null> {
  return page.evaluate((sel) => {
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (getComputedStyle(el).outlineStyle === 'solid') {
        return el.getAttribute('data-timeline-key')
      }
    }
    return null
  }, '[data-timeline-key]')
}

async function scrollerCenter(page: Page): Promise<{ x: number; y: number }> {
  return page.evaluate((sel) => {
    const rect = document.querySelector(sel)!.parentElement!.getBoundingClientRect()
    return { x: rect.x + rect.width - 48, y: rect.y + rect.height / 2 }
  }, TIMELINE)
}

async function wheelUntilTopChanges(
  page: Page,
  previousTop: string,
  deltaY: number,
): Promise<string> {
  const point = await scrollerCenter(page)
  await page.mouse.move(point.x, point.y)
  for (let step = 0; step < 12; step++) {
    await page.mouse.wheel(0, deltaY)
    await page.waitForTimeout(120)
    const keys = await visibleTimelineKeys(page)
    const top = keys[0]
    if (top !== undefined && top !== previousTop) return top
  }
  throw new Error(`timeline top stayed on ${previousTop} while wheeling ${deltaY}`)
}

test('manual scrolling moves the selection to the top visible card; explicit selections stay locked', async ({
  page,
  workbench,
}) => {
  test.setTimeout(90_000)
  await openLongSession(page, workbench)

  const initialVisible = await visibleTimelineKeys(page)
  expect(initialVisible.length).toBeGreaterThan(0)
  const initialTop = initialVisible[0]!
  const clickedKey = initialVisible[initialVisible.length - 1]!

  // Clicking a card locks selection explicitly.
  await page.locator(`[data-timeline-key="${clickedKey}"]`).click()
  await expect.poll(() => focusedKey(page), { timeout: 5000 }).toBe(clickedKey)

  // Real wheel input confirms a manual scroll and follows the viewport's top card.
  const scrolledTop = await wheelUntilTopChanges(page, initialTop, -240)
  await expect.poll(() => focusedKey(page), { timeout: 5000 }).toBe(scrolledTop)
  expect(scrolledTop).not.toBe(clickedKey)

  // Explicit selection again, then a programmatic scroll: selection must not move.
  const beforeLock = await visibleTimelineKeys(page)
  const lockedKey = beforeLock[beforeLock.length - 1]!
  await page.locator(`[data-timeline-key="${lockedKey}"]`).click()
  await expect.poll(() => focusedKey(page), { timeout: 5000 }).toBe(lockedKey)
  await page.evaluate((sel) => {
    const el = document.querySelector(sel)!.parentElement as HTMLElement
    el.scrollTop = 0
    el.dispatchEvent(new Event('scroll'))
  }, TIMELINE)
  await page.waitForTimeout(120)
  expect((await visibleTimelineKeys(page))[0]).not.toBe(lockedKey)
  expect(await focusedKey(page)).toBe(lockedKey)

  // The next real wheel scroll resumes following.
  const topAfterScroll = (await visibleTimelineKeys(page))[0]!
  const followedTop = await wheelUntilTopChanges(page, topAfterScroll, 240)
  await expect.poll(() => focusedKey(page), { timeout: 5000 }).toBe(followedTop)
})
