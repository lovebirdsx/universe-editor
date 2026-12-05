/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  A markdown/html preview tab carries a virtual `<name>-preview:` URI, but its
 *  right-click file commands must target the underlying source file so the
 *  `resourceScheme == file` when-clauses show them and the commands have a
 *  `file:` URI to act on. tabContextMenuResource performs that mapping. Diff
 *  tabs must keep their synthetic scheme so their path commands stay hidden.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { URI, type IFileService } from '@universe-editor/platform'
import { tabContextMenuResource } from '../tabContextMenuResource.js'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import { HtmlPreviewInput } from '../../../services/editor/HtmlPreviewInput.js'
import { MarkdownPreviewInput } from '../../../services/editor/MarkdownPreviewInput.js'

describe('tabContextMenuResource', () => {
  it('maps a markdown preview tab to its source file URI', () => {
    const source = URI.file('D:/docs/note.md')
    const preview = new MarkdownPreviewInput(source)

    const result = tabContextMenuResource(preview)

    expect(result?.scheme).toBe('file')
    expect(result?.toString()).toBe(source.toString())
  })

  it('maps an html preview tab to its source file URI', () => {
    const source = URI.file('D:/site/index.html')
    const preview = new HtmlPreviewInput(source)

    const result = tabContextMenuResource(preview)

    expect(result?.scheme).toBe('file')
    expect(result?.toString()).toBe(source.toString())
  })

  it('keeps a diff tab on its synthetic scheme so path commands stay hidden', () => {
    const input = new DiffEditorInput(
      URI.file('D:/src/a.ts'),
      'A',
      'B',
      URI.file('D:/src/b.ts'),
      undefined,
      false,
      {} as IFileService,
    )

    expect(tabContextMenuResource(input)?.scheme).toBe('diff')
  })

  it('returns a plain input resource unchanged', () => {
    const resource = URI.file('D:/src/index.ts')

    expect(tabContextMenuResource({ resource })).toBe(resource)
  })

  it('returns null when the input has no URI resource', () => {
    expect(tabContextMenuResource({ resource: 'diff:whatever' })).toBeNull()
    expect(tabContextMenuResource({})).toBeNull()
  })
})
