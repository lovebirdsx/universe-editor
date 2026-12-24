/*---------------------------------------------------------------------------------------------
 *  Link details card in a reading surface (@p1).
 *
 *  Hovering a rendered link opens one window-level card; it can be entered to
 *  read long addresses, closes on Escape, and never blocks the link's click.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect, type SharedE2EFixtures } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'
import { hoverLinkDetails } from '../../pages/linkDetails.js'

const PREVIEW = '[data-testid="markdown-preview"]'
const CARD = '[data-link-details-card]'

function writeDoc(): string {
  const dir = mkTempDir('universe-editor-e2e-linkdetails-')
  const file = join(dir, 'links.md')
  const filler = Array.from({ length: 40 }, (_, i) => `filler paragraph ${i}`).join('\n\n')
  writeFileSync(
    file,
    [
      '# Links',
      '',
      '[site](https://example.com/docs)',
      '',
      '[jump](#section-two)',
      '',
      filler,
      '',
      '## section two',
      '',
      'Target paragraph.',
      '',
    ].join('\n'),
  )
  return file.replace(/\\/g, '/')
}

async function openPreview(page: Page, workbench: SharedE2EFixtures['workbench']): Promise<void> {
  await workbench.waitForRestored()
  const fsPath = writeDoc()
  await page.evaluate((p) => window.__E2E__!.openFileUri(p), fsPath)
  await expect
    .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'))
    .toBe('markdown')
  await workbench.runCommand('workbench.action.markdown.openPreview')
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 5000 })
    .toBe('markdown.preview')
}

test.describe('@p1 markdown preview — link details card', () => {
  test('shows details on hover, stays readable while entered, and closes on Escape', async ({
    page,
    workbench,
  }) => {
    await openPreview(page, workbench)
    const link = page.locator(`${PREVIEW} a`, { hasText: 'site' })
    await hoverLinkDetails(page, link, 'example.com')

    const card = page.locator(CARD)
    await expect(card).toBeVisible()
    await expect(card).toContainText('example.com')
    await expect(card).toContainText('https://example.com/docs')

    const box = await card.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.waitForTimeout(400)
    await expect(card).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(card).toBeHidden()
  })

  test('describes a heading link and lets the click reach its jump target', async ({
    page,
    workbench,
  }) => {
    await openPreview(page, workbench)
    const link = page.locator(`${PREVIEW} a`, { hasText: 'jump' })
    await hoverLinkDetails(page, link, 'section two')
    await expect(page.locator(CARD)).toContainText('section two')

    await link.click()
    await expect(page.locator(CARD)).toBeHidden()
    await expect
      .poll(() =>
        page.evaluate((sel) => (document.querySelector(sel) as HTMLElement).scrollTop, PREVIEW),
      )
      .toBeGreaterThan(0)
  })
})
