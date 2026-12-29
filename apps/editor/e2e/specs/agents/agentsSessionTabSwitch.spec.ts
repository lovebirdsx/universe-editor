/*---------------------------------------------------------------------------------------------
 *  ACP session editor tab switch keeps the chat mounted (@p1 / @regression).
 *
 *  Regression for the heavy-session tab-switch lag: a long session with many
 *  inline Mermaid diagrams used to unmount the whole ChatBody when switching to
 *  another editor and rebuild its markdown DOM + diagrams on the way back. The
 *  session editor is now keep-alive, so the same DOM nodes must survive the
 *  round trip with scroll, Mermaid state and no new diagram renders.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

const CHAT = '[data-testid="acp-chat"]'
const PROMPT = '[data-testid="acp-prompt"]'
const MERMAID_CONTENT = '[data-testid="mermaid-content"]'
const MERMAID_DIAGRAM = '[data-testid="mermaid-diagram"]'

async function markAndReadSwitchState(page: import('@playwright/test').Page) {
  return page.evaluate(
    ([chatSel, promptSel, contentSel]) => {
      const chat = document.querySelector<HTMLElement>(chatSel)
      const prompt = document.querySelector<HTMLElement>(promptSel)
      const mermaid = document.querySelector<HTMLElement>(contentSel)
      const timeline = document.querySelector('[data-testid="acp-timeline"]')
      const scroll = timeline?.parentElement ?? null
      chat?.setAttribute('data-keep-alive-chat', '1')
      prompt?.setAttribute('data-keep-alive-prompt', '1')
      mermaid?.setAttribute('data-keep-alive-mermaid', '1')
      if (scroll !== null) {
        scroll.scrollTop = 600
        scroll.dispatchEvent(new Event('scroll', { bubbles: true }))
      }
      return { hasChat: chat !== null, hasPrompt: prompt !== null, hasMermaid: mermaid !== null }
    },
    [CHAT, PROMPT, MERMAID_CONTENT] as const,
  )
}

test.describe('@p1 agents — session editor tab switch preserves heavy chat DOM', () => {
  test('keeps chat, prompt and mermaid DOM mounted and scroll state intact @regression', async ({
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

    await page.evaluate(() => window.__E2E__!.sendAcpPrompt('report-heavy-session'))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), { timeout: 15000 })
      .toBe(2)
    await expect(page.locator(MERMAID_DIAGRAM)).toHaveCount(18, { timeout: 30000 })
    expect(
      await page.evaluate(
        () =>
          document
            .querySelector('[data-testid="acp-timeline"]')
            ?.parentElement?.getAttribute('data-virtualized') ?? null,
      ),
    ).toBe('true')

    const marked = await markAndReadSwitchState(page)
    expect(marked).toEqual({ hasChat: true, hasPrompt: true, hasMermaid: true })
    await page.waitForTimeout(250)
    const before = await page.evaluate(
      ([chatSel, promptSel, contentSel]) => {
        const timeline = document.querySelector('[data-testid="acp-timeline"]')
        const scroll = timeline?.parentElement ?? null
        return {
          scrollTop: scroll?.scrollTop ?? -1,
          renders: window.__E2E__!.getMermaidRenderCacheStats().renders,
          chatMarked:
            document.querySelector<HTMLElement>(chatSel)?.getAttribute('data-keep-alive-chat') ===
            '1',
          promptMarked:
            document
              .querySelector<HTMLElement>(promptSel)
              ?.getAttribute('data-keep-alive-prompt') === '1',
          mermaidMarked:
            document
              .querySelector<HTMLElement>(contentSel)
              ?.getAttribute('data-keep-alive-mermaid') === '1',
        }
      },
      [CHAT, PROMPT, MERMAID_CONTENT] as const,
    )
    expect(before.chatMarked).toBe(true)
    expect(before.promptMarked).toBe(true)
    expect(before.mermaidMarked).toBe(true)
    expect(before.scrollTop).toBeGreaterThan(0)

    // Switch away to a text/untitled editor and back, like Ctrl+Tab does.
    await workbench.runCommand('workbench.action.files.newUntitledFile')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .not.toBe('acp.session')
    await workbench.runCommand('workbench.action.previousEditor')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .toBe('acp.session')
    await expect(page.locator(MERMAID_DIAGRAM)).toHaveCount(18, { timeout: 30000 })

    const after = await page.evaluate(
      ([chatSel, promptSel, contentSel]) => {
        const timeline = document.querySelector('[data-testid="acp-timeline"]')
        const scroll = timeline?.parentElement ?? null
        return {
          scrollTop: scroll?.scrollTop ?? -1,
          renders: window.__E2E__!.getMermaidRenderCacheStats().renders,
          chatMarked:
            document.querySelector<HTMLElement>(chatSel)?.getAttribute('data-keep-alive-chat') ===
            '1',
          promptMarked:
            document
              .querySelector<HTMLElement>(promptSel)
              ?.getAttribute('data-keep-alive-prompt') === '1',
          mermaidMarked:
            document
              .querySelector<HTMLElement>(contentSel)
              ?.getAttribute('data-keep-alive-mermaid') === '1',
        }
      },
      [CHAT, PROMPT, MERMAID_CONTENT] as const,
    )

    expect(after.chatMarked).toBe(true)
    expect(after.promptMarked).toBe(true)
    expect(after.mermaidMarked).toBe(true)
    expect(after.renders).toBe(before.renders)
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(2)
    await expect.poll(() => workbench.getFocusedChatSurface()).toBe('prompt')
  })
})
