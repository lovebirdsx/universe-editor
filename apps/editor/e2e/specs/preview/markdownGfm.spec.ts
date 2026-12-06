/*---------------------------------------------------------------------------------------------
 *  Markdown 预览 CommonMark / GFM 兼容性冒烟 (@p1)。
 *
 *  覆盖 Setext 标题、缩进代码块、硬换行、HTML 实体、链接 title、引用式链接、
 *  mailto 自动链接、`1)` 有序标记、单 `~` 删除线和引用块懒续行；同时确认 raw HTML
 *  仍按字面文本渲染。真实 DOM/布局在 happy-dom 中不可验证，故走真实 Electron。
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const PREVIEW = '[data-testid="markdown-preview"]'

function writeGfmMarkdown(): string {
  const dir = mkTempDir('universe-editor-e2e-mdgfm-')
  const file = join(dir, 'gfm.md')
  const content = [
    '# GFM Doc',
    '',
    'Setext One',
    '==========',
    '',
    'Setext Two',
    '----------',
    '',
    '    const x = 1',
    '',
    'line one  ',
    'line two',
    '',
    'Entity: &amp; &copy;',
    '',
    '[titled](https://example.com "hello")',
    '',
    '[ref][r]',
    '',
    '[r]: https://ref.example.com "ref title"',
    '',
    '3) three',
    '4) four',
    '',
    '~gone~',
    '',
    '> first',
    'second',
    '> third',
    '',
    '<script>alert(1)</script>',
    '',
    '<test@example.com>',
    '',
  ].join('\n')
  writeFileSync(file, content)
  return file.replace(/\\/g, '/')
}

test.describe('@p1 markdown preview — CommonMark/GFM', () => {
  test('renders the standard syntax and keeps raw HTML literal @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()

    const mdFsPath = writeGfmMarkdown()
    await page.evaluate((fsPath) => window.__E2E__!.openFileUri(fsPath), mdFsPath)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
      .toBe('markdown')

    await workbench.runCommand('workbench.action.markdown.openPreview')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
      .toBe('markdown.preview')

    const preview = page.locator(PREVIEW)

    // Setext headings.
    await expect(preview.locator('h1', { hasText: 'Setext One' })).toHaveCount(1)
    await expect(preview.locator('h2', { hasText: 'Setext Two' })).toHaveCount(1)

    // Indented code block.
    await expect(preview.locator('pre code')).toContainText('const x = 1')

    // Hard break (two trailing spaces).
    await expect(preview.locator('br')).toHaveCount(1)

    // Entities decode before rendering.
    await expect(preview).toContainText('Entity: & ©')

    // Link title + reference-style link with title.
    const titled = preview.locator('a[title="hello"]')
    await expect(titled).toHaveAttribute('href', 'https://example.com')
    const ref = preview.locator('a[title="ref title"]')
    await expect(ref).toHaveAttribute('href', 'https://ref.example.com')
    await expect(ref).toHaveText('ref')

    // )-marker ordered list keeps its start number.
    await expect(preview.locator('ol')).toHaveAttribute('start', '3')

    // Single-tilde strikethrough.
    await expect(preview.locator('del')).toHaveText('gone')

    // Lazy blockquote continuation folds the bare line into the quote; a later
    // `>` line continues the SAME quote instead of starting a second one.
    await expect(preview.locator('blockquote')).toHaveCount(1)
    await expect(preview.locator('blockquote')).toContainText('second')
    await expect(preview.locator('blockquote')).toContainText('third')

    // mailto autolink.
    await expect(preview.locator('a[href="mailto:test@example.com"]')).toHaveCount(1)

    // Raw HTML stays literal text; no script element is created.
    await expect(preview.locator('script')).toHaveCount(0)
    await expect(preview).toContainText('<script>alert(1)</script>')
  })
})
