import { describe, expect, it } from 'vitest'
import {
  formatVimYankStatus,
  formatVimYankTooltip,
  VIM_YANK_PREVIEW_MAX_CHARS,
  VIM_YANK_PREVIEW_MAX_LINES,
  type IVimYankSummary,
} from '../vimYankFeedback.js'

function summary(overrides: Partial<IVimYankSummary> = {}): IVimYankSummary {
  return {
    text: 'alpha\n',
    register: null,
    lineCount: 1,
    charCount: 5,
    ...overrides,
  }
}

describe('formatVimYankStatus', () => {
  it('uses singular labels and the default yank register', () => {
    expect(formatVimYankStatus(summary())).toBe('Yanked 1 line · 5 chars · "0')
  })

  it('uses plural labels and prefixes the selected register with a quote', () => {
    expect(formatVimYankStatus(summary({ lineCount: 3, charCount: 84, register: 'a' }))).toBe(
      'Yanked 3 lines · 84 chars · "a',
    )
  })

  it('keeps an already quoted register and the clipboard register', () => {
    expect(formatVimYankStatus(summary({ register: '+', charCount: 1 }))).toBe(
      'Yanked 1 line · 1 char · "+',
    )
  })
})

describe('formatVimYankTooltip', () => {
  it('keeps a short preview as-is and drops trailing blank lines', () => {
    expect(formatVimYankTooltip(summary({ text: 'alpha\r\nbeta\r\n\r\n' }))).toBe('alpha\nbeta')
  })

  it('caps the preview at the configured number of lines', () => {
    const text = Array.from(
      { length: VIM_YANK_PREVIEW_MAX_LINES + 2 },
      (_, index) => `line ${index + 1}`,
    ).join('\n')
    const tooltip = formatVimYankTooltip(summary({ text }))

    expect(tooltip.endsWith('…')).toBe(true)
    expect(tooltip.split('\n')).toHaveLength(VIM_YANK_PREVIEW_MAX_LINES)
    expect(tooltip).toContain(`line ${VIM_YANK_PREVIEW_MAX_LINES}`)
    expect(tooltip).not.toContain(`line ${VIM_YANK_PREVIEW_MAX_LINES + 1}`)
  })

  it('caps the preview at the configured character count', () => {
    const text = 'x'.repeat(VIM_YANK_PREVIEW_MAX_CHARS + 20)
    const tooltip = formatVimYankTooltip(summary({ text }))

    expect(tooltip).toHaveLength(VIM_YANK_PREVIEW_MAX_CHARS + 1)
    expect(tooltip.endsWith('…')).toBe(true)
  })

  it('reports whitespace-only content instead of painting a blank tooltip', () => {
    expect(formatVimYankTooltip(summary({ text: '\n\n' }))).toBe('Vim: the yanked text is empty')
  })
})
