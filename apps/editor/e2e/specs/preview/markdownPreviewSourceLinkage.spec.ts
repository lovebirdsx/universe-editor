/*---------------------------------------------------------------------------------------------
 *  Markdown preview ↔ source linkage (@p1).
 *
 *  1. Side-by-side: moving the source cursor marks the rendered block containing
 *     that line; clicking another preview block activates the source tab and
 *     places the cursor on the clicked block's line.
 *  2. In-place preview toggle: clicking a block returns to the source in the
 *     same tab at that line.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const PREVIEW = '[data-testid="markdown-preview"]'
const PARAGRAPH_ONE_LINE = 3 // source line of "First paragraph."
const PARAGRAPH_TWO_LINE = 5 // source line of "Second paragraph."

function writeDoc(): string {
  const dir = mkTempDir('universe-editor-e2e-md-linkage-')
  const file = join(dir, 'linkage.md')
  writeFileSync(
    file,
    [
      '# Heading',
      '',
      'First paragraph.',
      '',
      'Second paragraph.',
      '',
      '- item one',
      '- item two',
      '',
    ].join('\n'),
  )
  return file.replace(/\\/g, '/')
}

async function activeEditorType(
  page: import('@playwright/test').Page,
): Promise<string | undefined> {
  return page.evaluate(() => window.__E2E__!.getActiveEditorTypeId())
}

async function activeCursorLine(
  page: import('@playwright/test').Page,
): Promise<number | undefined> {
  return page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber)
}

async function markedBlockLine(
  page: import('@playwright/test').Page,
): Promise<string | null | undefined> {
  return page.evaluate(
    (sel) =>
      document.querySelector(`${sel} [data-md-active-source-block]`)?.getAttribute('data-line'),
    PREVIEW,
  )
}

test.describe('markdown preview — source cursor highlight and click-to-source', () => {
  test('side-by-side highlight follows the source cursor and clicking a block returns to that line @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const fsPath = writeDoc()

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreviewToSide')
    await expect(page.locator(PREVIEW)).toBeVisible()
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .not.toBe('markdown')

    await workbench.runCommand('workbench.action.focusLeftGroup')
    await expect.poll(() => activeEditorType(page)).toBe('file')
    // The group switches before FileEditor finishes mounting its Monaco instance;
    // retry the programmatic cursor until the editor can accept it.
    await expect.poll(() => workbench.setActiveEditorCursor(PARAGRAPH_ONE_LINE, 1)).toBe(true)
    await expect.poll(() => activeCursorLine(page)).toBe(PARAGRAPH_ONE_LINE)
    await expect.poll(() => markedBlockLine(page)).toBe(String(PARAGRAPH_ONE_LINE - 1))

    await workbench.setActiveEditorCursor(PARAGRAPH_TWO_LINE, 1)
    await expect.poll(() => markedBlockLine(page)).toBe(String(PARAGRAPH_TWO_LINE - 1))

    // Click the first paragraph in the preview: the source tab takes focus and
    // the cursor lands on that paragraph's source line.
    await page.locator(`${PREVIEW} [data-line="${PARAGRAPH_ONE_LINE - 1}"]`).click()
    await expect.poll(() => activeEditorType(page)).toBe('file')
    await expect.poll(() => activeCursorLine(page)).toBe(PARAGRAPH_ONE_LINE)
  })

  test('in-place preview click replaces the preview tab with the source at the clicked line @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const fsPath = writeDoc()

    await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect(page.locator(PREVIEW)).toBeVisible()

    await page.locator(`${PREVIEW} [data-line="${PARAGRAPH_TWO_LINE - 1}"]`).click()

    await expect.poll(() => activeEditorType(page)).toBe('file')
    await expect.poll(() => activeCursorLine(page)).toBe(PARAGRAPH_TWO_LINE)
    await expect(page.locator(PREVIEW)).toHaveCount(0)
  })
})
