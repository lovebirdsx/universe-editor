/*---------------------------------------------------------------------------------------------
 *  Workbench fallback surface (@p1).
 *
 *  Editors with no dedicated Vim surface (image preview here) and the expanded
 *  Mermaid viewer still get the leader chords through a `fallback` surface,
 *  while the local keys — including a digit count prefix — keep reaching the
 *  host and no `Unsupported` feedback appears. Turning `vim.surfaces.fallback`
 *  off restores the old pass-through behaviour.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { feedbackText, setVimConfig, setVimEnabled, statusText } from '../../pages/vimHelpers.js'

const ROOT = '[data-testid="image-editor"]'
const CONTENT = '[data-testid="image-content"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'
const OVERLAY_CONTENT = '[data-testid="mermaid-overlay-content"]'

function writeSvg(): string {
  const dir = mkTempDir('universe-editor-e2e-vim-fallback-')
  const file = join(dir, 'large.svg')
  writeFileSync(
    file,
    '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200">' +
      '<rect width="100%" height="100%" fill="#336699"/>' +
      '</svg>\n',
  )
  return file.replace(/\\/g, '/')
}

function writeText(): string {
  const dir = mkTempDir('universe-editor-e2e-vim-fallback-')
  const file = join(dir, 'alpha.txt')
  writeFileSync(file, 'alpha\n', 'utf8')
  return file.replace(/\\/g, '/')
}

function writeMermaidMarkdown(): string {
  const dir = mkTempDir('universe-editor-e2e-vim-fallback-mermaid-')
  const file = join(dir, 'diagram.md')
  writeFileSync(file, '# Diagram\n\n```mermaid\ngraph LR\n  A[Start] --> B[End]\n```\n', 'utf8')
  return file.replace(/\\/g, '/')
}

async function readTransform(
  page: Page,
  selector = CONTENT,
): Promise<{ x: number; y: number; scale: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    const transform = el?.style.transform ?? ''
    const translate = /translate\(([^)]+)\)/.exec(transform)
    const scale = /scale\(([^)]+)\)/.exec(transform)
    const [x = 0, y = 0] = translate?.[1]?.split(',').map((v) => Number.parseFloat(v.trim())) ?? []
    return { x, y, scale: scale === null ? 1 : Number.parseFloat(scale[1] ?? '1') }
  }, selector)
}

async function contentWidth(page: Page): Promise<number> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null
    return el?.getBoundingClientRect().width ?? 0
  }, CONTENT)
}

async function focusedImageEditor(page: Page): Promise<void> {
  await page.locator(ROOT).click({ position: { x: 10, y: 10 } })
  await expect
    .poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid))
    .toBe('image-editor')
  // The content only renders once the async `stat` resolves; the local zoom
  // keyboard handler is attached at the same time, so keys pressed before this
  // point are dropped.
  await expect(page.locator(CONTENT)).toBeVisible()
}

async function openSvg(page: Page, path: string): Promise<void> {
  await page.evaluate((p) => window.__E2E__!.openFileUri(p), path)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('image')
}

async function openExpandedMermaid(
  page: Page,
  workbench: {
    runCommand(command: string): Promise<unknown>
    getContextKey<T>(key: string): Promise<T>
  },
): Promise<void> {
  await page.evaluate((p) => window.__E2E__!.openFileUri(p), writeMermaidMarkdown())
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const svg = document.querySelector('[data-testid="mermaid-diagram"] svg')
          if (svg === null) return false
          const rect = svg.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        }),
      { timeout: 12000 },
    )
    .toBe(true)
  await page.locator('[data-testid="mermaid-diagram"]').first().hover()
  await page.locator('[data-testid="mermaid-expand"]').first().click()
  await expect(page.locator(OVERLAY)).toBeVisible()
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid')))
    .toBe('mermaid-overlay')
}

test.describe('@p1 vim workbench fallback', () => {
  test('leader works on the image preview while its local keys keep the raw strokes', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await page.evaluate((p) => window.__E2E__!.openFileUri(p), writeText())
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('alpha.txt')
    await openSvg(page, writeSvg())
    await focusedImageEditor(page)

    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')
    await expect.poll(() => workbench.getContextKey<string>('vimMode')).toBe('normal')
    await expect.poll(() => statusText(page)).toBe('NORMAL')

    // Unmapped keys still reach the preview and are not reported as unsupported.
    // Read the feedback right away: the notice auto-clears, so a poll would pass
    // even when the key was swallowed first.
    await page.keyboard.press('j')
    expect((await readTransform(page)).y).toBeCloseTo(-40, 0)
    expect(await feedbackText(page)).toBeUndefined()
    await page.keyboard.press('r')

    // The idle digit is not eaten as a count prefix: `3i` zooms three steps.
    await page.keyboard.press('3')
    await page.keyboard.press('i')
    expect((await readTransform(page)).scale).toBeCloseTo(1.25 ** 3, 3)
    await page.keyboard.press('r')
    await page.keyboard.press('1')
    expect(Math.abs((await contentWidth(page)) - 1600)).toBeLessThanOrEqual(2)
    await page.keyboard.press('r')

    // Ctrl+O / Ctrl+I jump through the shared history from the fallback surface,
    // instead of falling through to the global Open File dialog.
    await expect.poll(() => workbench.getContextKey<boolean>('canGoBack')).toBe(true)
    await page.keyboard.press('Control+o')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()))
      .toContain('alpha.txt')
    await expect.poll(() => workbench.getContextKey<boolean>('quickInputVisible')).toBe(false)
    await page.keyboard.press('Control+i')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .toBe('image')
    await focusedImageEditor(page)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')

    // Leader chords now have an owner even though the preview registers no surface.
    await page.keyboard.press('Space')
    await page.keyboard.press('e')
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'), { timeout: 5000 })
      .toBe('workbench.view.explorer.tree')

    await focusedImageEditor(page)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')
    await page.keyboard.press('Space')
    await page.keyboard.press('p')
    await workbench.quickInput.waitForVisible()
    await page.keyboard.press('Escape')
    await workbench.quickInput.waitForHidden()
  })

  test('disabling vim.surfaces.fallback restores the pass-through', async ({ page, workbench }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await openSvg(page, writeSvg())
    await focusedImageEditor(page)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')

    await setVimConfig(page, 'vim.surfaces.fallback', false)
    await focusedImageEditor(page)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('')

    await page.keyboard.press('Space')
    await page.keyboard.press('e')
    await expect.poll(() => workbench.getContextKey<boolean>('quickInputVisible')).toBe(false)
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'), { timeout: 2000 })
      .not.toBe('workbench.view.explorer.tree')

    // The preview keeps its own keys either way.
    await page.keyboard.press('j')
    expect((await readTransform(page)).y).toBeCloseTo(-40, 0)
  })

  test('leader works in the expanded Mermaid viewer while its local keys keep the raw strokes', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await openExpandedMermaid(page, workbench)

    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('fallback')
    await expect.poll(() => workbench.getContextKey<string>('vimMode')).toBe('normal')
    await expect.poll(() => statusText(page)).toBe('NORMAL')

    await page.keyboard.press('j')
    expect((await readTransform(page, OVERLAY_CONTENT)).y).toBeCloseTo(-40, 0)
    expect(await feedbackText(page)).toBeUndefined()
    await page.keyboard.press('r')

    await page.keyboard.press('3')
    await page.keyboard.press('i')
    expect((await readTransform(page, OVERLAY_CONTENT)).scale).toBeCloseTo(1.25 ** 3, 3)
    expect(await feedbackText(page)).toBeUndefined()
    await page.keyboard.press('r')

    // The matched command closes the modal before it runs, so the viewer's
    // focus trap cannot pull focus back from the Explorer tree.
    await page.keyboard.press('Space')
    await page.keyboard.press('e')
    await expect(page.locator(OVERLAY)).toHaveCount(0)
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'), { timeout: 5000 })
      .toBe('workbench.view.explorer.tree')
  })

  test('disabling vim.surfaces.fallback keeps the expanded Mermaid viewer’s local keys', async ({
    page,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await setVimConfig(page, 'vim.surfaces.fallback', false)
    await openExpandedMermaid(page, workbench)
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('')

    await page.keyboard.press('Space')
    await page.keyboard.press('e')
    await expect(page.locator(OVERLAY)).toHaveCount(1)
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'), { timeout: 2000 })
      .not.toBe('workbench.view.explorer.tree')

    await page.keyboard.press('j')
    expect((await readTransform(page, OVERLAY_CONTENT)).y).toBeCloseTo(-40, 0)
  })
})
