/*---------------------------------------------------------------------------------------------
 *  HTML preview font settings (@p1).
 *
 *  When unset, the preview stays a direct iframe with no injected style. Once
 *  set, the page loads inside the same-origin wrapper and receives a low-priority
 *  `@layer` style: page CSS still wins, and settings changes apply live.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Frame, Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

interface FrameStyle {
  fontFamily: string
  fontSize: number
  lineHeight: number
  injected: string | null
  stamp: number | undefined
}

function findPreviewFrame(page: Page, fileName: string): Frame | undefined {
  return page.frames().find((frame) => {
    try {
      const url = new URL(frame.url())
      return url.pathname.startsWith('/_resource_/') && url.pathname.endsWith(`/${fileName}`)
    } catch {
      return false
    }
  })
}

async function readPreviewFrame(page: Page, fileName: string): Promise<FrameStyle | undefined> {
  const frame = findPreviewFrame(page, fileName)
  if (frame === undefined) return undefined
  try {
    return await frame.evaluate(() => {
      const cs = getComputedStyle(document.body)
      const style = document.getElementById('__universe_html_preview_font_style__')
      return {
        fontFamily: cs.fontFamily,
        fontSize: Number.parseFloat(cs.fontSize),
        lineHeight: Number.parseFloat(cs.lineHeight),
        injected: style === null ? null : (style.textContent ?? ''),
        stamp: (window as unknown as { __fontStamp?: number }).__fontStamp,
      }
    })
  } catch {
    return undefined
  }
}

async function openHtmlPreview(
  page: Page,
  workbench: { runCommand: (id: string) => Promise<void> },
  fsPath: string,
): Promise<void> {
  await page.evaluate((path) => window.__E2E__!.openFileUri(path), fsPath)
  await workbench.runCommand('workbench.action.html.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('html.preview')
}

test.describe('@p1 html preview — font settings', () => {
  test('injects a low-priority font layer and updates it live', async ({ page, workbench }) => {
    await workbench.waitForRestored()

    const dir = mkTempDir('universe-editor-e2e-htmlfont-')
    const htmlFile = join(dir, 'index.html')
    writeFileSync(htmlFile, '<!DOCTYPE html><html><body><p>Plain page</p></body></html>', 'utf8')

    await openHtmlPreview(page, workbench, htmlFile.replace(/\\/g, '/'))
    await expect(page.getByTestId('html-preview')).toBeVisible()
    await expect
      .poll(async () => (await readPreviewFrame(page, 'index.html')) !== undefined)
      .toBe(true)

    // Unset: direct iframe path, no injected style.
    const before = await readPreviewFrame(page, 'index.html')
    expect(before?.injected).toBeNull()

    await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
    try {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('html.preview.fontFamily', 'Courier New')
        e2e.updateConfigValue('html.preview.fontSize', 18)
        e2e.updateConfigValue('html.preview.lineHeight', 2)
      })

      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.injected, {
          timeout: 10000,
        })
        .toContain('@layer vscode-default')
      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.fontSize, {
          timeout: 10000,
        })
        .toBe(18)
      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.lineHeight, {
          timeout: 5000,
        })
        .toBe(36)
      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.fontFamily, {
          timeout: 5000,
        })
        .toContain('Courier New')

      // Stamp the page, then edit settings: the style updates without reloading.
      await expect
        .poll(() => findPreviewFrame(page, 'index.html') !== undefined, { timeout: 5000 })
        .toBe(true)
      await findPreviewFrame(page, 'index.html')!.evaluate(() => {
        ;(window as unknown as { __fontStamp?: number }).__fontStamp = 1
      })

      await page.evaluate(() => window.__E2E__!.updateConfigValue('html.preview.fontSize', 22))
      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.fontSize, { timeout: 5000 })
        .toBe(22)
      const after = await readPreviewFrame(page, 'index.html')
      expect(after?.stamp).toBe(1)
    } finally {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('html.preview.fontFamily', '')
        e2e.updateConfigValue('html.preview.fontSize', 0)
        e2e.updateConfigValue('html.preview.lineHeight', 0)
      })
    }
  })

  test('page-owned CSS still wins over the injected layer', async ({ page, workbench }) => {
    await workbench.waitForRestored()

    const dir = mkTempDir('universe-editor-e2e-htmlfont-pagecss-')
    const htmlFile = join(dir, 'index.html')
    writeFileSync(
      htmlFile,
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="./style.css" /></head><body><p>Styled page</p></body></html>',
      'utf8',
    )
    writeFileSync(
      join(dir, 'style.css'),
      'body { font-family: serif; font-size: 20px; line-height: 1.5; }',
      'utf8',
    )

    await openHtmlPreview(page, workbench, htmlFile.replace(/\\/g, '/'))
    await expect
      .poll(async () => (await readPreviewFrame(page, 'index.html')) !== undefined)
      .toBe(true)

    await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
    try {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('html.preview.fontFamily', 'Courier New')
        e2e.updateConfigValue('html.preview.fontSize', 18)
        e2e.updateConfigValue('html.preview.lineHeight', 2)
      })

      await expect
        .poll(async () => (await readPreviewFrame(page, 'index.html'))?.injected, {
          timeout: 10000,
        })
        .toContain('@layer vscode-default')
      const style = await readPreviewFrame(page, 'index.html')
      expect(style?.fontFamily).toContain('serif')
      expect(style?.fontSize).toBe(20)
      expect(style?.lineHeight).toBe(30)
    } finally {
      await page.evaluate(() => {
        const e2e = window.__E2E__!
        e2e.updateConfigValue('html.preview.fontFamily', '')
        e2e.updateConfigValue('html.preview.fontSize', 0)
        e2e.updateConfigValue('html.preview.lineHeight', 0)
      })
    }
  })
})
