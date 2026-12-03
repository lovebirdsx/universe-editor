/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { sanitizeMermaidMaxHeight } from '../mermaidOptions.js'

describe('sanitizeMermaidMaxHeight', () => {
  it('accepts plain CSS lengths', () => {
    for (const value of ['400px', '40vh', '12.5rem', '.5em', '80%', '0px']) {
      expect(sanitizeMermaidMaxHeight(value)).toBe(value)
    }
  })

  it('trims surrounding whitespace', () => {
    expect(sanitizeMermaidMaxHeight('  40vh  ')).toBe('40vh')
  })

  it('treats empty and non-string values as no limit', () => {
    expect(sanitizeMermaidMaxHeight('')).toBeUndefined()
    expect(sanitizeMermaidMaxHeight('   ')).toBeUndefined()
    expect(sanitizeMermaidMaxHeight(undefined)).toBeUndefined()
    expect(sanitizeMermaidMaxHeight(null)).toBeUndefined()
    expect(sanitizeMermaidMaxHeight(400)).toBeUndefined()
  })

  it('rejects bare numbers, unknown units and style injection', () => {
    for (const value of [
      '400',
      '40 vh',
      'calc(100% - 10px)',
      '40vh; display: none',
      'url(https://example.com)',
      'auto',
    ]) {
      expect(sanitizeMermaidMaxHeight(value)).toBeUndefined()
    }
  })
})
