/*---------------------------------------------------------------------------------------------
 *  Session input typography smoke (@p1): the prompt input follows the Agent panel font
 *  settings (`acp.fontFamily` / `acp.fontSize`), not `editor.*`, on both the Monaco and
 *  the rich-Markdown CodeMirror engines, and updates live.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

async function openSessionPrompt(page: Page, richMarkdown: boolean): Promise<void> {
  await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
  await page.evaluate(
    ([rich]) => {
      window.__E2E__!.updateConfigValue('acp.prompt.richMarkdown.enabled', rich)
      window.__E2E__!.updateConfigValue('acp.prompt.confirmShortFirstMessageLength', 0)
    },
    [richMarkdown] as const,
  )
  await page.evaluate(([id, path]) => window.__E2E__!.installAcpEchoAgent(id, path), [
    'echo',
    ECHO_AGENT_PATH,
  ] as const)
  await page.evaluate(() => void window.__E2E__!.runCommand('workbench.action.agent.newSession'))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 10000 })
    .toBe('acp.session')
  await expect(page.getByTestId('acp-prompt-drop-host')).toBeVisible({ timeout: 10000 })
}

interface FontReading {
  readonly fontFamily: string
  readonly fontSize: string
}

function monacoFont(page: Page): Promise<FontReading | null> {
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="acp-prompt-drop-host"] .monaco-editor .view-lines',
    )
    if (el === null) return null
    const style = getComputedStyle(el)
    return { fontFamily: style.fontFamily, fontSize: style.fontSize }
  })
}

function richFont(page: Page): Promise<FontReading | null> {
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>(
      '[data-testid="acp-rich-prompt-editor"] .cm-line',
    )
    if (el === null) return null
    const style = getComputedStyle(el)
    return { fontFamily: style.fontFamily, fontSize: style.fontSize }
  })
}

function promptFont(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="acp-prompt"]')
    return el === null ? '' : getComputedStyle(el).fontFamily
  })
}

async function applyAgentFont(page: Page, fontFamily: string, fontSize: number): Promise<void> {
  await page.evaluate(
    ([family, size]) => {
      window.__E2E__!.updateConfigValue('acp.fontFamily', family)
      window.__E2E__!.updateConfigValue('acp.fontSize', size)
    },
    [fontFamily, fontSize] as const,
  )
}

test.describe('@p1 session prompt font', () => {
  test('Monaco prompt inherits the Agent panel font and follows setting changes', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openSessionPrompt(page, false)

    await expect.poll(() => monacoFont(page), { timeout: 10000 }).not.toBeNull()
    const initial = await monacoFont(page)
    // Monaco appends its platform fallback stack to any custom font family.
    expect(initial!.fontFamily).toContain(await promptFont(page))

    await applyAgentFont(page, 'Georgia, serif', 18)
    await expect
      .poll(async () => (await monacoFont(page))?.fontFamily, { timeout: 5000 })
      .toContain('Georgia')
    await expect.poll(async () => (await monacoFont(page))?.fontSize).toBe('18px')

    await applyAgentFont(page, 'Courier New, monospace', 20)
    await expect
      .poll(async () => (await monacoFont(page))?.fontFamily, { timeout: 5000 })
      .toContain('Courier New')
    await expect.poll(async () => (await monacoFont(page))?.fontSize).toBe('20px')
  })

  test('rich-Markdown prompt follows the Agent panel font and updates live', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openSessionPrompt(page, true)
    await expect(page.locator('[data-testid="acp-rich-prompt-editor"] .cm-editor')).toBeVisible({
      timeout: 10000,
    })

    await expect.poll(() => richFont(page), { timeout: 10000 }).not.toBeNull()
    const initial = await richFont(page)
    expect(initial!.fontFamily).toBe(await promptFont(page))

    await applyAgentFont(page, 'Georgia, serif', 18)
    await expect
      .poll(async () => (await richFont(page))?.fontFamily, { timeout: 5000 })
      .toContain('Georgia')
    await expect.poll(async () => (await richFont(page))?.fontSize).toBe('18px')

    await applyAgentFont(page, 'Courier New, monospace', 20)
    await expect
      .poll(async () => (await richFont(page))?.fontFamily, { timeout: 5000 })
      .toContain('Courier New')
    await expect.poll(async () => (await richFont(page))?.fontSize).toBe('20px')
  })
})
