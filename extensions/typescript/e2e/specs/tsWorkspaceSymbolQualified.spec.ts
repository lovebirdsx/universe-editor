/*---------------------------------------------------------------------------------------------
 *  Qualified workspace-symbol search (P1).
 *
 *  Ctrl+T (`#` picker) must accept `Container.Member` queries: only the leaf is
 *  sent to tsserver (navto returns nothing for dotted queries), and the picker
 *  re-applies the container to the reported `containerName` (transparent through
 *  the vendored TSLS patch). The fixture has two same-named methods so a broken
 *  filter would leave two rows and fail the count assertion.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../fixtures/typescriptApp.js'

const TARGET = 'UiRenderServiceAdapter.DispatchEvent'
const SOURCE = [
  'export class UiRenderServiceAdapter {',
  '  DispatchEvent(): void {}',
  '}',
  '',
  'export class OtherAdapter {',
  '  DispatchEvent(): void {}',
  '}',
  '',
].join('\n')

test.describe('@p1 typescript qualified workspace symbols', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'a.ts'), SOURCE)
        writeFileSync(
          join(dir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
        )
      },
    },
  })

  test('Ctrl+T resolves Container.Member to the single containing member', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    // Starts a real tsserver; cold start is slow on contended CI runners.
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('a.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20_000 })
      .toBe('typescript')
    // navto answers "No Project." until the project loads; poll the provider.
    await expect
      .poll(
        () => page.evaluate(() => window.__E2E__!.queryMarkdownWorkspaceSymbols('DispatchEvent')),
        { timeout: 30_000, intervals: [250, 500, 1000, 2000] },
      )
      .toContain('DispatchEvent')

    await page.evaluate(() => void window.__E2E__!.runCommand('workbench.action.showAllSymbols'))
    await workbench.quickInput.waitForVisible()
    await workbench.quickInput.input.fill(`#${TARGET}`)

    const rows = page.getByRole('option', { name: /DispatchEvent/ })
    await expect.poll(() => rows.count(), { timeout: 10_000 }).toBe(1)
    await expect(rows.first()).toContainText('UiRenderServiceAdapter')

    await workbench.quickInput.input.press('Enter')
    await workbench.quickInput.waitForHidden()

    await expect.poll(() => workbench.getActiveEditorUri()).toContain('a.ts')
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber ?? -1))
      .toBe(2)
  })
})
