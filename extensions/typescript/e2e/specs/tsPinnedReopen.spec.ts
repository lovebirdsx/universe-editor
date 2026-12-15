/*---------------------------------------------------------------------------------------------
 *  Keep-alive pin reopen regression: closing the last open file pins it on the
 *  server; an external write changes the file while closed, and reopening creates
 *  a fresh Monaco model whose version restarts at 1. The server must still get
 *  the new full text — otherwise a code-action range on the new text overflows
 *  tsserver's stale line table and throws `TypeScript Server Error (Debug
 *  Failure. False expression)` from computePositionOfLineAndCharacter.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../fixtures/typescriptApp.js'

const BEFORE = [
  'interface Config {',
  '  Target: string',
  '  IsEnabled: boolean',
  '  VeryLongPropertyNameForSemanticTokenOverflow: string',
  '}',
  '',
  'export function demo(input: number): number {',
  '  const value = input + 1',
  '  return value',
  '}',
  '',
].join('\n')

const AFTER = [
  'interface Config {',
  '  Target: string',
  '  IsEnabled: boolean',
  '  x: number',
  '}',
  '',
  'export function demo(input: number): number {',
  '  const value = computeSomethingWithAVeryLongName(input, 1234567890, 1234567890, 1234567890, 1234567890, 1234567890)',
  '  return value',
  '}',
  '',
].join('\n')

test.use({
  workspaceSeeder: {
    seed(dir) {
      writeFileSync(join(dir, 'reopen.ts'), BEFORE)
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
      )
    },
  },
})

test('keep-alive pin reopen after external edit syncs full text before code actions @regression', async ({
  page,
  workbench,
  launchWorkspace,
}, testInfo) => {
  test.slow()
  if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  const file = launchWorkspace.file('reopen.ts')
  try {
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()
    await page.evaluate((path) => window.__E2E__!.openFileUri(path), file)
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20000 })
      .toBe('typescript')
    const uri = await page.evaluate(() => window.__E2E__!.getActiveEditorUri())
    if (!uri) throw new Error('reopen.ts 未打开')

    await expect
      .poll(
        async () => {
          const debug = await page.evaluate(
            (u) => window.__E2E__!.getSemanticTokenDebug(u, 2, 3),
            uri,
          )
          return (debug.directTokenCount ?? 0) > 0
        },
        { timeout: 30000 },
      )
      .toBe(true)

    // Last open file of the project → closing pins it server-side (no didClose).
    await workbench.runCommand('workbench.action.closeActiveEditor')
    await expect.poll(() => workbench.getActiveEditorUri(), { timeout: 10000 }).toBeUndefined()
    await page.waitForTimeout(300)

    // External tool rewrites the file while it is closed (no Monaco model).
    writeFileSync(file, AFTER)

    await page.evaluate((path) => window.__E2E__!.openFileUri(path), file)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorText()), {
        timeout: 20000,
      })
      .toContain('computeSomethingWithAVeryLongName')
    const reopenedUri = await page.evaluate(() => window.__E2E__!.getActiveEditorUri())
    if (!reopenedUri) throw new Error('reopen.ts 重新打开失败')

    await expect
      .poll(
        async () => {
          const debug = await page.evaluate(
            (u) => window.__E2E__!.getSemanticTokenDebug(u, 8, 10),
            reopenedUri,
          )
          return (debug.directTokenCount ?? 0) > 0
        },
        { timeout: 30000 },
      )
      .toBe(true)

    // Column 100 is valid in the new long line 8 but past the old line 8 end.
    const actions = await page.evaluate(
      (u) =>
        window.__E2E__!.getCodeActions(u, {
          startLineNumber: 8,
          endLineNumber: 8,
          startColumn: 100,
          endColumn: 100,
        }),
      reopenedUri,
    )
    expect(Array.isArray(actions)).toBe(true)

    const observed = await page.evaluate(() => ({
      notifications: window.__E2E__!.getNotifications(),
      unhandled: window.__E2E__!.getExtHostUnhandledRejections(),
      output: window
        .__E2E__!.getOutputChannelNames()
        .map((name) => ({ name, text: window.__E2E__!.getOutputChannelContent(name) })),
    }))
    await testInfo.attach('全部错误通道', {
      body: JSON.stringify({ errors, ...observed }, null, 2),
      contentType: 'application/json',
    })
    expect(JSON.stringify({ errors, ...observed })).not.toMatch(
      /TypeScript Server Error|Invalid Semantic Tokens Data From Extension/,
    )
  } finally {
    await testInfo.attach('页面错误', {
      body: JSON.stringify(errors, null, 2),
      contentType: 'application/json',
    })
  }
})
