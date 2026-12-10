/*---------------------------------------------------------------------------------------------
 *  Vim mode — single-card Vim inside the Chat timeline (@p1).
 *
 *  Guards the card surface (`editor:chat-card:<sessionId>`) layered over the
 *  timeline list surface:
 *   - `s` enters the focused card and opens the Flash prompt; typing a pattern
 *     + `Tab` + a label lands the cursor on the match
 *   - `v` + motion drives a native DOM Selection inside the card
 *   - `m` raises `MenuId.AcpChatContext` without losing that selection, and
 *     "Quote Selection to Input" writes it into the prompt as a blockquote
 *   - leaving the card hands the keyboard back to `list:chat:<sessionId>`
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { setVimEnabled, statusText } from '../../pages/vimHelpers.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')
const POLL = { timeout: 15000 }

async function startEchoSession(page: Page): Promise<void> {
  await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
    'echo',
    ECHO_AGENT_PATH,
  ] as const)
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.agent.newSession')
  })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), POLL)
    .toBe('acp.session')
  await expect(page.getByTestId('acp-prompt-drop-host')).toBeVisible({ timeout: 10000 })
}

async function activeVimSurface(page: Page): Promise<string> {
  return page.evaluate(() => String(window.__E2E__!.getContextKey('vimSurfaceId') ?? ''))
}

test.describe('@p1 vim chat card', () => {
  test('flash jump, selection, context menu and quote-to-input', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await startEchoSession(page)
    await page.evaluate(() => window.__E2E__!.sendAcpPrompt('alpha target word beta'))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), POLL)
      .toBe(2)

    // Focus the agent reply card. The echo agent opens an `echo-tool` card after
    // the reply, so anchor on the reply text instead of "the last row".
    const cards = page.locator('[data-testid="acp-timeline"] [data-timeline-key]')
    const replyCard = cards.filter({ hasText: 'echo: alpha target word beta' }).first()
    await expect(replyCard).toBeVisible(POLL)
    await replyCard.click()
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^list:chat:/)

    // `s` enters the card and opens the Flash prompt; pattern + Tab + label jumps.
    await page.keyboard.press('s')
    const flashInput = page.locator('.vim-flash-input')
    await expect(flashInput).toBeVisible({ timeout: 5000 })
    await page.keyboard.type('target')
    const firstLabel = page.locator('.vim-flash-label').first()
    await expect(firstLabel).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Tab')
    const label = await firstLabel.getAttribute('data-flash-label')
    expect(label).toBeTruthy()
    for (const ch of label!) await page.keyboard.press(ch)
    // The overlay stays mounted; `hidden` is the prompt's dismissed state.
    await expect(flashInput).toBeHidden()

    // The card editor surface now owns the keyboard.
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^editor:chat-card:/)

    // `v` + `e` selects `target`; the native Selection is the visible proof.
    await page.keyboard.press('v')
    await page.keyboard.press('e')
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ''), POLL)
      .toContain('target')

    // `m` opens the card context menu without dropping the selection.
    await page.keyboard.press('m')
    await expect(page.getByRole('menu')).toBeVisible({ timeout: 5000 })

    // Quote Selection to Input writes the Visual range into the prompt.
    await page.getByRole('menuitem', { name: 'Quote Selection to Input' }).click()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpPromptText()), POLL)
      .toContain('> target')

    // The quote command exits card Vim and focuses the prompt input, which is
    // its own editor surface.
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^prompt:/)
  })

  test('n enters card Normal directly without Flash or Visual', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await startEchoSession(page)
    await page.evaluate(() => window.__E2E__!.sendAcpPrompt('alpha target word beta'))
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), POLL)
      .toBe(2)

    const cards = page.locator('[data-testid="acp-timeline"] [data-timeline-key]')
    const replyCard = cards.filter({ hasText: 'echo: alpha target word beta' }).first()
    await expect(replyCard).toBeVisible(POLL)
    await replyCard.click()
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^list:chat:/)

    // `n` goes straight to card Normal: no Flash prompt, no Visual selection.
    await page.keyboard.press('n')

    const overlay = page.getByTestId('acp-card-vim-overlay')
    await expect(overlay).toHaveAttribute('data-mode', 'normal')
    await expect(page.getByTestId('acp-card-vim-cursor')).toBeVisible()
    await expect(page.locator('.vim-flash-input')).toBeHidden()
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
    await expect.poll(() => statusText(page), POLL).toBe('NORMAL')

    // The dispatcher reports the active surface on the next stroke; `l` also
    // proves the card surface owns the keyboard (the list would just collapse).
    await page.keyboard.press('l')
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^editor:chat-card:/)
    await expect(overlay).toHaveAttribute('data-mode', 'normal')

    // Esc hands the keyboard back to the timeline list surface.
    await page.keyboard.press('Escape')
    await page.keyboard.press('j')
    await expect.poll(() => activeVimSurface(page), POLL).toMatch(/^list:chat:/)
  })
})
