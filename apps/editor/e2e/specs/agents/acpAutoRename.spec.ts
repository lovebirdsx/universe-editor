/*---------------------------------------------------------------------------------------------
 *  Auto Rename Agent Session — session list entry point (@p1).
 *
 *  Drives the custom row context menu (SessionRowContextMenu, not MenuRegistry)
 *  and proves the item is present and dispatches without crashing. The actual
 *  model call is covered by unit tests; the e2e userData has no session-title
 *  model, so the click lands on the actionable no-model notification.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { expect, test } from '../../fixtures/sharedApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

async function prepare(page: Page, workbench: WorkbenchPO): Promise<void> {
  await workbench.waitForBootstrapFocusSettled()
  await workbench.waitForRestored()
  await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
    'echo',
    ECHO_AGENT_PATH,
  ] as const)
}

async function startEchoSession(page: Page): Promise<void> {
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.agent.newSession')
  })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 10_000 })
    .toBe(1)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
    .toBe('acp.session')

  await page.evaluate(() => window.__E2E__!.sendAcpPrompt('rename me from recent topic'))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages()), { timeout: 10_000 })
    .toHaveLength(2)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getAcpHistoryCount()), { timeout: 10_000 })
    .toBe(1)
}

test.describe('@p1 acp session auto rename', () => {
  test('session list context menu offers Auto Rename Session', async ({ page, workbench }) => {
    await prepare(page, workbench)
    await startEchoSession(page)

    await workbench.runCommand('workbench.action.agent.openView')
    const row = page.locator('[data-testid^="session-row-"]').first()
    await expect(row).toBeVisible({ timeout: 20_000 })

    await row.click({ button: 'right' })
    const item = page.getByRole('menuitem', { name: 'Auto Rename Session' })
    await expect(item).toBeVisible({ timeout: 3_000 })
    await item.click()
    await expect(page.getByRole('menuitem', { name: 'Auto Rename Session' })).toHaveCount(0)
    await expect(row).toBeVisible()
  })
})
