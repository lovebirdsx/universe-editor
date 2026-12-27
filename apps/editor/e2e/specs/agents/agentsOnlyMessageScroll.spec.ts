/*---------------------------------------------------------------------------------------------
 *  onlyMessage 流式刷新时上滚不被拉回底部 (@regression).
 *
 *  复现用户报告：onlyMessage 模式下 streaming 的 thought/tool 被折叠隐藏，底部
 *  TimelineHiddenActivity 每个事务都在刷新；此时用鼠标小幅上滚，位置会被下一次
 *  刷新重置回底部。
 *
 *  根因（见 ChatBody.tsx）：底部重钉的 rAF 链与 32px 贴底阈值没有理会用户上滚意图，
 *  hiddenActivity 每次更新触发的 re-pin effect 会把 scrollTop 写回底部。
 *
 *  用真实鼠标滚轮（page.mouse.wheel）小幅上滚，再在流式继续推进的窗口内采样底部
 *  距离，证明刷新不会回写滚动位置。
 *--------------------------------------------------------------------------------------------*/

import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkTempDir } from '@universe-editor/e2e-harness'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')
const TIMELINE = '[data-testid="acp-timeline"]'

async function openLongSession(
  page: Page,
  workbench: { waitForRestored: () => Promise<void> },
  env: Record<string, string>,
): Promise<void> {
  await workbench.waitForRestored()
  await page.evaluate(([id, p, e]) => window.__E2E__!.installAcpEchoAgent(id, p, e), [
    'echo',
    ECHO_AGENT_PATH,
    env,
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

  await page.evaluate(() => window.__E2E__!.setAcpCollapseMode('onlyMessage'))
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

async function scrollMetrics(
  page: Page,
): Promise<{ distance: number; thoughtLength: number } | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)?.parentElement as HTMLElement | null
    if (!el) return null
    const thoughts = window.__E2E__!.getAcpMessages().filter((m) => m.role === 'thought')
    return {
      distance: el.scrollHeight - el.clientHeight - el.scrollTop,
      thoughtLength: thoughts.at(-1)?.text.length ?? 0,
    }
  }, TIMELINE)
}

test('wheeling up while onlyMessage content streams keeps the scroll position @regression', async ({
  page,
  workbench,
}) => {
  test.setTimeout(90_000)
  const releasePath = join(mkTempDir('ue2-onlymsg-scroll-'), 'release')
  const release = (): void => {
    if (!existsSync(releasePath)) writeFileSync(releasePath, '')
  }
  try {
    await openLongSession(page, workbench, { ECHO_AGENT_TURN_END_GATE: releasePath })

    await page.evaluate((sel) => {
      const el = document.querySelector(sel)?.parentElement as HTMLElement
      el.scrollTop = el.scrollHeight
    }, TIMELINE)
    await expect
      .poll(async () => (await scrollMetrics(page))?.distance ?? -1)
      .toBeLessThanOrEqual(1)

    // emit-thought yields every 25 chunks (1.6s total), and the gate keeps the
    // turn open afterwards; onlyMessage hides it and renders the bottom activity line.
    void page.evaluate(() => window.__E2E__!.sendAcpPrompt('emit-thought:800x1')).catch(() => {})
    await expect(page.getByTestId('acp-timeline-hidden-activity')).toBeVisible({ timeout: 10000 })
    await expect
      .poll(async () => (await scrollMetrics(page))?.thoughtLength ?? 0, { timeout: 10000 })
      .toBeGreaterThan(0)

    const before = await scrollMetrics(page)
    expect(before).not.toBeNull()

    const point = await page.evaluate((sel) => {
      const rect = document.querySelector(sel)!.parentElement!.getBoundingClientRect()
      return { x: rect.x + rect.width - 48, y: rect.y + rect.height / 2 }
    }, TIMELINE)
    await page.mouse.move(point.x, point.y)
    await page.mouse.wheel(0, -20)
    await expect
      .poll(async () => (await scrollMetrics(page))?.distance ?? 0, { timeout: 5000 })
      .toBeGreaterThan(5)

    // Keep sampling while more hidden chunks land and re-run the re-pin path.
    const sampled = await page.evaluate(async (sel) => {
      const el = document.querySelector(sel)?.parentElement as HTMLElement
      const thoughtLength = (): number => {
        const thoughts = window.__E2E__!.getAcpMessages().filter((m) => m.role === 'thought')
        return thoughts.at(-1)?.text.length ?? 0
      }
      const lenStart = thoughtLength()
      const samples: number[] = []
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 25))
        samples.push(el.scrollHeight - el.clientHeight - el.scrollTop)
      }
      return { lenStart, lenEnd: thoughtLength(), min: Math.min(...samples), samples }
    }, TIMELINE)

    expect(sampled.lenEnd).toBeGreaterThan(sampled.lenStart)
    expect(
      sampled.min,
      `流式刷新把上滚后的位置拉回底部：采样=${JSON.stringify(sampled.samples)}`,
    ).toBeGreaterThan(5)
  } finally {
    release()
  }
})
