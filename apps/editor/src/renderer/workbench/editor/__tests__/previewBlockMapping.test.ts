/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for mapping rendered `data-line` blocks back to source lines.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import {
  MARKDOWN_SOURCE_BLOCK_SELECTOR,
  findBlockForSourceLine,
  sourceLineForBlock,
} from '../previewScrollMap.js'

function mount(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}

describe('markdown block ↔ source line mapping', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('reads a 0-based data-line as the 1-based source line', () => {
    const root = mount('<p data-line="0">a</p><p data-line="4">b</p>')
    const [first, second] = Array.from(root.querySelectorAll('p'))
    expect(sourceLineForBlock(first!)).toBe(1)
    expect(sourceLineForBlock(second!)).toBe(5)
  })

  it('returns undefined for missing or invalid data-line', () => {
    const root = mount('<p>a</p><p data-line="nope">b</p>')
    const [first, second] = Array.from(root.querySelectorAll('p'))
    expect(sourceLineForBlock(first!)).toBeUndefined()
    expect(sourceLineForBlock(second!)).toBeUndefined()
  })

  it('picks the latest block starting at or before the cursor line', () => {
    const root = mount('<p data-line="0">a</p><p data-line="2">b</p><p data-line="5">c</p>')
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('p'))
    expect(findBlockForSourceLine(blocks, 1)).toBe(blocks[0])
    expect(findBlockForSourceLine(blocks, 3)).toBe(blocks[1])
    expect(findBlockForSourceLine(blocks, 9)).toBe(blocks[2])
  })

  it('resolves blank lines between blocks to the preceding block', () => {
    const root = mount('<p data-line="0">a</p><p data-line="4">b</p>')
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('p'))
    expect(findBlockForSourceLine(blocks, 3)).toBe(blocks[0])
  })

  it('returns undefined before the first block or for an invalid line', () => {
    const root = mount('<p data-line="3">a</p>')
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('p'))
    expect(findBlockForSourceLine(blocks, 2)).toBeUndefined()
    expect(findBlockForSourceLine(blocks, Number.NaN)).toBeUndefined()
    expect(findBlockForSourceLine([], 1)).toBeUndefined()
  })

  it('keeps the outer block when a container and its child share a start line', () => {
    const root = mount('<blockquote data-line="0"><p data-line="0">inner</p></blockquote>')
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-line]'))
    expect(findBlockForSourceLine(blocks, 1)).toBe(blocks[0])
  })

  it('can prefer a more specific nested block when its start line is later', () => {
    const root = mount(
      '<blockquote data-line="0"><p data-line="0">first</p><p data-line="2">second</p></blockquote>',
    )
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-line]'))
    expect(findBlockForSourceLine(blocks, 3)).toBe(blocks[2])
  })

  it('ignores data-line anchors used by code-block file-path links', () => {
    const root = mount(
      '<p data-line="0">intro <a data-line="20">src/foo.ts</a></p><p data-line="4">next</p>',
    )
    const anchor = root.querySelector('a')!
    const blocks = Array.from(root.querySelectorAll<HTMLElement>(MARKDOWN_SOURCE_BLOCK_SELECTOR))
    expect(sourceLineForBlock(anchor)).toBeUndefined()
    expect(blocks).toHaveLength(2)
    expect(findBlockForSourceLine(blocks, 25)).toBe(blocks[1])
    expect(findBlockForSourceLine([anchor as HTMLElement], 21)).toBeUndefined()
  })
})
