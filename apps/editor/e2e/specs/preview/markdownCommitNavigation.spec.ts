/*---------------------------------------------------------------------------------------------
 *  Markdown backticked commit hash navigation (@p1).
 *
 *  A short commit hash in inline code resolves against the workspace git repo:
 *  hovering shows the commit details card, clicking opens Git Graph at that row,
 *  an unknown hash warns, and F12 in the markdown source editor jumps as well.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { seedBaselineUserData, mkTempDir } from '@universe-editor/e2e-harness'
import { closeApp, launchCoreGitApp } from '../../fixtures/coreGitApp.js'
import { evaluateWhenRestored } from '../../pages/WorkbenchPO.js'
import { hoverLinkDetails } from '../../pages/linkDetails.js'
import { test, expect } from '@playwright/test'

const MISSING = 'deadbee'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim()
}

function makeUserDataDir(): string {
  const userDataDir = mkTempDir('universe-editor-e2e-mcn-')
  seedBaselineUserData(userDataDir)
  return userDataDir
}

function makeRepo(): { repoDir: string; docPath: string; firstHash: string; firstShort: string } {
  const repoDir = realpathSync.native(mkTempDir('universe-editor-e2e-mcn-repo-'))
  git(repoDir, 'init')
  git(repoDir, 'config', 'user.email', 'e2e@example.com')
  git(repoDir, 'config', 'user.name', 'E2E')
  writeFileSync(join(repoDir, 'a.ts'), 'const a = 1\n', 'utf8')
  git(repoDir, 'add', '-A')
  git(repoDir, 'commit', '-m', 'first')
  const firstHash = git(repoDir, 'rev-parse', 'HEAD')
  writeFileSync(join(repoDir, 'a.ts'), 'const a = 2\n', 'utf8')
  git(repoDir, 'add', '-A')
  git(repoDir, 'commit', '-m', 'second')
  const firstShort = firstHash.slice(0, 9)
  const docPath = join(repoDir, 'doc.md')
  writeFileSync(
    docPath,
    ['# Commit Doc', '', `See \`${firstShort}\` and \`${MISSING}\`.`, ''].join('\n'),
    'utf8',
  )
  return { repoDir, docPath, firstHash, firstShort }
}

async function launchRepo(repoDir: string) {
  const userDataDir = makeUserDataDir()
  const app = await launchCoreGitApp({ userDataDir, extraArgs: [repoDir] })
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() =>
    Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
  )
  await evaluateWhenRestored(page)
  await page.evaluate(() => window.__E2E__!.whenBootstrapFocusSettled())
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getScmSourceControlCount()), {
      timeout: 60_000,
      message: 'git extension should register a source control',
    })
    .toBeGreaterThan(0)
  return { app, page }
}

async function openPreview(page: Awaited<ReturnType<typeof launchRepo>>['page'], docPath: string) {
  await page.evaluate((p) => window.__E2E__!.openFileUri(p), docPath)
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('activeEditorLanguageId')), {
      timeout: 15_000,
    })
    .toBe('markdown')
  await page.evaluate(() => window.__E2E__!.runCommand('workbench.action.markdown.openPreview'))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
      timeout: 15_000,
    })
    .toBe('markdown.preview')
}

test.describe('@p1 markdown commit hash navigation', () => {
  test('hover card + click opens Git Graph at the commit, missing hash warns', async () => {
    test.setTimeout(120_000)
    const { repoDir, docPath, firstHash, firstShort } = makeRepo()
    const { app, page } = await launchRepo(repoDir)
    try {
      await openPreview(page, docPath)

      const link = page.locator('[data-testid="md-commit"]', { hasText: firstShort })
      const card = await hoverLinkDetails(page, link, firstHash.slice(0, 7))
      await expect(card).toContainText('first', { timeout: 30_000 })
      await expect(card).toContainText(firstHash.slice(0, 7))

      const bad = page.locator('[data-testid="md-commit"]', { hasText: MISSING })
      await hoverLinkDetails(page, bad, MISSING)
      await expect(card).toContainText('No commit found', { timeout: 30_000 })
      await bad.click()
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              window.__E2E__!.getNotifications().some((n) => n.message.includes('deadbee')),
            ),
          { timeout: 30_000 },
        )
        .toBe(true)

      await link.click()
      const editor = page.locator('[data-testid="gitGraph-editor"]')
      await expect(editor).toBeVisible()
      await expect(editor.locator(`[data-hash="${firstHash}"]`)).toHaveClass(/rowSelected/, {
        timeout: 30_000,
      })
      await expect(editor.getByTestId('gitGraph-scopeBanner')).toBeVisible()
    } finally {
      await closeApp(app)
    }
  })

  test('F12 on a backticked hash in the source editor opens Git Graph at that row', async () => {
    test.setTimeout(120_000)
    const { repoDir, docPath, firstHash } = makeRepo()
    const { app, page } = await launchRepo(repoDir)
    try {
      await page.evaluate((p) => window.__E2E__!.openFileUri(p), docPath)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('activeEditorLanguageId')), {
          timeout: 15_000,
        })
        .toBe('markdown')

      const uri = await page.evaluate(() => window.__E2E__!.getActiveEditorUri())
      expect(uri).toBeTruthy()
      await expect
        .poll(
          async () => {
            const uris = await page.evaluate(
              ({ uri, line, column }) => window.__E2E__!.getMarkdownDefinition(uri, line, column),
              { uri: uri!, line: 3, column: 8 },
            )
            return uris.some((u) => decodeURIComponent(u).includes(`commit=${firstHash}`))
          },
          { timeout: 30_000 },
        )
        .toBe(true)

      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.setActiveEditorCursor(3, 8)), {
          timeout: 15_000,
        })
        .toBe(true)
      await page.evaluate(() => window.__E2E__!.runCommand('editor.action.revealDefinition'))

      const editor = page.locator('[data-testid="gitGraph-editor"]')
      await expect(editor).toBeVisible({ timeout: 30_000 })
      await expect(editor.locator(`[data-hash="${firstHash}"]`)).toHaveClass(/rowSelected/, {
        timeout: 30_000,
      })
    } finally {
      await closeApp(app)
    }
  })
})
