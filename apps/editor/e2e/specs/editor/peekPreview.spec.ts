/*---------------------------------------------------------------------------------------------
 *  References peek preview layout smoke (P1).
 *
 *  Guards the fix for the blank peek-preview pane. Monaco's `.preview.inline`
 *  container is `display:inline-block` (shrinks to content) and is sized only by
 *  the embedded editor inside it; our host editor's `automaticLayout: true` is
 *  inherited by that embedded editor, whose ResizeObserver then watches the very
 *  container it is supposed to fill — a feedback deadlock that collapses the
 *  preview to ~5×5px inside a correctly-sized SplitView slot. The bug reproduces
 *  reliably when the first reference lives in another file (its model must be read
 *  from disk async, so the preview loses the layout race). The CSS fix forces the
 *  container to fill its reliable SplitView slot, breaking the loop.
 *
 *  We open the peek via the CodeLens "N references" command path (the reproducing
 *  path) on a symbol whose first reference is cross-file, and assert the preview
 *  editor fills its slot in BOTH dimensions.
 *--------------------------------------------------------------------------------------------*/

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from '../../fixtures/coreTypescriptApp.js'

// `helper` is referenced from main.ts (cross-file) before its local use, so the
// peek's first/nearest reference resolves to a not-yet-open file — the case that
// forces the async model read and reliably reproduced the blank preview.
const LIB = [
  'export function helper(x: number): number {',
  '  return x + 1',
  '}',
  '',
  'export function useLocal(): number {',
  '  return helper(41)',
  '}',
  '',
].join('\n')

const MAIN = [
  'import { helper } from "./lib"',
  '',
  'export const a = helper(1)',
  'export const b = helper(2)',
  '',
].join('\n')

test.describe('@p1 references peek preview', () => {
  // Launch with the workspace pinned (positional argv) instead of a post-boot
  // openWorkspace: that swap restarts the extension host twice (workspace re-pin
  // + trust-flip revoke), and the slow respawn on contended CI runners raced the
  // CodeLens poll below into a timeout.
  test.use({
    workspaceSeeder: {
      seed(dir) {
        writeFileSync(join(dir, 'lib.ts'), LIB)
        writeFileSync(join(dir, 'main.ts'), MAIN)
        writeFileSync(
          join(dir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }, null, 2),
        )
      },
    },
  })

  test('preview editor fills its slot in both dimensions @regression', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    // Spawns a real tsserver; cold start is slow on contended CI runners.
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await page.evaluate(() => window.__E2E__!.updateConfigValue('editor.codeLens', true))
    // references CodeLens defaults to off (VSCode parity) — this spec drives the
    // peek by clicking one, so opt in explicitly.
    await page.evaluate(() =>
      window.__E2E__!.updateConfigValue('js/ts.referencesCodeLens.enabled', true),
    )

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('lib.ts'),
    )

    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20000 })
      .toBe('typescript')

    // Wait for the references CodeLens on `helper` (line 1) to render + resolve.
    await expect
      .poll(
        async () => {
          const lenses = await page.evaluate(() => window.__E2E__!.getRenderedCodeLenses())
          return lenses.find((l) => l.line === 1)?.commandId ?? ''
        },
        { timeout: 30000, intervals: [500, 1000, 1000, 2000] },
      )
      .toBe('editor.action.showReferences')

    // Open the peek by clicking the on-screen CodeLens (the path that reproduced).
    const lens = page.locator('.codelens-decoration a', { hasText: 'reference' }).first()
    await expect(lens).toBeVisible({ timeout: 15000 })
    await lens.click()

    // The embedded preview editor must fill its SplitView slot in BOTH width and
    // height — not collapse to the ~5×5px deadlock. Poll through mount + async
    // model resolve + layout settle.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const zone = document.querySelector('.reference-zone-widget')
            if (!zone) return { filled: false, previewWidth: -1, previewHeight: -1, slotWidth: -1 }
            const preview = zone.querySelector('.preview .monaco-editor') as HTMLElement | null
            const slot = zone.querySelector('.split-view-view') as HTMLElement | null
            const previewWidth = preview?.offsetWidth ?? -1
            const previewHeight = preview?.offsetHeight ?? -1
            const slotWidth = slot?.offsetWidth ?? -1
            return {
              previewWidth,
              previewHeight,
              slotWidth,
              filled: slotWidth > 200 && previewWidth >= slotWidth - 4 && previewHeight > 200,
            }
          }),
        { timeout: 15000, intervals: [250, 500, 500, 1000] },
      )
      .toMatchObject({ filled: true })
  })

  test('Vim motions move the focused reference, fold groups and follow Enter', async ({
    page,
    workbench,
    launchWorkspace,
  }) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    await workbench.waitForRestored()
    await page.evaluate(() => window.__E2E__!.updateConfigValue('editor.codeLens', true))
    await page.evaluate(() =>
      window.__E2E__!.updateConfigValue('js/ts.referencesCodeLens.enabled', true),
    )

    await page.evaluate(
      (fsPath) => window.__E2E__!.openFileUri(fsPath),
      launchWorkspace.file('lib.ts'),
    )

    await expect
      .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20000 })
      .toBe('typescript')

    // Wait for tsserver to resolve the references CodeLens, so the provider is
    // warm before we ask for references directly.
    await expect
      .poll(
        async () => {
          const lenses = await page.evaluate(() => window.__E2E__!.getRenderedCodeLenses())
          return lenses.find((l) => l.line === 1)?.commandId ?? ''
        },
        { timeout: 30000, intervals: [500, 1000, 1000, 2000] },
      )
      .toBe('editor.action.showReferences')

    // Open the peek through the command path: clicking the CodeLens leaves focus
    // on the lens itself, so the tree never owns the keyboard.
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 17)))
      .toBe(true)
    await page.evaluate(
      () => void window.__E2E__!.runCommand('editor.action.referenceSearch.trigger'),
    )

    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.isReferencePeekFocused()), {
        timeout: 15000,
        intervals: [250, 500, 500, 1000],
      })
      .toBe(true)

    // Wait for the peek to mount and land focus on a leaf reference.
    await expect
      .poll(
        () =>
          page.evaluate(async () => (await window.__E2E__!.getReferencePeekState())?.focusedLine),
        { timeout: 15000, intervals: [250, 500, 500, 1000] },
      )
      .toEqual(expect.any(Number))

    const initial = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    expect(initial?.previewLine).toBe(initial?.focusedLine)
    expect(initial?.previewUri).toBe(initial?.focusedUri)

    // `helper` has references in lib.ts (below the declaration) and main.ts.
    // The peek starts on the nearest one, so j must move to a different line.
    await page.keyboard.press('j')
    await expect
      .poll(
        () =>
          page.evaluate(async () => (await window.__E2E__!.getReferencePeekState())?.focusedLine),
        { timeout: 10000 },
      )
      .not.toBe(initial?.focusedLine)

    const moved = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    expect(moved?.previewLine).toBe(moved?.focusedLine)
    expect(moved?.previewUri).toBe(moved?.focusedUri)

    await page.keyboard.press('k')
    await expect
      .poll(
        () =>
          page.evaluate(async () => (await window.__E2E__!.getReferencePeekState())?.focusedLine),
        { timeout: 10000 },
      )
      .toBe(initial?.focusedLine)

    const back = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    expect(back?.previewLine).toBe(back?.focusedLine)

    // Vim's window-capture dispatcher is registered before this contribution.
    // With focus in the peek tree the host editor has no text focus, so Vim must
    // yield and the bare j must still move the tree. Unit tests cannot exercise
    // that ordering between the two window listeners.
    await page.evaluate(() => window.__E2E__!.updateConfigValue('vim.enabled', true))
    await expect.poll(() => workbench.getContextKey<boolean>('vimEnabled')).toBe(true)
    const beforeVim = await page.evaluate(
      async () => (await window.__E2E__!.getReferencePeekState())?.focusedLine,
    )
    expect(typeof beforeVim).toBe('number')

    await page.keyboard.press('j')
    await expect
      .poll(
        async () => {
          const state = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
          return (
            typeof state?.focusedLine === 'number' &&
            state.focusedLine !== beforeVim &&
            state.previewLine === state.focusedLine &&
            state.previewUri === state.focusedUri
          )
        },
        { timeout: 10000 },
      )
      .toBe(true)

    const withVim = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    expect(withVim?.focusedLine).not.toBe(beforeVim)
    expect(withVim?.previewLine).toBe(withVim?.focusedLine)
    expect(withVim?.previewUri).toBe(withVim?.focusedUri)

    await page.keyboard.press('k')
    await expect
      .poll(
        async () => {
          const state = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
          if (state === undefined) return false
          return (
            state.focusedLine === beforeVim &&
            state.previewLine === state.focusedLine &&
            state.previewUri === state.focusedUri
          )
        },
        { timeout: 10000 },
      )
      .toBe(true)

    // List-surface motions (not the bare hjkl bridge): G/gg and a count. Group
    // headers have a uri but no line; a leaf must keep the preview in sync.
    const focusKey = (state: { focusedUri?: string; focusedLine?: number } | undefined): string =>
      `${state?.focusedUri ?? ''}#${state?.focusedLine ?? ''}`
    const vimBaseline = focusKey(withVim)
    expect(withVim?.focusedLine).toEqual(expect.any(Number))
    await page.keyboard.press('G')
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const state = await window.__E2E__!.getReferencePeekState()
            return `${state?.focusedUri ?? ''}#${state?.focusedLine ?? ''}`
          }),
        { timeout: 10000 },
      )
      .not.toBe(vimBaseline)
    const atLast = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    if (atLast?.focusedLine !== undefined) {
      expect(atLast.previewLine).toBe(atLast.focusedLine)
      expect(atLast.previewUri).toBe(atLast.focusedUri)
    }
    expect(atLast?.focusedCollapsible).toBe(true)
    const collapsedBefore = atLast?.focusedCollapsed
    await page.keyboard.press('z')
    await page.keyboard.press('a')
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.__E2E__!.getReferencePeekState()))?.focusedCollapsed,
        { timeout: 10000 },
      )
      .not.toBe(collapsedBefore)
    await page.keyboard.press('z')
    await page.keyboard.press('a')
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.__E2E__!.getReferencePeekState()))?.focusedCollapsed,
        { timeout: 10000 },
      )
      .toBe(collapsedBefore)

    const lastKey = focusKey(atLast)
    await page.keyboard.press('g')
    await page.keyboard.press('g')
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const state = await window.__E2E__!.getReferencePeekState()
            return `${state?.focusedUri ?? ''}#${state?.focusedLine ?? ''}`
          }),
        { timeout: 10000 },
      )
      .not.toBe(lastKey)
    const atFirst = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    if (atFirst?.focusedLine !== undefined) {
      expect(atFirst.previewLine).toBe(atFirst.focusedLine)
      expect(atFirst.previewUri).toBe(atFirst.focusedUri)
    }

    const firstKey = focusKey(atFirst)
    await page.keyboard.press('2')
    await page.keyboard.press('j')
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const state = await window.__E2E__!.getReferencePeekState()
            return `${state?.focusedUri ?? ''}#${state?.focusedLine ?? ''}`
          }),
        { timeout: 10000 },
      )
      .not.toBe(firstKey)

    await page.keyboard.press('Escape')
    await expect
      .poll(() => page.locator('.reference-zone-widget').isVisible(), { timeout: 10000 })
      .toBe(false)

    // Reopen and follow the focused reference through the Vim surface's Enter.
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.setActiveEditorCursor(1, 17)))
      .toBe(true)
    await page.evaluate(
      () => void window.__E2E__!.runCommand('editor.action.referenceSearch.trigger'),
    )
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.isReferencePeekFocused()), {
        timeout: 15000,
        intervals: [250, 500, 500, 1000],
      })
      .toBe(true)
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.__E2E__!.getReferencePeekState()))?.focusedLine,
        { timeout: 15000 },
      )
      .toEqual(expect.any(Number))
    const enterTarget = await page.evaluate(() => window.__E2E__!.getReferencePeekState())
    expect(enterTarget?.focusedUri).toEqual(expect.any(String))

    await page.keyboard.press('Enter')
    await expect
      .poll(() => page.locator('.reference-zone-widget').isVisible(), { timeout: 10000 })
      .toBe(false)
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorUri()), { timeout: 10000 })
      .toContain(enterTarget?.focusedUri?.split('/').pop())
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorCursor()?.lineNumber), {
        timeout: 10000,
      })
      .toBe(enterTarget?.focusedLine)
  })
})
