/*---------------------------------------------------------------------------------------------
 *  Chat Markdown link context menu (@p1).
 *
 *  The ACP timeline owns a card-level context menu. Right-clicking a rendered
 *  Markdown link must open the link menu instead (Open / Copy, plus Open
 *  Containing Folder for file links) and suppress the card menu; a plain-text
 *  right-click keeps the card menu. The suppression relies on the link handler
 *  stopping the contextmenu event before it reaches ChatBody's card handler.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from '@playwright/test'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { test, expect } from '../../fixtures/sharedApp.js'

const ECHO_AGENT_PATH = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'src',
  'test-fixtures',
  'echoAgent.cjs',
)
const POLL = { timeout: 15000 }

function writeLinkedTarget(): string {
  const dir = mkTempDir('universe-editor-e2e-chat-link-menu-')
  const fsPath = join(dir, 'target.md')
  writeFileSync(fsPath, '# Target\n\nbody\n')
  return pathToFileURL(fsPath).toString()
}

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

test.describe('@p1 chat — Markdown link context menu', () => {
  test('a link right-click opens the link menu and hides the card menu', async ({
    page,
    workbench,
  }) => {
    test.setTimeout(120_000)
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await startEchoSession(page)

    // The second paragraph gives the same agent message a plain-text target to
    // right-click, so the card-menu comparison needs no second prompt.
    await page.evaluate(
      (href) => window.__E2E__!.sendAcpPrompt(`see [target](${href}) please\n\nplain tail line`),
      writeLinkedTarget(),
    )
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), POLL)
      .toBe(2)

    const markdown = page.getByTestId('acp-markdown')
    const link = markdown.getByRole('link', { name: 'target', exact: true })
    await expect(link).toBeVisible({ timeout: 10000 })

    await test.step('the link menu replaces the card menu', async () => {
      await link.click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible({
        timeout: 3000,
      })
      await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible()
      await expect(
        page.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }),
      ).toBeVisible()
      // The card menu is not merely hidden behind the link menu — it never opened.
      await expect(page.getByRole('menuitem', { name: 'Copy Message', exact: true })).toHaveCount(0)

      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toHaveCount(0)
    })

    await test.step('plain text keeps the card menu', async () => {
      await page.getByText('plain tail line', { exact: true }).click({ button: 'right' })
      await expect(page.getByRole('menuitem', { name: 'Copy Message', exact: true })).toBeVisible({
        timeout: 3000,
      })
      await expect(
        page.getByRole('menuitem', { name: 'Open Containing Folder', exact: true }),
      ).toHaveCount(0)
    })
  })
})
