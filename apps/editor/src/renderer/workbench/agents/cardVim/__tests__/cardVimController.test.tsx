import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { getVimRegister, resetVimRegisterForTests } from '../../../editor/vim/vimRegisters.js'
import {
  createCardVimController,
  type CardContextMenuAnchor,
  type CardVimController,
} from '../cardVimController.js'

function sendKey(
  controller: CardVimController,
  key: string,
  init: KeyboardEventInit = {},
): boolean {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  return controller.handleKeyDown(event)
}

function sendKeys(controller: CardVimController, sequence: string): void {
  for (const ch of sequence) {
    sendKey(controller, ch)
  }
}

describe('createCardVimController', () => {
  beforeEach(() => {
    resetVimRegisterForTests()
    window.getSelection()?.removeAllRanges()
  })

  afterEach(() => {
    cleanup()
    window.getSelection()?.removeAllRanges()
  })

  function mountFixture(options: { readYankFeedback?: () => boolean } = {}) {
    const { container } = render(
      <div data-testid="scroll-host" tabIndex={-1}>
        <article data-timeline-key="m:1">
          <div data-testid="acp-collapsible-body">
            <p>
              Alpha <code>targetOne</code> middle <code>targetTwo</code> omega
            </p>
            <p>
              Visit <a href="https://example.com/docs">example docs</a> or{' '}
              <span>&quot;quoted phrase&quot;</span>
            </p>
            <p>Third line for linewise test</p>
          </div>
        </article>
      </div>,
    )
    const scrollContainer = container.querySelector('[data-testid="scroll-host"]') as HTMLElement
    const cardBody = container.querySelector('[data-testid="acp-collapsible-body"]') as HTMLElement
    const clipboardWrites: string[] = []
    const unsupportedKeys: string[] = []
    const subModes: string[] = []
    const anchors: CardContextMenuAnchor[] = []
    const yankSummaries: {
      text: string
      register: string | null
      lineCount: number
      charCount: number
      surfaceKey?: string
    }[] = []

    const controller = createCardVimController({
      scrollContainer,
      surfaceKey: () => 'editor:chat-card:s1',
      readFlashConfig: () => ({
        enabled: true,
        labelChars: 'asdfghjkl',
        maxTargets: 100,
      }),
      writeClipboard: (text) => {
        clipboardWrites.push(text)
      },
      onYank: (summary) => {
        yankSummaries.push(summary)
      },
      ...(options.readYankFeedback === undefined
        ? {}
        : { readYankFeedback: options.readYankFeedback }),
      onUnsupportedKey: (key) => {
        unsupportedKeys.push(key)
      },
      onSubModeChange: (mode) => {
        subModes.push(mode)
      },
      onRequestContextMenu: (anchor) => {
        anchors.push(anchor)
        return true
      },
    })

    return {
      scrollContainer,
      cardBody,
      controller,
      clipboardWrites,
      unsupportedKeys,
      subModes,
      anchors,
      yankSummaries,
    }
  }

  it('jumps via `s` + pattern + Tab + label and unwinds Esc layer by layer', () => {
    const { scrollContainer, cardBody, controller } = mountFixture()

    expect(controller.enter('m:1', cardBody, 'jump')).toBe(true)
    expect(controller.active).toBe(true)
    expect(controller.flashActive).toBe(true)

    const promptInput = scrollContainer.querySelector('.vim-flash-input') as HTMLInputElement
    expect(promptInput).not.toBeNull()

    fireEvent.input(promptInput, { target: { value: 'target' } })
    const labels = [...scrollContainer.querySelectorAll<HTMLElement>('.vim-flash-label')]
    expect(labels.length).toBe(2)
    const secondLabel = labels[1]!.dataset.flashLabel!

    // Freeze into label stage via Tab, then pick the second match (`targetTwo`).
    fireEvent.keyDown(promptInput, { key: 'Tab' })
    for (const ch of secondLabel) {
      fireEvent.keyDown(promptInput, { key: ch })
    }

    expect(controller.flashActive).toBe(false)
    expect(controller.active).toBe(true)
    expect(controller.mode).toBe('normal')
    // Line 1: "Alpha targetOne middle targetTwo omega" -> `targetTwo` starts at col 24.
    expect(controller.cursor).toEqual({ line: 1, column: 24 })

    // Enter Visual, press Esc -> back to card Normal (still active!), second Esc -> exits card.
    sendKey(controller, 'v')
    expect(controller.mode).toBe('visual')

    sendKey(controller, 'Escape')
    expect(controller.active).toBe(true)
    expect(controller.mode).toBe('normal')
    expect(window.getSelection()?.toString() ?? '').toBe('')

    sendKey(controller, 'Escape')
    expect(controller.active).toBe(false)

    controller.dispose()
  })

  it('enters card Normal without opening the Flash prompt', () => {
    const { scrollContainer, cardBody, controller } = mountFixture()

    expect(controller.enter('m:1', cardBody, 'normal')).toBe(true)
    expect(controller.active).toBe(true)
    expect(controller.mode).toBe('normal')
    expect(controller.flashActive).toBe(false)
    expect(scrollContainer.querySelector<HTMLElement>('.vim-flash-prompt')?.hidden).toBe(true)

    controller.dispose()
  })

  it('does not report a yank when vim.yankFeedback is off', () => {
    const { cardBody, controller, yankSummaries, clipboardWrites } = mountFixture({
      readYankFeedback: () => false,
    })

    controller.enter('m:1', cardBody, 'normal')
    sendKeys(controller, 'yy')

    expect(clipboardWrites).toEqual(['Alpha targetOne middle targetTwo omega\n'])
    expect(yankSummaries).toEqual([])
    controller.dispose()
  })

  it('does not report refused write commands', () => {
    const { cardBody, controller, unsupportedKeys, yankSummaries } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    sendKeys(controller, 'dd')

    expect(unsupportedKeys).toEqual(['dd'])
    expect(yankSummaries).toEqual([])
    controller.dispose()
  })

  it('paints and clears the yank highlight through CSS.highlights', () => {
    vi.useFakeTimers()
    const registry = { set: vi.fn(), delete: vi.fn() }
    class FakeHighlight {
      readonly ranges: Range[] = []
      add(range: Range): void {
        this.ranges.push(range)
      }
    }
    const cssDescriptor = Object.getOwnPropertyDescriptor(window, 'CSS')
    const highlightDescriptor = Object.getOwnPropertyDescriptor(window, 'Highlight')
    Object.defineProperty(window, 'CSS', {
      value: { ...(window.CSS ?? {}), highlights: registry },
      configurable: true,
    })
    Object.defineProperty(window, 'Highlight', { value: FakeHighlight, configurable: true })
    try {
      const { cardBody, controller } = mountFixture()
      controller.enter('m:1', cardBody, 'normal')
      sendKeys(controller, 'yy')

      expect(registry.set).toHaveBeenCalledWith('acp-card-vim-yank', expect.any(FakeHighlight))
      const highlight = registry.set.mock.calls[0]?.[1] as FakeHighlight
      expect(highlight.ranges.length).toBeGreaterThan(0)

      vi.advanceTimersByTime(300)
      expect(registry.delete).toHaveBeenCalledWith('acp-card-vim-yank')
      controller.dispose()
    } finally {
      if (cssDescriptor === undefined) delete (window as { CSS?: unknown }).CSS
      else Object.defineProperty(window, 'CSS', cssDescriptor)
      if (highlightDescriptor === undefined) delete (window as { Highlight?: unknown }).Highlight
      else Object.defineProperty(window, 'Highlight', highlightDescriptor)
      vi.useRealTimers()
    }
  })

  it('selects text with motions, text objects, `o` swap, Flash `s` in Visual, yanks to clipboard staying in card Normal, and supports `gv`', () => {
    const { scrollContainer, cardBody, controller, clipboardWrites, yankSummaries } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    // Move to `targetOne` (word 2 on line 1) and select inner word.
    sendKey(controller, 'w')
    expect(controller.cursor).toEqual({ line: 1, column: 7 })

    sendKeys(controller, 'viw')
    expect(controller.mode).toBe('visual')
    expect(window.getSelection()?.toString()).toBe('targetOne')

    // Extend selection via Flash `s` to `targetTwo`!
    sendKey(controller, 's')
    expect(controller.flashActive).toBe(true)
    const promptInput = scrollContainer.querySelector('.vim-flash-input') as HTMLInputElement
    fireEvent.input(promptInput, { target: { value: 'targetTwo' } })
    fireEvent.keyDown(promptInput, { key: 'Enter' })

    expect(controller.flashActive).toBe(false)
    expect(controller.mode).toBe('visual')
    // Selection covers from `targetOne` start (col 7) through `t` of `targetTwo` (col 24).
    expect(window.getSelection()?.toString()).toBe('targetOne middle t')

    // Swap ends with `o`: cursor moves to col 7 while anchor stays at col 24.
    sendKey(controller, 'o')
    expect(controller.cursor).toEqual({ line: 1, column: 7 })
    expect(window.getSelection()?.toString()).toBe('targetOne middle t')

    // Yank with `y`: copies text, leaves Visual, stays in card Normal at selection start!
    sendKey(controller, 'y')
    expect(clipboardWrites).toEqual(['targetOne middle t'])
    expect(getVimRegister()?.text).toBe('targetOne middle t')
    expect(yankSummaries).toEqual([
      {
        text: 'targetOne middle t',
        register: null,
        lineCount: 1,
        charCount: 18,
        surfaceKey: 'editor:chat-card:s1',
      },
    ])
    expect(controller.active).toBe(true)
    expect(controller.mode).toBe('normal')
    expect(controller.cursor).toEqual({ line: 1, column: 7 })
    expect(window.getSelection()?.toString() ?? '').toBe('')

    // `gv` restores the previous Visual selection!
    sendKeys(controller, 'gv')
    expect(controller.mode).toBe('visual')
    expect(window.getSelection()?.toString()).toBe('targetOne middle t')

    // Quote text object on line 2 (`vi"`).
    sendKey(controller, 'Escape')
    sendKeys(controller, 'j0f"vi"')
    expect(window.getSelection()?.toString()).toBe('quoted phrase')

    controller.dispose()
  })

  it('drops the sticky `$` when the Visual selection moves horizontally', () => {
    const { cardBody, controller } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    sendKey(controller, 'v')
    sendKey(controller, '$')
    // `v$` takes the line break with it.
    expect(window.getSelection()?.toString()).toBe('Alpha targetOne middle targetTwo omega')

    sendKey(controller, 'h')
    // A non-vertical motion must drop the `$`; otherwise the range would still
    // run to the line end.
    expect(window.getSelection()?.toString()).toBe('Alpha targetOne middle targetTwo omeg')

    controller.dispose()
  })

  it('opens context menu at selection start via `m` and preserves DOM Selection across menu focus shifts', async () => {
    const { cardBody, controller, anchors } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    // Jump to line 2 link "example docs" (`Visit example docs...` -> `example` at col 7).
    sendKeys(controller, 'jwve')
    expect(window.getSelection()?.toString()).toBe('example')

    sendKey(controller, 'm')
    expect(anchors).toHaveLength(1)
    expect(anchors[0]!.selectedText).toBe('example')
    expect(anchors[0]!.targetElement.closest('a')?.getAttribute('href')).toBe(
      'https://example.com/docs',
    )
    // Stays in Visual mode!
    expect(controller.mode).toBe('visual')

    // Simulate ContextMenu stealing focus and clearing browser selection.
    controller.notifyContextMenuOpened()
    window.getSelection()?.removeAllRanges()
    await Promise.resolve()
    expect(window.getSelection()?.toString()).toBe('example')

    controller.notifyContextMenuClosed(true)
    expect(controller.mode).toBe('visual')
    expect(window.getSelection()?.toString()).toBe('example')

    controller.dispose()
  })

  it('supports Normal `yiw`/`yy` and refuses write commands cleanly', () => {
    const { cardBody, controller, clipboardWrites, unsupportedKeys } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    sendKeys(controller, 'wyiw')
    expect(clipboardWrites).toEqual(['targetOne'])

    sendKeys(controller, '2Gyy')
    expect(clipboardWrites[1]).toBe('Visit example docs or "quoted phrase"\n')

    // Write commands are refused without entering Insert or mutating the DOM.
    const htmlBefore = cardBody.innerHTML
    sendKey(controller, 'i')
    sendKeys(controller, 'dd')
    sendKey(controller, 'p')
    expect(controller.mode).toBe('normal')
    expect(cardBody.innerHTML).toBe(htmlBefore)
    expect(unsupportedKeys).toEqual(['i', 'dd', 'p'])

    controller.dispose()
  })

  it('keeps the Visual selection when a write command is refused', () => {
    const { cardBody, controller, unsupportedKeys } = mountFixture()

    controller.enter('m:1', cardBody, 'normal')
    sendKeys(controller, 'viw')
    expect(window.getSelection()?.toString()).toBe('Alpha')

    sendKey(controller, 'd')
    expect(controller.mode).toBe('visual')
    expect(window.getSelection()?.toString()).toBe('Alpha')
    expect(unsupportedKeys).toEqual(['delete'])

    controller.dispose()
  })
})
