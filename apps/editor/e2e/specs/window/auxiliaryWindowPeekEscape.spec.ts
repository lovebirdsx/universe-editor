/*---------------------------------------------------------------------------------------------
 *  Escape closes the references peek inside an auxiliary editor window.
 *
 *  Electron reports `document.hasFocus() === true` for the main document and every
 *  auxiliary `about:blank` document in the same renderer. Monaco's multi-window
 *  `getActiveDocument()` used to return the first document reporting focus (always
 *  the main window), so auxiliary editors never reported `editorTextFocus`. With
 *  the EditContext host also counted as an input (`inputFocus`), the peek's Escape
 *  binding (`referenceSearchVisible && (editorTextFocus || !inputFocus)`) matched
 *  nothing and the peek could not be dismissed from the host editor.
 *
 *  Guarded by the `lastFocusedWindowId` tracking in patches/monaco-editor.
 *--------------------------------------------------------------------------------------------*/

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'
import { auxWindows, waitForAuxWindow } from '../../pages/auxiliaryWindow.js'

const CHANNELS = [
  'export interface IRenderChannel {',
  '  readonly name: string',
  '  dispose(): void',
  '}',
  '',
  'export class RenderChannel implements IRenderChannel {',
  "  readonly name = 'channel'",
  '  dispose(): void {}',
  '}',
  '',
  'export const channel: IRenderChannel = new RenderChannel()',
  '',
].join('\n')

/** `IRenderChannel` starts at column 18 (`export interface ` is 17 chars). */
const SYMBOL_POSITION = { line: 1, column: 18 } as const

test.describe('@p1 auxiliary window peek escape', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'channels.ts'), CHANNELS)
        writeFileSync(join(dir, 'other.ts'), 'export const other = 1\n')
        writeFileSync(
          join(dir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
        )
      },
    },
  })

  test('Escape closes the references peek in an auxiliary window @regression', async ({
    electronApp,
    workbench,
    page,
    launchWorkspace,
  }) => {
    // Spawns a real tsserver; cold start is slow on contended CI runners.
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('other.ts'),
    )
    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('channels.ts'),
    )
    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20_000 })
      .toBe('typescript')

    const uri = (await page.evaluate(() => window.__E2E__!.getActiveEditorUri())) as string
    await expect
      .poll(() => page.evaluate((u) => window.__E2E__!.getHover(u, 1, 18), uri), {
        timeout: 45_000,
      })
      .toContain('IRenderChannel')

    await page.evaluate(() => window.__E2E__!.updateConfigValue('vim.enabled', false))
    await expect.poll(() => workbench.getContextKey<boolean>('vimEnabled')).toBe(false)

    const child = await waitForAuxWindow(
      electronApp,
      workbench,
      'workbench.action.moveEditorToNewWindow',
    )
    await expect(child.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 })
    await child.bringToFront()
    await child.locator('.monaco-editor').first().click()

    expect(
      await page.evaluate(
        ([line, column]) => window.__E2E__!.setActiveEditorSelection(line, column, line, column),
        [SYMBOL_POSITION.line, SYMBOL_POSITION.column] as const,
      ),
    ).toBe(true)
    await child.keyboard.press('Shift+F12')
    const peek = child.locator('.reference-zone-widget')
    await expect(peek).toBeVisible({ timeout: 30_000 })

    // 从宿主输入框按 Escape，而不是从有独立关闭键的引用树按。
    const editorInput = child
      .getByRole('textbox', { name: 'Editor content', exact: true })
      .and(child.locator(':not(.reference-zone-widget *)'))
    await editorInput.focus()
    await expect(editorInput).toBeFocused()
    await child.keyboard.press('Escape')
    await expect(peek).toBeHidden({ timeout: 15_000 })
  })

  /**
   * Restored auxiliary windows register with monaco during workspace restore,
   * before monaco itself initializes. The global ContextKeyService used to miss
   * their FOCUS_IN listener, so `inputFocus` stayed true and the peek's Escape
   * rule (`editorTextFocus || !inputFocus`) failed while the reference tree had
   * focus. Vim is enabled here to match the reported workspace.
   */
  test.describe('restored auxiliary window', () => {
    test.use({
      workspaceSeeder: {
        seed(dir) {
          writeFileSync(join(dir, 'channels.ts'), CHANNELS)
          writeFileSync(join(dir, 'other.ts'), 'export const other = 1\n')
          writeFileSync(
            join(dir, 'tsconfig.json'),
            JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
          )
          mkdirSync(join(dir, '.universe-editor'), { recursive: true })
          writeFileSync(
            join(dir, '.universe-editor', 'settings.json'),
            JSON.stringify({ 'vim.enabled': true }),
          )
        },
      },
    })

    test('Escape closes the references peek in a restored auxiliary window @regression', async ({
      electronApp,
      workbench,
      page,
      launchWorkspace,
    }) => {
      test.slow()
      if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
      await workbench.waitForRestored()

      await page.evaluate(
        (fsPath) => window.__E2E__!.openFileUri(fsPath),
        launchWorkspace.file('other.ts'),
      )
      await page.evaluate(
        (fsPath) => window.__E2E__!.openFileUri(fsPath),
        launchWorkspace.file('channels.ts'),
      )
      await expect
        .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20_000 })
        .toBe('typescript')
      await expect.poll(() => workbench.getContextKey<boolean>('vimEnabled')).toBe(true)

      const uri = (await page.evaluate(() => window.__E2E__!.getActiveEditorUri())) as string
      await expect
        .poll(() => page.evaluate((u) => window.__E2E__!.getHover(u, 1, 18), uri), {
          timeout: 45_000,
        })
        .toContain('IRenderChannel')

      await waitForAuxWindow(electronApp, workbench, 'workbench.action.moveEditorToNewWindow')
      await expect.poll(async () => (await auxWindows(page)).length).toBe(1)

      // Reload with the auxiliary window persisted: restore registers it with
      // monaco before the first editor mounts (and monaco initializes).
      const restoredWindowPromise = electronApp.waitForEvent('window')
      await workbench.waitForRestartRestore()
      const child = await restoredWindowPromise
      await child.waitForLoadState('domcontentloaded')
      await expect(child.locator('[data-testid="part-editorArea"]')).toBeVisible({
        timeout: 30_000,
      })
      await expect.poll(async () => (await auxWindows(page)).length, { timeout: 15_000 }).toBe(1)

      // Focus something editable in the main document first: the restored
      // auxiliary document must be able to reset `inputFocus` afterwards.
      await workbench.editor.monacoEditor.click()

      await child.bringToFront()
      await expect(child.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 })
      await child.locator('.monaco-editor').first().click()

      expect(
        await page.evaluate(
          ([line, column]) => window.__E2E__!.setActiveEditorSelection(line, column, line, column),
          [SYMBOL_POSITION.line, SYMBOL_POSITION.column] as const,
        ),
      ).toBe(true)
      await child.keyboard.press('Shift+F12')
      const peek = child.locator('.reference-zone-widget')
      await expect(peek).toBeVisible({ timeout: 30_000 })
      // The peek moves focus into the reference tree; Escape then relies on
      // `!inputFocus` rather than `editorTextFocus`.
      await expect
        .poll(() => child.evaluate(() => document.activeElement?.closest('.ref-tree') != null))
        .toBe(true)
      await child.keyboard.press('Escape')
      await expect(peek).toBeHidden({ timeout: 15_000 })
    })
  })
})
