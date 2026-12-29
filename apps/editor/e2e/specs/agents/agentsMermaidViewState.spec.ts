/*---------------------------------------------------------------------------------------------
 *  Mermaid viewing state across session editor tab switches (@p1).
 *
 *  The session chat editor is keep-alive, so switching away hides the same DOM
 *  instead of unmounting it. Inline zoom/pan and an open expanded viewer must
 *  come back unchanged without re-rendering diagrams (or re-leasing cached
 *  artifacts); closing the viewer explicitly must not reopen it on the next
 *  round trip.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

const CONTENT = '[data-testid="mermaid-content"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'
const OVERLAY_CONTENT = '[data-testid="mermaid-overlay-content"]'

async function readTransform(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    if (el === null) return null
    const transform = el.style.transform
    const translate = /translate\(([^)]+)\)/.exec(transform)
    const scale = /scale\(([^)]+)\)/.exec(transform)
    const [x = 0, y = 0] = translate?.[1]?.split(',').map((v) => Number.parseFloat(v.trim())) ?? []
    return { x, y, scale: scale === null ? 1 : Number.parseFloat(scale[1] ?? '1') }
  }, selector)
}

async function wheelZoom(page: Page, selector: string): Promise<void> {
  await page.evaluate(async (sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    if (el === null) return
    // The wheel listener registers in a passive effect; let layout/effects settle
    // after the SVG appears so the synthetic event is not dropped.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
    const rect = el.getBoundingClientRect()
    el.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -100,
        ctrlKey: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        bubbles: true,
        cancelable: true,
      }),
    )
  }, selector)
}

async function switchAwayAndBack(
  page: Page,
  workbench: { runCommand: (id: string) => Promise<void> },
) {
  await workbench.runCommand('workbench.action.nextEditor')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
    .not.toBe('acp.session')
  await workbench.runCommand('workbench.action.previousEditor')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
    .toBe('acp.session')
}

test.describe('@p1 agents — Mermaid reading state survives editor tab switch', () => {
  test('restores inline zoom and an open overlay but not a closed one', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
      'echo',
      ECHO_AGENT_PATH,
    ] as const)
    await page.evaluate(() => {
      void window.__E2E__!.runCommand('workbench.action.agent.newSession')
    })
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 10000 })
      .toBe(1)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .toBe('acp.session')

    // Keep one neighbouring tab so switching away/back does not accumulate
    // untitled tabs (previousEditor walks tab order, not MRU history).
    await workbench.runCommand('workbench.action.files.newUntitledFile')
    await workbench.runCommand('workbench.action.previousEditor')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .toBe('acp.session')

    await page.evaluate(() => window.__E2E__!.sendAcpPrompt('report-mermaid'))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), { timeout: 10000 })
      .toBe(2)
    await expect(page.locator(`${CONTENT} svg`)).toHaveCount(1, { timeout: 12000 })

    await wheelZoom(page, '[data-testid="mermaid-viewport"]')
    await expect
      .poll(async () => (await readTransform(page, CONTENT))?.scale ?? 1)
      .toBeGreaterThan(1)
    const inlineBefore = await readTransform(page, CONTENT)

    const beforeSwitch = await page.evaluate(() => window.__E2E__!.getMermaidRenderCacheStats())
    await page.locator(CONTENT).evaluate((el) => el.setAttribute('data-keep-alive-mermaid', '1'))

    await switchAwayAndBack(page, workbench)
    await expect(page.locator(`${CONTENT} svg`)).toHaveCount(1, { timeout: 12000 })
    const afterSwitch = await page.evaluate(() => window.__E2E__!.getMermaidRenderCacheStats())
    expect(afterSwitch.renders).toBe(beforeSwitch.renders)
    expect(afterSwitch.hits).toBe(beforeSwitch.hits)
    await expect(page.locator(CONTENT)).toHaveAttribute('data-keep-alive-mermaid', '1')
    await expect.poll(() => readTransform(page, CONTENT)).toEqual(inlineBefore)

    await page
      .locator('[data-testid="mermaid-expand"]')
      .evaluate((el) => (el as HTMLButtonElement).click())
    await expect(page.locator(OVERLAY)).toBeVisible()
    await page.locator('[data-testid="mermaid-zoom-in-overlay"]').click()
    const overlayBefore = await readTransform(page, OVERLAY_CONTENT)
    expect(overlayBefore?.scale).toBeGreaterThan(1)

    await switchAwayAndBack(page, workbench)
    await expect(page.locator(OVERLAY)).toBeVisible({ timeout: 12000 })
    await expect.poll(() => readTransform(page, OVERLAY_CONTENT)).toEqual(overlayBefore)
    await expect
      .poll(() =>
        page.evaluate(
          (sel) => document.activeElement?.matches(sel) ?? false,
          '[data-testid="mermaid-overlay"]',
        ),
      )
      .toBe(true)

    await page.locator('[data-testid="mermaid-close"]').click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect.poll(() => workbench.getFocusedChatSurface()).toBe('timeline')
    await switchAwayAndBack(page, workbench)
    await expect(page.locator(`${CONTENT} svg`)).toHaveCount(1, { timeout: 12000 })
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect.poll(() => readTransform(page, CONTENT)).toEqual(inlineBefore)
  })
})
