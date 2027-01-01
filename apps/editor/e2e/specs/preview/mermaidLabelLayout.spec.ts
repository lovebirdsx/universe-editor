/*---------------------------------------------------------------------------------------------
 *  Mermaid label layout regression (@regression): markdown typography must not re-wrap HTML
 *  labels inside foreignObject after Mermaid froze the measured size (see
 *  packages/mermaid-runtime/src/mermaidLabelIsolation.ts).
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const PREVIEW = '[data-testid="markdown-preview"]'
const LABEL = '[data-testid="mermaid-content"] svg foreignObject p'

function writeWorkspace(): string {
  const dir = mkTempDir('universe-editor-e2e-mermaid-layout-')
  mkdirSync(join(dir, 'src'), { recursive: true })
  const markdown = join(dir, 'diagram.md')
  writeFileSync(
    markdown,
    [
      '# Mermaid label layout',
      '',
      '```mermaid',
      'flowchart TD',
      '  A["业务调用<br/>`TabManager`<br/>Common/EditorService/Ui/EditorTabs.ts:214"]',
      '  D["Node 路由<br/>`UiRenderDomain.RouteTabFromConnection` / `UiRenderDomain.ExecuteNodeTabRequest`<br/>EditorServiceRuntime/Service/UiRender/UiRenderDomain.ts:470-548"]',
      '  subgraph G["Common/EditorService/Contract/IUiRenderService.ts:43"]',
      '    R1["规则一"]',
      '  end',
      '  A --> D',
      '  D --> R1',
      '```',
      '',
    ].join('\n'),
  )
  return markdown.replace(/\\/g, '/')
}

async function openPreview(
  page: Page,
  workbench: WorkbenchPO,
  markdownPath: string,
): Promise<void> {
  await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), markdownPath)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 10_000 })
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
  await expect(page.locator(PREVIEW)).toBeVisible()
}

test.describe('mermaid label layout', () => {
  test('keeps measured labels inside their foreignObject @regression', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const markdown = writeWorkspace()

    await openPreview(page, workbench, markdown)
    await expect(page.locator(LABEL).first()).toBeVisible({ timeout: 12_000 })

    const labels = await page.evaluate(() => {
      const out: Array<{
        text: string
        foWidth: number
        foHeight: number
        pWidth: number
        pHeight: number
        wordBreak: string
        whiteSpace: string
      }> = []
      for (const p of Array.from(
        document.querySelectorAll('[data-testid="mermaid-content"] svg foreignObject p'),
      )) {
        const fo = p.closest('foreignObject')
        if (fo === null) continue
        const foRect = fo.getBoundingClientRect()
        const pRect = p.getBoundingClientRect()
        const style = getComputedStyle(p)
        out.push({
          text: p.textContent ?? '',
          foWidth: foRect.width,
          foHeight: foRect.height,
          pWidth: pRect.width,
          pHeight: pRect.height,
          wordBreak: style.wordBreak,
          whiteSpace: style.whiteSpace,
        })
      }
      return out
    })

    expect(labels.length).toBeGreaterThanOrEqual(3)
    const texts = labels.map((label) => label.text).join('\n')
    expect(texts).toContain('Common/EditorService/Ui/EditorTabs.ts:214')
    expect(texts).toContain('EditorServiceRuntime/Service/UiRender/UiRenderDomain.ts:470-548')
    expect(texts).toContain('Common/EditorService/Contract/IUiRenderService.ts:43')

    for (const label of labels) {
      expect(label.wordBreak).toBe('normal')
      expect(label.whiteSpace).not.toBe('pre-wrap')
      expect(label.pWidth).toBeLessThanOrEqual(label.foWidth + 1)
      expect(label.pHeight).toBeLessThanOrEqual(label.foHeight + 1)
    }
  })
})
