import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { test, expect } from '../../fixtures/electronApp.js'

test.use({
  workspaceSeeder: {
    seed(dir: string) {
      mkdirSync(path.join(dir, 'generated'), { recursive: true })
      writeFileSync(path.join(dir, 'generated', 'seed.ts'), '')
      mkdirSync(path.join(dir, '.vscode'), { recursive: true })
      writeFileSync(
        path.join(dir, '.vscode', 'settings.json'),
        JSON.stringify({ 'files.watcherExclude': { '**/generated/**': true } }),
      )
    },
  },
})

test.describe('explorer session-reported files', () => {
  test('a file reported by the session tracker appears without a watcher event', async ({
    workbench,
    page,
    launchWorkspace,
  }) => {
    await workbench.waitForRestored()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.isWorkspaceWatchArmed()), { timeout: 10_000 })
      .toBe(true)

    const generated = page.locator('[role="treeitem"]', { hasText: /^generated$/ })
    await expect(generated).toBeVisible({ timeout: 5000 })
    await generated.click()
    await expect(page.locator('[role="treeitem"]', { hasText: /^seed\.ts$/ })).toBeVisible({
      timeout: 5000,
    })

    const created = launchWorkspace!.file('generated/agent-created.ts')
    await fs.writeFile(created, 'export const created = true\n')
    const row = page.locator('[role="treeitem"]', { hasText: /^agent-created\.ts$/ })
    // Give the (excluded) watcher a beat: the file must stay invisible until
    // the session reports it, otherwise this would pass on a watcher event.
    await page.waitForTimeout(300)
    await expect(row).toHaveCount(0)

    await page.evaluate(
      (file) =>
        window.__E2E__!.sessionChangesRecord('explorer-e2e', file, 'tool-create', [], {
          created: true,
        }),
      created,
    )

    await expect(row).toBeVisible({ timeout: 5000 })
  })
})
