/*---------------------------------------------------------------------------------------------
 *  Git Graph branch filter smoke test (@p1).
 *
 *  Picking two of three local branches in the toolbar popover replaces the graph
 *  query with their combined history: commits reachable only from the unselected
 *  branch disappear, the filter banner shows the selection, and the selection is
 *  restored from disk after a window reload.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '@playwright/test'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { seedBaselineUserData, mkTempDir } from '@universe-editor/e2e-harness'
import { closeApp, launchCoreGitApp } from '../../fixtures/coreGitApp.js'
import { evaluateWhenRestored } from '../../pages/WorkbenchPO.js'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim()
}

function makeUserDataDir(): string {
  const userDataDir = mkTempDir('universe-editor-e2e-ggbf-')
  seedBaselineUserData(userDataDir)
  return userDataDir
}

function commitFile(repoDir: string, name: string, content: string, subject: string): string {
  writeFileSync(join(repoDir, name), content, 'utf8')
  git(repoDir, 'add', '-A')
  git(repoDir, 'commit', '-m', subject)
  return git(repoDir, 'rev-parse', 'HEAD')
}

/** Three branches diverging from one base commit, each with its own tip commit. */
function makeRepo(): {
  repoDir: string
  baseHash: string
  featureHash: string
  releaseHash: string
  mainHash: string
} {
  const repoDir = realpathSync.native(mkTempDir('universe-editor-e2e-ggbf-repo-'))
  git(repoDir, 'init')
  git(repoDir, 'config', 'user.email', 'e2e@example.com')
  git(repoDir, 'config', 'user.name', 'E2E')
  const baseHash = commitFile(repoDir, 'base.ts', 'export const base = 1\n', 'base commit')
  git(repoDir, 'branch', '-M', 'main')

  git(repoDir, 'checkout', '-b', 'feature')
  const featureHash = commitFile(
    repoDir,
    'feature.ts',
    'export const feature = 1\n',
    'feature work',
  )

  git(repoDir, 'checkout', 'main')
  git(repoDir, 'checkout', '-b', 'release')
  const releaseHash = commitFile(
    repoDir,
    'release.ts',
    'export const release = 1\n',
    'release work',
  )

  git(repoDir, 'checkout', 'main')
  const mainHash = commitFile(repoDir, 'main.ts', 'export const main = 1\n', 'main work')
  return { repoDir, baseHash, featureHash, releaseHash, mainHash }
}

test.describe('@p1 git graph branch filter', () => {
  test('filters the graph to selected branches and restores the selection after reload', async () => {
    test.setTimeout(180_000)

    const userDataDir = makeUserDataDir()
    const { repoDir, baseHash, featureHash, releaseHash, mainHash } = makeRepo()
    const app = await launchCoreGitApp({ userDataDir, extraArgs: [repoDir] })

    try {
      let page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() =>
        Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
      )
      await evaluateWhenRestored(page)

      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getScmSourceControlCount()), {
          timeout: 60_000,
          message: 'git extension should register a source control',
        })
        .toBeGreaterThan(0)

      await page.evaluate(() => window.__E2E__!.runCommand('git-graph.view'))
      const editor = page.locator('[data-testid="gitGraph-editor"]')
      await expect(editor).toBeVisible()
      await expect(editor.locator(`[data-hash="${mainHash}"]`)).toContainText('main work', {
        timeout: 30_000,
      })

      await editor.getByTestId('gitGraph-branchFilter').click()
      const popover = page.getByTestId('gitGraph-branchFilterPopover')
      await expect(popover).toBeVisible()
      await popover.getByTestId('gitGraph-branchFilter-item-refs/heads/feature').click()
      await popover.getByTestId('gitGraph-branchFilter-item-refs/heads/release').click()

      await expect(editor.locator(`[data-hash="${featureHash}"]`)).toBeVisible({ timeout: 30_000 })
      await expect(editor.locator(`[data-hash="${releaseHash}"]`)).toBeVisible()
      await expect(editor.locator(`[data-hash="${baseHash}"]`)).toBeVisible()
      await expect(editor.locator(`[data-hash="${mainHash}"]`)).toHaveCount(0)

      const banner = editor.getByTestId('gitGraph-branchFilterBanner')
      await expect(banner).toBeVisible()
      await expect(banner).toContainText('feature')
      await expect(banner).toContainText('release')

      // Wait for the renderer's fire-and-forget storage write to reach state.json
      // before reloading the window.
      await expect
        .poll(
          () => {
            try {
              const state = JSON.parse(
                readFileSync(join(userDataDir, 'state.json'), 'utf8'),
              ) as Record<string, unknown>
              return JSON.stringify(state['gitGraph.branchFilters'] ?? null)
            } catch {
              return 'unreadable'
            }
          },
          { timeout: 10_000, message: 'branch filter should persist to state.json' },
        )
        .toContain('refs/heads/feature')

      const loaded = page.waitForEvent('load')
      void page
        .evaluate(() => void window.__E2E__!.runCommand('workbench.action.reloadWindow'))
        .catch(() => {})
      await loaded
      page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() =>
        Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
      )
      await evaluateWhenRestored(page)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getScmSourceControlCount()), {
          timeout: 60_000,
          message: 'git extension should register a source control after reload',
        })
        .toBeGreaterThan(0)

      await page.evaluate(() => window.__E2E__!.runCommand('git-graph.view'))
      const restoredEditor = page.locator('[data-testid="gitGraph-editor"]')
      await expect(restoredEditor).toBeVisible()
      await expect(restoredEditor.getByTestId('gitGraph-branchFilterBanner')).toContainText(
        'feature',
        { timeout: 30_000 },
      )
      await expect(restoredEditor.locator(`[data-hash="${featureHash}"]`)).toBeVisible({
        timeout: 30_000,
      })
      await expect(restoredEditor.locator(`[data-hash="${releaseHash}"]`)).toBeVisible()
      await expect(restoredEditor.locator(`[data-hash="${baseHash}"]`)).toBeVisible()
      await expect(restoredEditor.locator(`[data-hash="${mainHash}"]`)).toHaveCount(0)
    } finally {
      await closeApp(app)
    }
  })
})
