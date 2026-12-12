/*---------------------------------------------------------------------------------------------
 *  Mermaid file-path references (@p1): a path inside a rendered label becomes a
 *  real anchor, opens the source at its line on click, and participates in the
 *  shared `f` / `Shift+F` link-hint gestures. The symbol half lives in
 *  mermaidSymbolLinks.spec.ts and needs the TypeScript workspace-symbol provider.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const FILE_LINK = '[data-testid="mermaid-filepath-link"]'
const PREVIEW = '[data-testid="markdown-preview"]'
const CONTROL_KEYS = new Set(['i', 'o', 'r', 'e'])

function writeWorkspace(): { readonly markdown: string; readonly source: string } {
  const dir = mkTempDir('universe-editor-e2e-mermaid-refs-')
  mkdirSync(join(dir, 'src'), { recursive: true })
  const source = join(dir, 'src', 'foo.ts')
  writeFileSync(source, 'export const foo = 1\nexport const bar = 2\n')
  // A bare filename resolves as a same-directory candidate, so it needs no
  // workspace-wide search (the shared fixture opens a file, not a folder).
  const bare = join(dir, 'bar.ts')
  writeFileSync(bare, 'export const one = 1\nexport const two = 2\n')
  const markdown = join(dir, 'diagram.md')
  writeFileSync(
    markdown,
    [
      '# Mermaid references',
      '',
      '```mermaid',
      'graph TD',
      '  A[Start] --> B["src/foo.ts:2"]',
      '  B --> C["bar.ts:1"]',
      '```',
      '',
    ].join('\n'),
  )
  return { markdown: markdown.replace(/\\/g, '/'), source: source.replace(/\\/g, '/') }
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
  await expect(page.locator(FILE_LINK)).toHaveCount(2, { timeout: 12_000 })
}

async function focusPreview(page: Page): Promise<void> {
  await page.locator(PREVIEW).click({ position: { x: 8, y: 8 } })
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewFocused')), {
      timeout: 5000,
    })
    .toBe(true)
}

/** Press `f` until the hint mode becomes visible; re-pressing while visible would filter. */
async function showLinkHints(page: Page, key: 'f' | 'Shift+F' = 'f'): Promise<void> {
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
        await page.keyboard.press(key)
        return page.evaluate(() => window.__E2E__!.getContextKey('markdownPreviewLinkHintsVisible'))
      },
      { timeout: 8000 },
    )
    .toBe(true)
}

/** The generated link hint among the diagram's fixed i/o/r/e control hints. */
async function readLinkHintLabel(page: Page): Promise<string> {
  const label = await page.evaluate(
    (controlKeys) => {
      const control = new Set(controlKeys)
      for (const el of Array.from(document.querySelectorAll('[data-testid="md-link-hint"]'))) {
        const value = el.getAttribute('data-link-label') ?? ''
        if (value.length > 0 && !control.has(value)) return value
      }
      return ''
    },
    [...CONTROL_KEYS],
  )
  expect(label.length).toBeGreaterThan(0)
  return label
}

/** The reveal is applied only after the editor mounts; asserting it also drains the open wait. */
async function expectFooOpenedAtLine2(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
    .toContain('/src/foo.ts')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber), {
      timeout: 10_000,
    })
    .toBe(2)
}

async function expectBareFileOpenedAtLine1(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10_000 })
    .toContain('/bar.ts')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorSelection()?.startLineNumber), {
      timeout: 10_000,
    })
    .toBe(1)
}

test.describe('mermaid reference links', () => {
  test('opens a path at its line and follows it via f / Shift+F @p1', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    const { markdown } = writeWorkspace()

    await openPreview(page, workbench, markdown)
    await page.locator(`${FILE_LINK}[data-path="src/foo.ts"]`).click()
    await expectFooOpenedAtLine2(page)

    // A bare filename resolves as a same-directory candidate and keeps the line.
    await openPreview(page, workbench, markdown)
    await page.locator(`${FILE_LINK}[data-path="bar.ts"]`).click()
    await expectBareFileOpenedAtLine1(page)

    // `f` hints include the reference anchor alongside the diagram controls.
    await openPreview(page, workbench, markdown)
    await focusPreview(page)
    await showLinkHints(page)
    const label = await readLinkHintLabel(page)
    await page.keyboard.press(label[0]!)
    await expectFooOpenedAtLine2(page)

    // Shift+F opens through the hint's synthetic Ctrl+click, creating a side group.
    await openPreview(page, workbench, markdown)
    const before = await workbench.getEditorGroupCount()
    await focusPreview(page)
    await showLinkHints(page, 'Shift+F')
    const sideLabel = await readLinkHintLabel(page)
    await page.keyboard.press(sideLabel[0]!)
    await expect
      .poll(() => workbench.getEditorGroupCount(), { timeout: 10_000 })
      .toBeGreaterThan(before)
    await expectFooOpenedAtLine2(page)
  })
})
