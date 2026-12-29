/*---------------------------------------------------------------------------------------------
 *  Hidden ACP sessions release their DOM under memory pressure (@p1).
 *
 *  Keep-alive keeps every visited session's ChatBody (markdown DOM, Monaco, Mermaid
 *  SVG) mounted, which grows linearly with open sessions. A memory release pass must
 *  unload hidden live sessions while leaving the active one, tabs and placeholders in
 *  place, and reactivation must lazily rebuild the chat with its content restored.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

const CHAT = '[data-testid="acp-chat"]'
const MERMAID_DIAGRAM = '[data-testid="mermaid-diagram"]'
const SESSION_SLOT = '[data-editor-slot]'
const TABS = '[role="tab"][data-editor-id]'

test.describe('@p1 agents — memory pressure evicts hidden session DOM', () => {
  test('unloads the hidden session, keeps the active one, and restores on activation', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
      'echo',
      ECHO_AGENT_PATH,
    ] as const)

    // Session B: heavy chat with 18 Mermaid diagrams, rendered while active.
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

    // Session A becomes active; B is hidden but still keep-alive mounted.
    await page.evaluate(() => {
      void window.__E2E__!.runCommand('workbench.action.agent.newSession')
    })
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 10000 })
      .toBe(2)
    await expect(page.locator(CHAT)).toHaveCount(2, { timeout: 10000 })
    await expect(page.locator(TABS)).toHaveCount(2)

    const before = await page.evaluate(
      ([chatSel, slotSel]) => {
        const slots = [...document.querySelectorAll<HTMLElement>(slotSel)]
        const hidden = slots.find((slot) => slot.getAttribute('data-slot-visible') === 'false')
        const active = slots.find((slot) => slot.getAttribute('data-slot-visible') === 'true')
        const activeChat = active?.querySelector<HTMLElement>(chatSel) ?? null
        activeChat?.setAttribute('data-pressure-active-chat', '1')
        return {
          slots: slots.length,
          chats: document.querySelectorAll(chatSel).length,
          hiddenHasChat: hidden?.querySelector(chatSel) !== null,
          activeHasChat: activeChat !== null,
        }
      },
      [CHAT, SESSION_SLOT] as const,
    )
    expect(before).toEqual({
      slots: 2,
      chats: 2,
      hiddenHasChat: true,
      activeHasChat: true,
    })

    // A forced critical release runs the same UI eviction path as a real watermark crossing.
    await page.evaluate(() => window.__E2E__!.getMemoryPressure('critical'))

    await expect
      .poll(() =>
        page.evaluate(
          ([chatSel, slotSel, mermaidSel]) => {
            const slots = [...document.querySelectorAll<HTMLElement>(slotSel)]
            const hidden = slots.find((slot) => slot.getAttribute('data-slot-visible') === 'false')
            const active = slots.find((slot) => slot.getAttribute('data-slot-visible') === 'true')
            return {
              slots: slots.length,
              hiddenHasChat: hidden?.querySelector(chatSel) !== null,
              activeMarked:
                active
                  ?.querySelector<HTMLElement>(chatSel)
                  ?.getAttribute('data-pressure-active-chat') === '1',
              mermaid: document.querySelectorAll(mermaidSel).length,
            }
          },
          [CHAT, SESSION_SLOT, MERMAID_DIAGRAM] as const,
        ),
      )
      .toEqual({
        slots: 2,
        hiddenHasChat: false,
        activeMarked: true,
        mermaid: 0,
      })

    // Tabs and the layout-preserving placeholder remain; a normal level must not auto-remount.
    await expect(page.locator(TABS)).toHaveCount(2)
    await page.waitForTimeout(300)
    expect(await page.locator(CHAT).count()).toBe(1)

    // Reactivating the hidden session lazily remounts its chat and restores history.
    await page.locator(TABS).nth(0).click()
    await expect(page.locator(MERMAID_DIAGRAM)).toHaveCount(18, { timeout: 30000 })
    const restored = await page.evaluate(
      ([chatSel, slotSel]) => {
        const slots = [...document.querySelectorAll<HTMLElement>(slotSel)]
        const active = slots.find((slot) => slot.getAttribute('data-slot-visible') === 'true')
        return {
          slots: slots.length,
          activeHasChat: active?.querySelector(chatSel) !== null,
          agentMessages: active?.querySelectorAll('[data-testid="acp-message-agent"]').length ?? 0,
        }
      },
      [CHAT, SESSION_SLOT] as const,
    )
    expect(restored.slots).toBe(2)
    expect(restored.activeHasChat).toBe(true)
    expect(restored.agentMessages).toBeGreaterThan(0)

    // The remounted prompt still drives the session.
    await page.evaluate(() => window.__E2E__!.sendAcpPrompt('after-evict'))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), { timeout: 15000 })
      .toBe(4)
  })
})
