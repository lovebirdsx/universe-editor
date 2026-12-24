import { describe, expect, it } from 'vitest'
import {
  AGENT_FONT_SIZE_DEFAULT,
  WORKBENCH_FONT_FAMILY_DEFAULT,
  resolveAgentFontFamily,
  resolveAgentFontSize,
} from '../fontDefaults.js'

describe('resolveAgentFontSize', () => {
  it('keeps positive numbers and falls back for invalid values', () => {
    expect(resolveAgentFontSize(18)).toBe(18)
    expect(resolveAgentFontSize(0)).toBe(AGENT_FONT_SIZE_DEFAULT)
    expect(resolveAgentFontSize(-2)).toBe(AGENT_FONT_SIZE_DEFAULT)
    expect(resolveAgentFontSize(undefined)).toBe(AGENT_FONT_SIZE_DEFAULT)
    expect(resolveAgentFontSize('16')).toBe(AGENT_FONT_SIZE_DEFAULT)
  })
})

describe('resolveAgentFontFamily', () => {
  it('uses the explicit agent font family when set', () => {
    expect(resolveAgentFontFamily('Georgia, serif', 'Inter, sans-serif')).toBe('Georgia, serif')
  })

  it('falls back to the workbench font family when the agent font is empty', () => {
    expect(resolveAgentFontFamily('', 'Inter, sans-serif')).toBe('Inter, sans-serif')
    expect(resolveAgentFontFamily('   ', 'Inter, sans-serif')).toBe('Inter, sans-serif')
    expect(resolveAgentFontFamily(undefined, 'Inter, sans-serif')).toBe('Inter, sans-serif')
  })

  it('falls back to the default stack when both are empty', () => {
    expect(resolveAgentFontFamily('', '')).toBe(WORKBENCH_FONT_FAMILY_DEFAULT)
    expect(resolveAgentFontFamily(undefined, undefined)).toBe(WORKBENCH_FONT_FAMILY_DEFAULT)
  })
})
