/*---------------------------------------------------------------------------------------------
 *  Markdown preview font settings (@p1).
 *
 *  `markdown.preview.fontFamily/fontSize/lineHeight` update the open preview
 *  live, and inline code / fenced code blocks follow `editor.fontFamily` while
 *  their size scales with the preview body size.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const PREVIEW = '[data-testid="markdown-preview"]'

const MARKDOWN = [
  '# Fonts',
  '',
  'Body paragraph with `inline code`.',
  '',
  '```js',
  'const answer = 42',
  '```',
  '',
].join('\n')

interface ComputedStyle {
  fontFamily: string
  fontSize: number
  lineHeight: number
}

async function computed(page: Page, selector: string): Promise<ComputedStyle | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (el === null) return null
    const cs = getComputedStyle(el)
    return {
      fontFamily: cs.fontFamily,
      fontSize: Number.parseFloat(cs.fontSize),
      lineHeight: Number.parseFloat(cs.lineHeight),
    }
  }, selector)
}

test.describe('@p1 markdown preview — font settings', () => {
  test('applies preview typography live and follows editor.fontFamily for code', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()

    const dir = mkTempDir('universe-editor-e2e-mdfont-')
    const mdFile = join(dir, 'fonts.md')
    writeFileSync(mdFile, MARKDOWN, 'utf8')

    await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), mdFile.replace(/\\/g, '/'))
    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('markdown.preview')
    await expect(page.locator(`${PREVIEW} p`)).toContainText('Body paragraph')

    await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
    try {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('markdown.preview.fontFamily', 'Georgia')
        e2e.updateConfigValue('markdown.preview.fontSize', 18)
        e2e.updateConfigValue('markdown.preview.lineHeight', 2)
        e2e.updateConfigValue('editor.fontFamily', 'Courier New')
      })

      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p`))?.fontSize, { timeout: 5000 })
        .toBe(18)
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p`))?.lineHeight, { timeout: 5000 })
        .toBe(36)
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p`))?.fontFamily, { timeout: 5000 })
        .toContain('Georgia')

      // Inline code and code blocks follow editor.fontFamily, not the preview font.
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p code`))?.fontFamily, {
          timeout: 5000,
        })
        .toContain('Courier New')
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} pre`))?.fontFamily, { timeout: 5000 })
        .toContain('Courier New')
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} pre`))?.fontSize, { timeout: 5000 })
        .toBeCloseTo(16.2, 1)

      // A further edit updates the already-open preview without reopening it.
      await page.evaluate(() => window.__E2E__!.updateConfigValue('markdown.preview.fontSize', 20))
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p`))?.fontSize, { timeout: 5000 })
        .toBe(20)
      await expect
        .poll(async () => (await computed(page, `${PREVIEW} p`))?.lineHeight, { timeout: 5000 })
        .toBe(40)
    } finally {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('markdown.preview.fontFamily', '')
        e2e.updateConfigValue('markdown.preview.fontSize', 14)
        e2e.updateConfigValue('markdown.preview.lineHeight', 1.6)
        e2e.updateConfigValue('editor.fontFamily', 'Consolas')
      })
    }
  })
})
