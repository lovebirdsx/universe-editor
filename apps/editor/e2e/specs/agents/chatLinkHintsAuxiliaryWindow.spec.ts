/*---------------------------------------------------------------------------------------------
 *  Chat link hints must follow the window that owns DOM focus (@regression).
 *
 *  用户实测必现 bug：session 时间线按 Alt+F 打开链接快捷跳转到辅助窗口后，在辅助
 *  窗口再按 Alt+F，原 session 所在的主窗口仍然响应并画出标签。
 *
 *  根因是 OS 切窗不会给旧 document 派发元素级 focusout：主文档的 activeElement
 *  仍是时间线，而辅助窗口与主窗口共享 root ContextKeyService，所以
 *  `markdownLinkHintsAvailable` 保持 true；辅助窗口的 dispatcher 据此命中命令，
 *  `MarkdownPreviewRegistry.getActive()` 又把目标解析回主窗口的 chat controller。
 *
 *  断言链：切窗后可用性/可见性必须清零 → 辅助窗口按 Alt+F 两边都不出标签 → 切回
 *  主窗口并重新聚焦时间线后可用性恢复、Alt+F 重新出标签。目标用 `.txt`，避免辅助
 *  窗口自己成为 markdown reader 而掩盖串窗。
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from '@playwright/test'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { test, expect } from '../../fixtures/electronApp.js'
import { auxWindows } from '../../pages/auxiliaryWindow.js'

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
const LINK_HINTS_TO_NEW_WINDOW = 'workbench.action.markdownPreview.linkHintsToNewWindow'

function writeLinkedTarget(): string {
  const dir = mkTempDir('universe-editor-e2e-chat-link-aux-')
  const fsPath = join(dir, 'target.txt')
  writeFileSync(fsPath, 'target line\n')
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

/** Focus the timeline scroller without clicking a message (the prompt holds a link). */
async function focusTimeline(page: Page): Promise<void> {
  const timeline = page.locator('[data-testid="acp-timeline"]')
  await expect(timeline).toBeVisible(POLL)
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="acp-timeline"]')?.parentElement
    if (el instanceof HTMLElement) el.focus()
  })
  await expect
    .poll(
      () => page.evaluate(() => window.__E2E__!.getContextKey('markdownLinkHintsAvailable')),
      POLL,
    )
    .toBe(true)
}

/** Press Alt+F until hints render; once visible the key would be consumed as a label. */
async function showLinkHints(page: Page): Promise<void> {
  await page.bringToFront()
  await expect
    .poll(
      async () => {
        if (
          await page.evaluate(() =>
            window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible'),
          )
        ) {
          return true
        }
        await page.keyboard.press('Alt+F')
        return page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible'))
      },
      { timeout: 8000 },
    )
    .toBe(true)
}

test.describe('chat link hints — auxiliary window focus', () => {
  test('Alt+F in an auxiliary window does not resurrect the main chat hints @regression', async ({
    electronApp,
    page,
    workbench,
  }) => {
    test.setTimeout(120_000)
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const targetUri = writeLinkedTarget()
    await startEchoSession(page)
    await page.evaluate((uri) => window.__E2E__!.sendAcpPrompt(`see ${uri} please`), targetUri)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getAcpMessages().length), POLL)
      .toBe(2)

    await focusTimeline(page)
    await showLinkHints(page)
    await expect(page.locator('[data-testid="md-link-hint"]').first()).toBeVisible()
    const label = await page.evaluate(
      () =>
        document.querySelector('[data-testid="md-link-hint"]')?.getAttribute('data-link-label') ??
        '',
    )
    expect(label.length).toBeGreaterThan(0)

    // Alt+F must route the label's synthetic Alt+click into an auxiliary window.
    const childPromise = electronApp.waitForEvent('window')
    await page.keyboard.press(label[0]!)
    const child = (await childPromise) as Page
    await child.waitForLoadState('domcontentloaded')
    await expect(child.locator('[data-testid="part-editorArea"]')).toBeVisible({
      timeout: 30000,
    })
    await expect
      .poll(async () => (await auxWindows(page))[0]?.groups.flatMap((g) => g.editorUris) ?? [])
      .toContainEqual(expect.stringContaining('target.txt'))

    const aux = await auxWindows(page)
    expect(aux).toHaveLength(1)
    const token = aux[0]!.token

    // Alt+Tab into the auxiliary window. The main document gets no element-level
    // focusout, so only the active-document event can clear its derived keys.
    await page.evaluate((t) => window.__E2E__!.focusAuxiliaryWindow(t), token)
    await child.bringToFront()
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.getContextKey('markdownLinkHintsAvailable')),
        POLL,
      )
      .toBe(false)
    await expect
      .poll(() =>
        page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible')),
      )
      .toBe(false)
    await expect(page.locator('[data-testid="md-link-hint"]')).toHaveCount(0)

    // The regression itself: the shared root context used to keep the main
    // window's availability and resolve the auxiliary press to the chat
    // controller, painting hints back into the main document.
    expect(await page.evaluate(() => window.__E2E__!.traceKeybinding('alt+f').command)).not.toBe(
      LINK_HINTS_TO_NEW_WINDOW,
    )

    await child.keyboard.press('Alt+F')
    await child.waitForTimeout(500)
    await expect(page.locator('[data-testid="md-link-hint"]')).toHaveCount(0)
    await expect(child.locator('[data-testid="md-link-hint"]')).toHaveCount(0)

    // Switching back re-arms hints only for the window that owns focus.
    await page.evaluate(() => window.__E2E__!.focusMainWindow())
    await focusTimeline(page)
    await showLinkHints(page)
    await expect(page.locator('[data-testid="md-link-hint"]').first()).toBeVisible()

    await page.keyboard.press('Escape')
    await page.evaluate((t) => window.__E2E__!.requestCloseAuxiliaryWindow(t), token)
    await expect.poll(async () => (await auxWindows(page)).length).toBe(0)
  })
})
