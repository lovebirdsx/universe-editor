/*---------------------------------------------------------------------------------------------
 *  Mermaid 子图折叠支持 (@p1)。
 *
 *  覆盖：
 *    1. 并排预览：渲染含 `view: collapsed` 的流程图、点击折叠节点写回共享源码
 *       model（实时同步、dirty、保存、撤销），`f` 链接提示与全屏 overlay 中切换。
 *    2. Ctrl+Shift+V 切换模式：写回后预览 tab 显示 dirty，切回源码可见新注解。
 *    3. 无源上下文：源 tab 关闭后只做临时切换，不产生 dirty。
 *--------------------------------------------------------------------------------------------*/

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const PREVIEW = '[data-testid="markdown-preview"]'
const OVERLAY = '[data-testid="mermaid-overlay"]'

const DOC = [
  '# Subgraphs',
  '',
  '```mermaid',
  'flowchart TD',
  '  subgraph one [Group One]',
  '    A[Alpha] --> B[Beta]',
  '  end',
  '  subgraph two [Group Two]',
  '    C[Gamma] --> D[Delta]',
  '  end',
  '  A --> C',
  '  one@{ view: collapsed }',
  '```',
  '',
].join('\n')

function writeMermaidSubgraphDoc(): string {
  const dir = mkTempDir('universe-editor-e2e-mermaid-subgraph-')
  const file = join(dir, 'subgraphs.md')
  writeFileSync(file, DOC)
  return file.replace(/\\/g, '/')
}

async function waitForToggle(page: Page, scope: string, id: string): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ selector, subgraphId }) =>
            document
              .querySelector(`${selector} [data-mermaid-subgraph-toggle="${subgraphId}"]`)
              ?.getAttribute('data-mermaid-subgraph-view') ?? null,
          { selector: scope, subgraphId: id },
        ),
      { timeout: 12000 },
    )
    .not.toBeNull()
}

async function readPreviewToggleView(
  page: Page,
  scope: string,
  id: string,
): Promise<string | null> {
  return page.evaluate(
    ({ selector, subgraphId }) =>
      document
        .querySelector(`${selector} [data-mermaid-subgraph-toggle="${subgraphId}"]`)
        ?.getAttribute('data-mermaid-subgraph-view') ?? null,
    { selector: scope, subgraphId: id },
  )
}

async function focusSourceAndReadText(page: Page): Promise<string | undefined> {
  await page.evaluate(() => window.__E2E__!.runCommand('workbench.action.focusLeftGroup'))
  await expect.poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId())).toBe('file')
  return page.evaluate(() => window.__E2E__!.getActiveEditorText())
}

async function closestHintLabel(page: Page, scope: string, id: string): Promise<string | null> {
  return page.evaluate(
    ({ selector, subgraphId }) => {
      const target = document.querySelector(
        `${selector} [data-mermaid-subgraph-toggle="${subgraphId}"]`,
      )
      if (target === null) return null
      const rect = target.getBoundingClientRect()
      let best: HTMLElement | undefined
      let bestDistance = Number.POSITIVE_INFINITY
      for (const hint of Array.from(document.querySelectorAll('[data-testid="md-link-hint"]'))) {
        const el = hint as HTMLElement
        const left = Number.parseFloat(el.style.left)
        const top = Number.parseFloat(el.style.top)
        const distance = Math.hypot(left - rect.left, top - rect.top)
        if (distance < bestDistance) {
          bestDistance = distance
          best = el
        }
      }
      return best?.getAttribute('data-link-label') ?? null
    },
    { selector: scope, subgraphId: id },
  )
}

async function pressHintLabel(page: Page, label: string): Promise<void> {
  for (const ch of label) await page.keyboard.press(ch)
}

test.describe('mermaid subgraph collapse', () => {
  test('side-by-side preview toggles, writes back, saves, undoes, and works with f and overlay @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const fsPath = writeMermaidSubgraphDoc()

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreviewToSide')
    await expect(page.locator(PREVIEW)).toBeVisible()
    await waitForToggle(page, PREVIEW, 'one')
    await waitForToggle(page, PREVIEW, 'two')
    expect(await readPreviewToggleView(page, PREVIEW, 'one')).toBe('collapsed')
    expect(await readPreviewToggleView(page, PREVIEW, 'two')).toBe('expanded')

    // Clicking the collapsed node expands it and writes the annotation back.
    await page.locator(`${PREVIEW} [data-mermaid-subgraph-toggle="one"]`).click()
    await expect
      .poll(() => readPreviewToggleView(page, PREVIEW, 'one'), { timeout: 12000 })
      .toBe('expanded')

    const sourceText = await focusSourceAndReadText(page)
    expect(sourceText).toContain('one@{ view: expanded }')
    expect(sourceText).not.toContain('one@{ view: collapsed }')
    await expect.poll(() => page.evaluate(() => window.__E2E__!.isActiveEditorDirty())).toBe(true)

    // Save persists the rewritten annotation.
    await workbench.runCommand('workbench.action.files.save')
    await expect.poll(() => readFileSync(fsPath, 'utf8')).toContain('one@{ view: expanded }')
    await expect.poll(() => page.evaluate(() => window.__E2E__!.isActiveEditorDirty())).toBe(false)

    // One undo reverts the whole annotation edit and syncs the preview.
    await page.keyboard.press('Control+z')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorText()))
      .toContain('one@{ view: collapsed }')
    await expect
      .poll(() => readPreviewToggleView(page, PREVIEW, 'one'), { timeout: 12000 })
      .toBe('collapsed')

    // f link hints discover the expanded cluster label and toggle it.
    await page.locator(`${PREVIEW} [data-testid="mermaid-viewport"]`).first().click()
    await page.keyboard.press('f')
    await expect(page.locator('[data-testid="md-link-hint"]').first()).toBeVisible()
    const label = await closestHintLabel(page, PREVIEW, 'two')
    expect(label).not.toBeNull()
    if (label === null) return
    await pressHintLabel(page, label)
    await expect
      .poll(() => readPreviewToggleView(page, PREVIEW, 'two'), { timeout: 12000 })
      .toBe('collapsed')

    const afterHint = await focusSourceAndReadText(page)
    expect(afterHint).toContain('two@{ view: collapsed }')

    // Toggling inside the fullscreen overlay writes back as well.
    await page.locator(`${PREVIEW} [data-testid="mermaid-expand"]`).click()
    await expect(page.locator(OVERLAY)).toBeVisible()
    await waitForToggle(page, OVERLAY, 'two')
    await page.locator(`${OVERLAY} [data-mermaid-subgraph-toggle="two"]`).click()
    await expect
      .poll(() => readPreviewToggleView(page, OVERLAY, 'two'), { timeout: 12000 })
      .toBe('expanded')
    const afterOverlay = await focusSourceAndReadText(page)
    expect(afterOverlay).toContain('two@{ view: expanded }')

    await page.locator('[data-testid="mermaid-close"]').click()
    await expect(page.locator(OVERLAY)).toHaveCount(0)
  })

  test('in-place preview mode writes back, marks the preview dirty and restores the source @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const fsPath = writeMermaidSubgraphDoc()

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('markdown.preview')
    await waitForToggle(page, PREVIEW, 'one')

    await page.locator(`${PREVIEW} [data-mermaid-subgraph-toggle="one"]`).click()
    await expect
      .poll(() => readPreviewToggleView(page, PREVIEW, 'one'), { timeout: 12000 })
      .toBe('expanded')
    await expect.poll(() => page.evaluate(() => window.__E2E__!.isActiveEditorDirty())).toBe(true)

    await workbench.runCommand('workbench.action.markdown.showSource')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('file')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorText() ?? null))
      .toContain('one@{ view: expanded }')
    await expect.poll(() => page.evaluate(() => window.__E2E__!.isActiveEditorDirty())).toBe(true)
  })

  test('preview without an open source toggles only in memory @p1', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    const fsPath = writeMermaidSubgraphDoc()

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')
    await workbench.runCommand('workbench.action.markdown.openPreviewToSide')
    await expect(page.locator(PREVIEW)).toBeVisible()
    await waitForToggle(page, PREVIEW, 'one')

    // Close the source tab so the preview has no source editor to write back to.
    await page.evaluate(() => window.__E2E__!.runCommand('workbench.action.focusLeftGroup'))
    await workbench.runCommand('workbench.action.closeActiveEditor')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()))
      .not.toBe('file')

    await page.locator(`${PREVIEW} [data-mermaid-subgraph-toggle="one"]`).click()
    await expect
      .poll(() => readPreviewToggleView(page, PREVIEW, 'one'), { timeout: 12000 })
      .toBe('expanded')
    expect(await page.evaluate(() => window.__E2E__!.isActiveEditorDirty())).toBe(false)
    expect(readFileSync(fsPath, 'utf8')).toContain('one@{ view: collapsed }')
  })
})
