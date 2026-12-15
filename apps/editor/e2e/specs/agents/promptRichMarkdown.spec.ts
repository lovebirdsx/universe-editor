/*---------------------------------------------------------------------------------------------
 *  Opt-in rich prompt layout smoke (@p1).
 *
 *  Covers the visual issues of the CM6 prompt: the caret at the start of an empty
 *  prompt used to be clipped by the scroller (negative half-width margin with no
 *  horizontal content padding), the line cursor was a 1.2px hairline instead of
 *  Monaco's 2px bar, a lone `*` was parsed as an empty list item and jumped
 *  indented, and submitting a multi-line prompt left the host pinned at the old
 *  height because `setState` discarded the queued height measurement.
 *--------------------------------------------------------------------------------------------*/

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures/sharedApp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ECHO_AGENT_PATH = resolve(__dirname, '../../../src/test-fixtures/echoAgent.cjs')

async function openRichPrompt(page: Page): Promise<void> {
  await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
  await page.evaluate(() => {
    window.__E2E__!.updateConfigValue('acp.prompt.richMarkdown.enabled', true)
    window.__E2E__!.updateConfigValue('acp.prompt.confirmShortFirstMessageLength', 0)
  })
  await page.evaluate(([id, p]) => window.__E2E__!.installAcpEchoAgent(id, p), [
    'echo',
    ECHO_AGENT_PATH,
  ] as const)
  await page.evaluate(() => void window.__E2E__!.runCommand('workbench.action.agent.newSession'))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getActiveEditorTypeId()), { timeout: 10000 })
    .toBe('acp.session')
  await expect(page.getByTestId('acp-prompt-drop-host')).toBeVisible({ timeout: 10000 })
  await expect(page.locator('[data-testid="acp-rich-prompt-editor"] .cm-editor')).toBeVisible({
    timeout: 10000,
  })
  await page.evaluate(() => void window.__E2E__!.runCommand('workbench.action.agent.focusInput'))
  await expect
    .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('acpPromptInputFocused')), {
      timeout: 5000,
    })
    .toBe(true)
}

function promptText(page: Page) {
  return page.evaluate(() => window.__E2E__!.getAcpPromptText())
}

function hostHeight(page: Page) {
  return page.evaluate(
    () =>
      document
        .querySelector<HTMLElement>('[data-testid="acp-rich-prompt-editor"]')
        ?.getBoundingClientRect().height ?? 0,
  )
}

test.describe('@p1 rich prompt layout', () => {
  test('keeps the caret visible and 2px wide on an empty prompt', async ({ page, workbench }) => {
    await workbench.waitForRestored()
    await openRichPrompt(page)

    const geometry = await page.evaluate(() => {
      const host = document.querySelector<HTMLElement>('[data-testid="acp-rich-prompt-editor"]')
      const scroller = host?.querySelector<HTMLElement>('.cm-scroller')
      const cursor = host?.querySelector<HTMLElement>('.cm-cursor-primary')
      if (!host || !scroller || !cursor) return null
      const cursorStyle = getComputedStyle(cursor)
      const cursorRect = cursor.getBoundingClientRect()
      const scrollerRect = scroller.getBoundingClientRect()
      return {
        display: cursorStyle.display,
        borderWidth: parseFloat(cursorStyle.borderLeftWidth),
        cursorLeft: cursorRect.left,
        cursorRight: cursorRect.right,
        scrollerLeft: scrollerRect.left,
        scrollerRight: scrollerRect.right,
      }
    })
    expect(geometry).not.toBeNull()
    expect(geometry!.display).toBe('block')
    expect(geometry!.borderWidth).toBeGreaterThanOrEqual(2)
    expect(geometry!.cursorRight - geometry!.cursorLeft).toBeGreaterThanOrEqual(1.5)
    expect(geometry!.cursorLeft).toBeGreaterThanOrEqual(geometry!.scrollerLeft)
    expect(geometry!.cursorRight).toBeLessThanOrEqual(geometry!.scrollerRight)
  })

  test('keeps list markers rendered on the active line and aligned with other lines', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openRichPrompt(page)

    await page.keyboard.type('*')
    await expect.poll(() => promptText(page)).toBe('*')
    const lone = await page.evaluate(() => {
      const line = document.querySelector<HTMLElement>(
        '[data-testid="acp-rich-prompt-editor"] .cm-line',
      )
      return {
        text: line?.textContent ?? '',
        className: line?.className ?? '',
        paddingLeft: line === null ? '' : getComputedStyle(line).paddingLeft,
      }
    })
    expect(lone.text).toBe('*')
    expect(lone.className).not.toContain('acp-prompt-md-list-')
    expect(lone.paddingLeft).toBe('0px')

    await page.keyboard.type(' ')
    await expect.poll(() => promptText(page)).toBe('* ')
    const readLines = () =>
      page.evaluate(() => {
        const host = document.querySelector<HTMLElement>('[data-testid="acp-rich-prompt-editor"]')
        return Array.from(host?.querySelectorAll<HTMLElement>('.cm-line') ?? []).map((line) => {
          const style = getComputedStyle(line)
          const marker = getComputedStyle(line, '::before')
          const rect = line.getBoundingClientRect()
          return {
            text: line.textContent ?? '',
            className: line.className,
            paddingLeft: parseFloat(style.paddingLeft),
            fontSize: parseFloat(style.fontSize),
            textStart: rect.left + parseFloat(style.paddingLeft),
            markerContent: marker.content,
            label: line.getAttribute('data-acp-prompt-list-label'),
          }
        })
      })

    const list = (await readLines())[0]!
    expect(list.className).toContain('acp-prompt-md-list-1')
    expect(list.className).toContain('acp-prompt-md-bullet')
    expect(list.className).not.toContain('acp-prompt-md-list-editing')
    expect(list.text).toBe('')
    expect(list.markerContent).toContain('•')
    // The active list line keeps MarkdownView's full 1.6em gutter.
    expect(list.paddingLeft).toBeCloseTo(list.fontSize * 1.6, 0)

    await page.keyboard.type('item')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => promptText(page)).toBe('* item\n* ')
    const lines = await readLines()
    expect(lines).toHaveLength(2)
    expect(lines[0]!.text).toBe('item')
    expect(lines[1]!.text).toBe('')
    for (const line of lines) {
      expect(line.className).toContain('acp-prompt-md-list-1')
      expect(line.className).toContain('acp-prompt-md-bullet')
      expect(line.markerContent).toContain('•')
      expect(line.paddingLeft).toBeCloseTo(line.fontSize * 1.6, 0)
    }
    expect(lines[1]!.paddingLeft).toBeCloseTo(lines[0]!.paddingLeft, 0)
    expect(lines[1]!.textStart).toBeCloseTo(lines[0]!.textStart, 0)
  })

  test('continues ordered lists, numbers levels hierarchically and re-nests with Tab', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openRichPrompt(page)

    const readList = () =>
      page.evaluate(() => {
        const host = document.querySelector<HTMLElement>('[data-testid="acp-rich-prompt-editor"]')
        return Array.from(host?.querySelectorAll<HTMLElement>('.cm-line') ?? []).map((line) => ({
          text: line.textContent ?? '',
          className: line.className,
          label: line.getAttribute('data-acp-prompt-list-label'),
          markerContent: getComputedStyle(line, '::before').content,
        }))
      })

    await page.keyboard.type('1. one')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => promptText(page)).toBe('1. one\n2. ')
    await page.keyboard.type('sub')
    await page.keyboard.press('Tab')
    await expect.poll(() => promptText(page)).toBe('1. one\n   2. sub')

    let lines = await readList()
    expect(lines.map((line) => line.label)).toEqual(['1.', 'a.'])
    expect(lines[1]!.className).toContain('acp-prompt-md-list-2')
    expect(lines[1]!.markerContent).toContain('a.')
    expect(lines[0]!.text).toBe('one')
    expect(lines[1]!.text).toBe('sub')

    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => promptText(page)).toBe('1. one\n   2. sub\n   3. ')
    lines = await readList()
    expect(lines.map((line) => line.label)).toEqual(['1.', 'a.', 'b.'])

    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => promptText(page)).toBe('1. one\n   2. sub\n3. ')
    lines = await readList()
    expect(lines.map((line) => line.label)).toEqual(['1.', 'a.', '2.'])

    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => promptText(page)).toBe('1. one\n   2. sub\n')
    lines = await readList()
    expect(lines[2]!.className).not.toContain('acp-prompt-md-list-')
    expect(lines[2]!.text).toBe('')
  })

  test('exits or downgrades empty list items on Shift+Enter and Backspace', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openRichPrompt(page)

    await page.keyboard.type('- one')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => promptText(page)).toBe('- one\n- ')
    await page.keyboard.press('Tab')
    await expect.poll(() => promptText(page)).toBe('- one\n  - ')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => promptText(page)).toBe('- one\n- ')
    await page.keyboard.press('Backspace')
    await expect.poll(() => promptText(page)).toBe('- one\n')

    await page.keyboard.press('Control+a')
    await page.keyboard.press('Backspace')
    await expect.poll(() => promptText(page)).toBe('')
    await page.keyboard.type('- ')
    await expect.poll(() => promptText(page)).toBe('- ')
    await page.keyboard.press('Backspace')
    await expect.poll(() => promptText(page)).toBe('')
  })

  test('shrinks the prompt height after clearing or submitting multi-line text', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await openRichPrompt(page)

    const emptyHeight = await hostHeight(page)
    expect(emptyHeight).toBeGreaterThan(0)

    const typeLines = async (count: number): Promise<void> => {
      await page.keyboard.type('line 1')
      for (let index = 2; index <= count; index++) {
        await page.keyboard.press('Shift+Enter')
        await page.keyboard.type(`line ${index}`)
      }
      await expect.poll(() => promptText(page)).toContain(`line ${count}`)
    }

    await typeLines(8)
    await expect.poll(() => hostHeight(page)).toBeGreaterThan(emptyHeight + 40)

    await page.keyboard.press('Control+a')
    await page.keyboard.press('Backspace')
    await expect.poll(() => promptText(page)).toBe('')
    await expect.poll(() => hostHeight(page)).toBeCloseTo(emptyHeight, 0)

    await typeLines(8)
    await expect.poll(() => hostHeight(page)).toBeGreaterThan(emptyHeight + 40)
    await page.keyboard.press('Enter')
    await expect.poll(() => promptText(page)).toBe('')
    await expect.poll(() => hostHeight(page)).toBeCloseTo(emptyHeight, 0)
  })
})

test.describe('@p1 rich prompt vim cursor', () => {
  test('uses the Vim block cursor as soon as the prompt opens in Normal mode', async ({
    page,
    workbench,
  }) => {
    await workbench.waitForRestored()
    await page.evaluate(() => window.__E2E__!.whenUserSettingsInitialized())
    await page.evaluate(() => window.__E2E__!.updateConfigValue('vim.enabled', true))
    await openRichPrompt(page)
    await page.getByTestId('acp-prompt-drop-host').click()
    await expect
      .poll(() => page.evaluate(() => window.__E2E__!.getContextKey('acpPromptInputFocused')))
      .toBe(true)
    const state = await page.evaluate(() => {
      const editor = document.querySelector<HTMLElement>(
        '[data-testid="acp-rich-prompt-editor"] .cm-editor',
      )
      const cursor = editor?.querySelector<HTMLElement>('.cm-cursor-primary')
      const style = cursor === undefined || cursor === null ? null : getComputedStyle(cursor)
      const vimEntry = window
        .__E2E__!.getStatusBarEntries()
        .find((entry) => entry.entryId === 'vim-mode')
      return {
        className: editor?.className ?? '',
        cursorStyle:
          style === null
            ? null
            : {
                width: style.width,
                borderLeftWidth: style.borderLeftWidth,
                backgroundColor: style.backgroundColor,
              },
        vimMode: vimEntry?.text ?? null,
      }
    })
    expect(state).toEqual({
      className: expect.stringContaining('acp-prompt-vim-cursor-block'),
      cursorStyle: {
        width: expect.not.stringMatching(/^0px$/),
        borderLeftWidth: '0px',
        backgroundColor: expect.not.stringMatching(/rgba\(0, 0, 0, 0\)/),
      },
      vimMode: 'NORMAL',
    })
  })
})
