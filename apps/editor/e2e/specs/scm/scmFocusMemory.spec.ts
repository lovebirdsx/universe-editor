/*---------------------------------------------------------------------------------------------
 *  Returning to the SCM view restores the focus context instead of always
 *  grabbing the commit box: the tree region survives a trip to the editor, the
 *  focused file row is restored, and the AI commit-message bridge still forces
 *  the input. Exercises the real LayoutService.focusView polling path.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/coreGitApp.js'
import {
  closeVimQuickPick,
  feedbackText,
  selectedTreeRow,
  setVimEnabled,
} from '../../pages/vimHelpers.js'

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'ignore'] })
}

/** Stable workspace id — must mirror main/storage.ts:workspaceIdFromUri. */
function workspaceIdFromFolder(folderFsPath: string): string {
  const path = folderFsPath.replace(/\\/g, '/')
  const uriString = 'file://' + (path.startsWith('/') ? path : '/' + path)
  return createHash('sha1').update(uriString).digest('hex').slice(0, 16)
}

function readWorkspaceBucket(
  userDataDir: string,
  folder: string,
): Record<string, unknown> | undefined {
  try {
    return JSON.parse(
      readFileSync(
        join(userDataDir, 'workspaces', `${workspaceIdFromFolder(folder)}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Base commit tracks all three files; only a.ts and b.ts are then modified. */
function seedRepo(dir: string): void {
  git(dir, 'init')
  git(dir, 'config', 'user.email', 'e2e@example.com')
  git(dir, 'config', 'user.name', 'E2E')
  writeFileSync(join(dir, 'a.ts'), 'const a = 1\n', 'utf8')
  writeFileSync(join(dir, 'b.ts'), 'const b = 1\n', 'utf8')
  writeFileSync(join(dir, 'clean.ts'), 'const clean = 1\n', 'utf8')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', 'base')
  writeFileSync(join(dir, 'a.ts'), 'const a = 2\n', 'utf8')
  writeFileSync(join(dir, 'b.ts'), 'const b = 2\n', 'utf8')
}

test.describe('@p1 SCM focus memory', () => {
  test.use({
    workspaceSeeder: {
      seed(dir: string) {
        seedRepo(dir)
      },
    },
  })

  test('restores the tree region and the focused file row; AI still forces the input', async ({
    workbench,
    page,
    launchWorkspace,
  }) => {
    test.setTimeout(120_000)
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')

    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await expect
      .poll(() => workbench.getScmSourceControlCount(), {
        timeout: 60_000,
        message: 'git extension should register a source control',
      })
      .toBeGreaterThan(0)

    const cleanPath = join(launchWorkspace.dir, 'clean.ts')
    const openClean = async (): Promise<void> => {
      await page.evaluate((path) => window.__E2E__!.openFileUri(path), cleanPath)
      await workbench.focusActiveEditorGroup()
    }

    // Enter SCM from the editor with no matching changes: falls back to the
    // commit input on a fresh session.
    await openClean()
    await workbench.runCommand('workbench.view.scm')

    const sideBar = page.locator('[data-testid="part-sidebar"]')
    const commitInput = sideBar.locator('textarea')
    const scmTree = sideBar.locator('[role="tree"]')
    const rowB = sideBar.locator('[role="treeitem"]').filter({ hasText: 'b.ts' })
    const rowA = sideBar.locator('[role="treeitem"]').filter({ hasText: 'a.ts' })

    await expect(commitInput).toBeFocused({ timeout: 10_000 })
    await expect(rowB).toHaveCount(1, { timeout: 60_000 })

    // A plain row click also opens the row's diff, and focus intentionally
    // follows into the editor (see scm/scmKeyboardContextMenu). The tree is
    // focused only for the instant between mousedown and that async open, so
    // wait for the navigation instead of asserting the tree kept focus.
    await rowB.click()
    await expect
      .poll(() => workbench.getActiveEditorUri(), {
        timeout: 10_000,
        message: 'clicking an SCM row should open its diff',
      })
      .toContain('b.ts')
    await openClean()

    await workbench.runCommand('workbench.view.scm')
    await expect(scmTree).toBeFocused({ timeout: 10_000 })
    await expect(rowB).toHaveAttribute('aria-selected', 'true')
    await expect(rowA).toHaveAttribute('aria-selected', 'false')

    // The input region is remembered too.
    await commitInput.click()
    await expect(commitInput).toBeFocused()
    await openClean()

    await workbench.runCommand('workbench.view.scm')
    await expect(commitInput).toBeFocused({ timeout: 10_000 })

    // The AI bridge explicitly asks for the commit input even with a tree focus.
    // Focus the tree directly: a plain row click would open b's diff and hand
    // focus to the editor before the bridge runs.
    await scmTree.focus()
    await expect(scmTree).toBeFocused()
    await workbench.runCommand('_workbench.revealScm')
    await expect(commitInput).toBeFocused({ timeout: 10_000 })
  })

  test('a reload with no editors restores the SCM tree focus and keeps Vim keys live', async ({
    workbench,
    page,
    electronApp,
    launchWorkspace,
  }) => {
    test.setTimeout(180_000)
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')

    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await setVimEnabled(page, true)
    await expect
      .poll(() => workbench.getScmSourceControlCount(), {
        timeout: 60_000,
        message: 'git extension should register a source control',
      })
      .toBeGreaterThan(0)

    // No editor open, SCM active in the sidebar and the tree focused: the
    // state that used to reload onto `document.body` with Vim disabled.
    await workbench.runCommand('workbench.action.closeAllEditors')
    await workbench.runCommand('workbench.view.scm')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveViewContainerId(0)))
      .toBe('workbench.view.scm')
    const sideBar = page.locator('[data-testid="part-sidebar"]')
    await expect(sideBar.locator('[role="treeitem"]').filter({ hasText: 'a.ts' })).toBeVisible({
      timeout: 60_000,
    })
    const scmTree = sideBar.locator('[role="tree"]')
    await expect(scmTree).toHaveCount(1)
    await scmTree.focus()
    await expect(scmTree).toHaveAttribute('data-focused', 'true')
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'))
      .toBe('workbench.view.scm.main')
    await expect.poll(() => selectedTreeRow(page).textContent()).toContain('a.ts')
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('list')

    // The active container, view focus memory and SCM tree region must all
    // reach the workspace bucket before the reload; the writes are
    // fire-and-forget (the active container one is debounced).
    const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'))
    await expect
      .poll(
        () => {
          const bucket = readWorkspaceBucket(userDataDir, launchWorkspace.dir)
          if (bucket === undefined) return false
          const activeContainer = JSON.stringify(bucket['workbench.views'] ?? null).includes(
            'workbench.view.scm',
          )
          const focusedView = bucket['workbench.focusedView'] === 'workbench.view.scm.main'
          const treeRegion = Object.entries(bucket).some(([key, value]) => {
            if (!key.startsWith('scm/focusState/')) return false
            if (value === null || typeof value !== 'object') return false
            const state = value as { region?: unknown; focusedPath?: unknown }
            return (
              state.region === 'tree' &&
              typeof state.focusedPath === 'string' &&
              state.focusedPath.replace(/\\/g, '/').endsWith('/a.ts')
            )
          })
          return activeContainer && focusedView && treeRegion
        },
        { timeout: 15_000, message: 'workspace state should persist before reloading' },
      )
      .toBe(true)

    await workbench.waitForRestartRestore()
    await workbench.waitForBootstrapFocusSettled()
    await expect
      .poll(() => workbench.getScmSourceControlCount(), {
        timeout: 60_000,
        message: 'git extension should register a source control after reload',
      })
      .toBeGreaterThan(0)
    expect(await workbench.getActiveEditorUri()).toBeUndefined()

    const restoredTree = page.locator('[data-testid="part-sidebar"] [role="tree"]').first()
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'), { timeout: 30_000 })
      .toBe('workbench.view.scm.main')
    await expect(restoredTree).toHaveAttribute('data-focused', 'true', { timeout: 30_000 })
    expect(
      await page.evaluate(() => document.activeElement?.closest('[role="tree"]') !== null),
    ).toBe(true)
    await expect.poll(() => selectedTreeRow(page).textContent()).toContain('a.ts')
    await expect.poll(() => workbench.getContextKey<string>('vimSurface')).toBe('list')

    // Leader reaches the command palette from the restored tree.
    await page.keyboard.press('Space')
    await page.keyboard.press('p')
    await workbench.quickInput.waitForVisible()
    await expect(workbench.quickInput.input).toBeFocused()
    await closeVimQuickPick(page, workbench)
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.closest('[role="tree"]') !== null))
      .toBe(true)

    // Bare list keys move the tree selection.
    await page.keyboard.press('j')
    await expect.poll(() => selectedTreeRow(page).textContent()).toContain('b.ts')

    // Esc cancels the pending leader instead of doing nothing.
    await page.keyboard.press('Space')
    await expect.poll(() => feedbackText(page)).toBeTruthy()
    await page.keyboard.press('Escape')
    await expect.poll(() => feedbackText(page)).toBeUndefined()
    await expect
      .poll(() => workbench.getContextKey<string>('focusedView'))
      .toBe('workbench.view.scm.main')
  })
})
