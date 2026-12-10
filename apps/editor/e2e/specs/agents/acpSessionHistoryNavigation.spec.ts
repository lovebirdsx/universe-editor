/*---------------------------------------------------------------------------------------------
 *  Session editor history navigation (@regression).
 *
 *  Repro: open a text file, open an ACP session tab, GoBack to the file — then
 *  GoForward must return to the session even after the record-suppression
 *  window lapses. The file editor unmounts while the session is showing; its
 *  remounted cursor listener has never observed the file, so an unconditional
 *  pre-navigation flush used to record a phantom stop and clear the forward
 *  stack (Alt+Right did nothing).
 *--------------------------------------------------------------------------------------------*/

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rmSync, writeFileSync } from 'node:fs'
import { test, expect } from '../../fixtures/sharedApp.js'
import { mkTempDir } from '@universe-editor/e2e-harness'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

test.describe('session editor history navigation', () => {
  test('GoForward after GoBack returns to the session once the suppression window lapses @regression', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
      'echo',
      ECHO_AGENT_PATH,
    ] as const)

    const tmpDir = mkTempDir('universe-editor-session-history-')
    const file = join(tmpDir, 'a.txt')
    writeFileSync(file, 'content of a\n')

    try {
      await page.evaluate((p) => window.__E2E__!.openFileUri(p, { pinned: true }), file)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
          timeout: 10000,
        })
        .toBe('file')

      await page.evaluate(
        () => void window.__E2E__!.runCommand('workbench.action.agent.newSession'),
      )
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getAcpSessionCount()), { timeout: 15000 })
        .toBe(1)
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
          timeout: 10000,
        })
        .toBe('acp.session')

      await workbench.runCommand('workbench.action.goBack')
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
          timeout: 10000,
        })
        .toBe('file')

      // Keep this wait above the 1000ms suppression window: it is the repro
      // condition (the file editor was remounted while the session was shown).
      await page.waitForTimeout(1500)
      await expect.poll(() => workbench.getContextKey<boolean>('canGoForward')).toBe(true)

      await workbench.runCommand('workbench.action.goForward')
      await expect
        .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), {
          timeout: 10000,
        })
        .toBe('acp.session')
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      } catch {
        /* best-effort */
      }
    }
  })
})
