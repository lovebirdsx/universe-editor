/*---------------------------------------------------------------------------------------------
 *  Alt+S 跨窗口关闭会话（@p1）。
 *
 *  切换器聚合所有窗口的会话，锁定态按 Alt+C 必须能关掉**其它窗口**里的会话；
 *  目标窗口不存在 / 已关闭时关闭失败，列表行保留以便重试。
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect } from '../../fixtures/electronApp.js'
import { evaluateWhenRestored, waitForProbeServiceable } from '../../pages/WorkbenchPO.js'
import type { Page } from '@playwright/test'

const ECHO_AGENT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../src/test-fixtures/echoAgent.cjs',
)

async function waitForProbe(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
  )
  await evaluateWhenRestored(page)
  await waitForProbeServiceable(page)
}

/** Create one echo session in `page`'s window and return its editor URI. */
async function newEchoSession(page: Page, prompt: string): Promise<string> {
  await page.evaluate(() => {
    void window.__E2E__!.runCommand('workbench.action.agent.newSession')
  })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 15000 })
    .toBe(1)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
    .toBe('acp.session')
  await page.evaluate((t) => window.__E2E__!.sendAcpPrompt(t), prompt)
  await expect.poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionStatus())).toBe('idle')
  const uri = await page.evaluate(() => window.__E2E__!.getActiveEditorUri())
  if (uri === undefined) throw new Error('expected the new session to become the active editor')
  return uri
}

async function openSwitcherHoldingAlt(page: Page): Promise<void> {
  await page.keyboard.down('Alt')
  await page.keyboard.press('s')
}

test.describe('@p1 session switcher cross-window close', () => {
  test.afterEach(async ({ workbench }) => {
    await workbench.page.keyboard.up('Alt')
  })

  test('Alt+C closes a session owned by another window @p1', async ({
    electronApp,
    workbench,
    scratchDir,
  }) => {
    await workbench.waitForRestored()
    const dir = scratchDir('ue2-session-switch-close-')

    const newWindow = electronApp.waitForEvent('window')
    await workbench.openFolderInNewWindow(dir)
    const pageB = await newWindow
    await waitForProbe(pageB)
    await pageB.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
      'echo',
      ECHO_AGENT_PATH,
    ] as const)
    const remoteUri = await newEchoSession(pageB, 'SESSION-REMOTE')

    await openSwitcherHoldingAlt(workbench.page)
    await workbench.quickInput.waitForVisible()

    const remoteRow = workbench.quickInput.dialog.getByRole('option', {
      name: /SESSION-REMOTE/,
    })
    await expect(remoteRow).toBeVisible({ timeout: 10000 })
    // The calling window owns no session, so the only row is the remote one and
    // it starts highlighted.
    await expect(remoteRow).toHaveAttribute('aria-selected', 'true')

    await workbench.page.keyboard.press('c')

    await expect
      .poll(() => pageB.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 10000 })
      .toBe(0)
    await expect
      .poll(() =>
        pageB.evaluate(
          (uri) => window.__E2E__!.getActiveGroupEditorUris().includes(uri),
          remoteUri,
        ),
      )
      .toBe(false)
    await expect(remoteRow).toHaveCount(0)
    // The picker stays open and locked after the remote close.
    await expect(workbench.quickInput.dialog).toBeVisible()
    await expect(workbench.quickInput.input).toHaveAttribute('readonly', '')

    await workbench.page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })

  test('keeps the row when the owning window is gone @p1', async ({
    electronApp,
    workbench,
    scratchDir,
  }) => {
    await workbench.waitForRestored()
    const dir = scratchDir('ue2-session-switch-gone-')

    const newWindow = electronApp.waitForEvent('window')
    await workbench.openFolderInNewWindow(dir)
    const pageB = await newWindow
    await waitForProbe(pageB)
    await pageB.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
      'echo',
      ECHO_AGENT_PATH,
    ] as const)
    await newEchoSession(pageB, 'SESSION-GONE')

    await openSwitcherHoldingAlt(workbench.page)
    await workbench.quickInput.waitForVisible()
    const row = workbench.quickInput.dialog.getByRole('option', { name: /SESSION-GONE/ })
    await expect(row).toBeVisible({ timeout: 10000 })

    await pageB.close()
    await expect.poll(() => electronApp.windows().length, { timeout: 8000 }).toBe(1)

    await workbench.page.keyboard.press('c')

    // The main service cannot route to the closed window: the row survives so the
    // user can retry, and the picker is still up.
    await expect(row).toBeVisible()
    await expect(workbench.quickInput.dialog).toBeVisible()

    await workbench.page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })
})
