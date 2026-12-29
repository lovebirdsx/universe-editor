import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync } from 'node:fs'
import { test, expect } from '../../fixtures/electronApp.js'
import type { WorkbenchPO } from '../../pages/WorkbenchPO.js'

test.use({
  workspaceSeeder: {
    seed(dir: string) {
      mkdirSync(path.join(dir, 'dist'), { recursive: true })
      writeFileSync(path.join(dir, 'dist', 'seed.txt'), 'seed')
      mkdirSync(path.join(dir, 'packages'), { recursive: true })
      writeFileSync(path.join(dir, 'packages', 'seed.txt'), 'seed')
      mkdirSync(path.join(dir, '.vscode'), { recursive: true })
      writeFileSync(
        path.join(dir, '.vscode', 'settings.json'),
        JSON.stringify({ 'files.watcherExclude': { '**/packages/**': true } }),
      )
    },
  },
})

async function expand(workbench: WorkbenchPO, page: import('@playwright/test').Page, name: string) {
  await workbench.waitForRestored()
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.isWorkspaceWatchArmed()), { timeout: 10_000 })
    .toBe(true)
  const row = page.locator('[role="treeitem"]', { hasText: new RegExp(`^${name}$`) })
  await expect(row).toBeVisible({ timeout: 5000 })
  await row.click()
  await expect(page.locator('[role="treeitem"]', { hasText: /^seed\.txt$/ })).toBeVisible({
    timeout: 5000,
  })
}

test.describe('@p1 explorer default watch behaviour', () => {
  test('a build output directory is watched by default @regression', async ({
    workbench,
    page,
    launchWorkspace,
  }) => {
    await expand(workbench, page, 'dist')

    await fs.writeFile(launchWorkspace!.file('dist/built.js'), 'export {}\n')

    await expect(page.locator('[role="treeitem"]', { hasText: /^built\.js$/ })).toBeVisible({
      timeout: 5000,
    })
  })

  test('regaining window focus re-reads an explicitly excluded directory @regression', async ({
    workbench,
    page,
    launchWorkspace,
  }) => {
    await expand(workbench, page, 'packages')

    await fs.writeFile(launchWorkspace!.file('packages/late.txt'), 'late')
    const late = page.locator('[role="treeitem"]', { hasText: /^late\.txt$/ })
    await page.waitForTimeout(800)
    await expect(late).toHaveCount(0)

    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(late).toBeVisible({ timeout: 5000 })
  })

  test('a file written through the editor file service appears without a watcher event @regression', async ({
    workbench,
    page,
    launchWorkspace,
  }) => {
    await expand(workbench, page, 'packages')

    await page.evaluate(({ uri, text }) => window.__E2E__!.writeFileText(uri, text), {
      uri: pathToFileURL(launchWorkspace!.file('packages/from-editor.txt')).toString(),
      text: 'created via file service',
    })

    await expect(page.locator('[role="treeitem"]', { hasText: /^from-editor\.txt$/ })).toBeVisible({
      timeout: 5000,
    })
  })
})
