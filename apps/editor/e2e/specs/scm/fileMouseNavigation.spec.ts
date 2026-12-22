import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkTempDir, seedBaselineUserData } from '@universe-editor/e2e-harness'
import { closeApp, launchCoreGitApp } from '../../fixtures/coreGitApp.js'
import { evaluateWhenRestored, expectNoLeaks } from '../../pages/WorkbenchPO.js'
import { pressSideButton } from '../../pages/mouseHelpers.js'

const LINE_COUNT = 120
const FIRST_CHANGE_LINE = 40
const SECOND_CHANGE_LINE = 80

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

function makeBaseline(): string {
  return Array.from({ length: LINE_COUNT }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
}

function makeModified(): string {
  return Array.from({ length: LINE_COUNT }, (_, i) => {
    const lineNumber = i + 1
    return lineNumber === FIRST_CHANGE_LINE || lineNumber === SECOND_CHANGE_LINE
      ? `const line${lineNumber} = ${lineNumber} // CHANGED`
      : `const line${lineNumber} = ${lineNumber}`
  }).join('\n')
}

test.describe('@p1 file dirty-diff mouse navigation', () => {
  test('Alt + side buttons walk file changes', async () => {
    test.setTimeout(120_000)
    const userDataDir = mkTempDir('universe-editor-e2e-filemouse-')
    seedBaselineUserData(userDataDir)
    const repoDir = realpathSync.native(mkTempDir('universe-editor-e2e-filemouse-repo-'))
    git(repoDir, 'init')
    git(repoDir, 'config', 'user.email', 'e2e@example.com')
    git(repoDir, 'config', 'user.name', 'E2E')
    const filePath = join(repoDir, 'sample.ts')
    writeFileSync(filePath, makeBaseline(), 'utf8')
    git(repoDir, 'add', '-A')
    git(repoDir, 'commit', '-m', 'init')
    writeFileSync(filePath, makeModified(), 'utf8')

    const app = await launchCoreGitApp({ userDataDir, extraArgs: [repoDir] })
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await page.waitForFunction(() =>
        Boolean((window as unknown as Record<string, unknown>)['__E2E__']),
      )
      await evaluateWhenRestored(page)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getScmSourceControlCount()), {
          timeout: 60_000,
        })
        .toBeGreaterThan(0)

      await page.evaluate((path) => window.__E2E__!.openFileUri(path, { pinned: true }), filePath)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorText()), {
          timeout: 30_000,
        })
        .toBe(makeModified())
      await expect
        .poll(
          () =>
            page.evaluate(async () => {
              const uri = await window.__E2E__!.getActiveEditorUri()
              return uri ? window.__E2E__!.getDirtyDiffDecorationSummary(uri) : []
            }),
          { timeout: 30_000 },
        )
        .not.toHaveLength(0)

      const box = await page.getByTestId('file-editor').boundingBox()
      expect(box).toBeTruthy()
      const x = box!.x + box!.width * 0.3
      const y = box!.y + box!.height * 0.5
      const cdp = await page.context().newCDPSession(page)
      try {
        await pressSideButton(cdp, x, y, 'forward', 1, 0)
        await expect
          .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber), {
            timeout: 10_000,
          })
          .toBe(FIRST_CHANGE_LINE)

        await pressSideButton(cdp, x, y, 'forward', 1, 1)
        await expect
          .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber), {
            timeout: 10_000,
          })
          .toBe(SECOND_CHANGE_LINE)

        await pressSideButton(cdp, x, y, 'back', 1, 1)
        await expect
          .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber), {
            timeout: 10_000,
          })
          .toBe(FIRST_CHANGE_LINE)
      } finally {
        await cdp.detach()
      }
      await expectNoLeaks(page)
    } finally {
      await closeApp(app)
    }
  })
})
