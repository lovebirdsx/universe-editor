/*---------------------------------------------------------------------------------------------
 *  Vim Terminal Normal Mode (@p1).
 *
 *  Proves the whole loop against a real pty: Esc enters Normal from the shell,
 *  the virtual cursor moves over the scrollback (j/k/w/gg/G), `V` selects whole
 *  lines and `y` copies them into the OS clipboard while staying in Normal, `/`
 *  searches the buffer, and i / Ctrl+Shift+\ switch between the two modes.
 *
 *  Cold-start fixture: the terminal pty (and the xterm holder that owns the
 *  scrollback) lives for the main-process terminal instance, which window reload
 *  cannot reset.
 *--------------------------------------------------------------------------------------------*/

import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/electronApp.js'
import { setVimEnabled } from '../../pages/vimHelpers.js'

const OUTPUT_MARKER = '__E2E_VIM_TERMINAL_OUTPUT__'
const INSERT_MARKER = '__E2E_VIM_TERMINAL_INSERT__'
const CLIPBOARD_SENTINEL = '__E2E_VIM_TERMINAL_SENTINEL__'

/**
 * Absolute buffer line at the top of the xterm viewport, read through the
 * `terminalViewportY` probe. The DOM renderer scrollbar is virtual, so the
 * `.xterm-viewport` `scrollTop` stays 0 regardless of the actual position.
 */
async function viewportY(page: Page, id: string): Promise<number> {
  return page.evaluate((terminalId) => window.__E2E__!.terminalViewportY(terminalId), id)
}

/** Virtual Vim cursor / Visual state, read from the terminal controller. */
async function vimState(page: Page, id: string) {
  return page.evaluate((terminalId) => window.__E2E__!.terminalVimState(terminalId), id)
}

async function cursorLine(page: Page, id: string): Promise<number> {
  return (await vimState(page, id))?.cursor.line ?? -1
}

test.describe('@p1 vim terminal normal mode', () => {
  // @serial: the yank step writes and reads the OS clipboard, which parallel
  // workers would clobber.
  test('Esc, cursor motions, Visual yank, search and return to the shell @serial', async ({
    page,
    electronApp,
    workbench,
  }) => {
    test.slow()
    await workbench.waitForRestored()
    await workbench.waitForBootstrapFocusSettled()

    const id = await page.evaluate(() => window.__E2E__!.terminalCreateInWorkspace())
    if (id === null) throw new Error('terminal was not created')

    await workbench.runCommand('workbench.action.terminal.toggleTerminal')
    await workbench.panel.waitForVisible()
    await workbench.panel.waitForActiveTab('workbench.view.terminal')
    await page.locator(`[data-terminal-id="${id}"] .xterm-rows`).waitFor({ state: 'attached' })

    await setVimEnabled(page, true)
    await workbench.runCommand('workbench.action.terminal.focus')
    await expect.poll(() => workbench.getFocusedTerminalId(), { timeout: 10_000 }).toBe(id)
    await expect.poll(() => workbench.getContextKey<boolean>('terminalFocus')).toBe(true)

    // More lines than any panel viewport, so scroll assertions have room.
    const commands = Array.from({ length: 120 }, (_, i) => `echo ${OUTPUT_MARKER}${i}`).join('; ')
    await page.evaluate(
      ([terminalId, command]) => window.__E2E__!.terminalInput(terminalId!, `${command}\r`),
      [id, commands] as const,
    )
    await expect
      .poll(
        () => page.evaluate((terminalId) => window.__E2E__!.terminalReadBuffer(terminalId), id),
        {
          timeout: 15_000,
        },
      )
      .toContain(`${OUTPUT_MARKER}119`)

    const terminalHost = page.locator(`[data-terminal-id="${id}"]`)

    await test.step('Esc on the shell prompt enters Normal mode', async () => {
      await page.keyboard.press('Escape')
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
      await expect(terminalHost).toHaveAttribute('data-vim-normal', 'true')

      const state = await vimState(page, id)
      expect(state).not.toBeNull()
      expect(state!.normal).toBe(true)
      expect(state!.cursor.line).toBeGreaterThan(0)
    })

    await test.step('j/k/w/gg/G move the virtual cursor over the scrollback', async () => {
      await page.keyboard.press('G')
      await expect.poll(() => viewportY(page, id)).toBeGreaterThan(0)
      await expect.poll(() => cursorLine(page, id)).toBeGreaterThan(100)

      const atBottom = await cursorLine(page, id)
      await page.keyboard.press('k')
      await expect.poll(() => cursorLine(page, id)).toBe(atBottom - 1)

      await page.keyboard.press('g')
      await page.keyboard.press('g')
      await expect.poll(() => cursorLine(page, id)).toBe(1)
      await expect.poll(() => viewportY(page, id)).toBe(0)

      await page.keyboard.press('w')
      await expect
        .poll(async () => (await vimState(page, id))?.cursor.column ?? 0)
        .toBeGreaterThan(1)
    })

    await test.step('/ searches the scrollback and stays in Normal', async () => {
      await page.keyboard.press('/')
      const search = page.getByTestId('terminal-search')
      await expect(search).toBeVisible()

      await page.keyboard.type(OUTPUT_MARKER)
      await page.keyboard.press('Enter')
      await expect(search).toHaveCount(0)
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)

      // `n` must advance past the match the search landed on (a zero-length
      // search origin would silently restart at the buffer top and stay put).
      const firstMatch = await vimState(page, id)
      expect(firstMatch!.cursor.line).toBeGreaterThan(0)
      const firstKey = `${firstMatch!.cursor.line}:${firstMatch!.cursor.column}`
      await page.keyboard.press('n')
      await expect
        .poll(async () => {
          const state = await vimState(page, id)
          return state === null ? '' : `${state.cursor.line}:${state.cursor.column}`
        })
        .not.toBe(firstKey)
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
    })

    await test.step('m opens the terminal Copy / Paste menu and keeps Normal mode', async () => {
      await page.keyboard.press('m')
      const menu = page.getByRole('menu')
      await expect(menu).toHaveCount(1)
      await expect(page.getByRole('menuitem', { name: 'Copy' })).toBeVisible()

      await page.keyboard.press('Escape')
      await expect(menu).toHaveCount(0)
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
      await expect(terminalHost).toHaveAttribute('data-vim-normal', 'true')
    })

    await test.step('V + k + y yanks whole lines and stays in Normal', async () => {
      await electronApp.evaluate(
        ({ clipboard }, sentinel) => clipboard.writeText(sentinel),
        CLIPBOARD_SENTINEL,
      )

      // Pin the cursor to the last line so `V` + two `k`s has room to select
      // exactly three rows (the last output lines).
      await page.keyboard.press('G')
      await expect.poll(() => cursorLine(page, id)).toBeGreaterThan(2)
      await page.keyboard.press('V')
      await page.keyboard.press('k')
      await page.keyboard.press('k')

      const visual = await vimState(page, id)
      expect(visual!.visual?.mode).toBe('visual-line')

      await page.keyboard.press('y')

      await expect
        .poll(() => electronApp.evaluate(({ clipboard }) => clipboard.readText()), {
          timeout: 5000,
        })
        .not.toBe(CLIPBOARD_SENTINEL)
      const yanked = await electronApp.evaluate(({ clipboard }) => clipboard.readText())
      // Linewise yanks end with a newline: 3 selected rows -> 3 lines + tail.
      const lines = yanked.split('\n')
      expect(lines).toHaveLength(4)
      expect(lines[3]).toBe('')
      expect(yanked).toContain(OUTPUT_MARKER)

      // yank keeps the terminal in Normal (the cursor drops the selection).
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
      expect((await vimState(page, id))!.visual).toBeNull()
    })

    await test.step('Normal-mode Esc clears state without leaving Normal', async () => {
      await page.keyboard.press('Escape')
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
      await expect(terminalHost).toHaveAttribute('data-vim-normal', 'true')
    })

    await test.step('i leaves Normal and typed input reaches the shell', async () => {
      await page.keyboard.press('i')
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(false)

      await page.keyboard.type(`echo ${INSERT_MARKER}`)
      await page.keyboard.press('Enter')
      await expect
        .poll(
          () => page.evaluate((terminalId) => window.__E2E__!.terminalReadBuffer(terminalId), id),
          { timeout: 10_000 },
        )
        .toContain(INSERT_MARKER)
    })

    await test.step('Ctrl+Shift+\\ is still an explicit way into Normal', async () => {
      await page.keyboard.press('Control+Shift+Backslash')
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(true)
      await page.keyboard.press('i')
      await expect.poll(() => workbench.getContextKey<boolean>('vimTerminalNormalMode')).toBe(false)
    })
  })
})
