import { describe, expect, it } from 'vitest'
import { estimateTokensFromText } from '../tokenEstimate.js'

describe('estimateTokensFromText', () => {
  it('returns 0 for empty text', () => {
    expect(estimateTokensFromText('')).toBe(0)
  })

  it('counts CJK characters as one token each', () => {
    expect(estimateTokensFromText('你好世界')).toBe(4)
  })

  it('counts latin text as four characters per token', () => {
    expect(estimateTokensFromText('abcdefgh')).toBe(2)
    expect(estimateTokensFromText('a')).toBe(0.25)
  })

  it('mixes CJK and latin by weight', () => {
    expect(estimateTokensFromText('你好abcd')).toBe(3)
  })
})
