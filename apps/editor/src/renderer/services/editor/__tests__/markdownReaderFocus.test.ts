/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  focusMarkdownReaderInput — group-aware focus handoff shared by every virtual
 *  EditorInput backed by a plain markdown reader. The explicit group must never
 *  fall back to another window's controller for the same resource.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { Emitter, URI } from '@universe-editor/platform'
import type { IMarkdownPreviewController } from '../MarkdownPreviewRegistry.js'
import { MarkdownPreviewRegistry } from '../MarkdownPreviewRegistry.js'
import { focusMarkdownReaderInput } from '../markdownReaderFocus.js'
import { TriggerReportEditorInput } from '../../triggers/triggerReportEditorInput.js'

function makeController(onFocus: () => void): IMarkdownPreviewController {
  return {
    scrollToLine: () => {},
    scrollToAnchor: () => {},
    getTopVisibleLine: () => undefined,
    isScrolledToBottom: () => false,
    focus: onFocus,
    onDidScroll: new Emitter<void>().event,
    openFind: () => {},
    closeFind: () => {},
    findNext: () => {},
    findPrev: () => {},
    showLinkHints: () => {},
    hideLinkHints: () => {},
    toggleHelp: () => {},
  }
}

afterEach(() => {
  MarkdownPreviewRegistry._resetForTests()
})

describe('focusMarkdownReaderInput', () => {
  it('routes to the controller registered for the requested group only', () => {
    const uri = URI.parse('release-notes:/all')
    const focused: string[] = []
    MarkdownPreviewRegistry.register(
      uri,
      makeController(() => focused.push('group-1')),
      {
        groupId: 1,
      },
    )
    MarkdownPreviewRegistry.register(
      uri,
      makeController(() => focused.push('group-2')),
      {
        groupId: 2,
      },
    )

    expect(focusMarkdownReaderInput(uri, 2)).toBe(true)
    expect(focused).toEqual(['group-2'])

    expect(focusMarkdownReaderInput(uri, 3)).toBe(false)
    expect(focused).toEqual(['group-2'])
  })

  it('falls back to the most recent controller when no group is given', () => {
    const uri = URI.parse('universe:/extension/universe-editor/markdown')
    const focused: string[] = []
    MarkdownPreviewRegistry.register(
      uri,
      makeController(() => focused.push('first')),
      {
        groupId: 1,
      },
    )
    MarkdownPreviewRegistry.register(
      uri,
      makeController(() => focused.push('last')),
      {
        groupId: 2,
      },
    )

    expect(focusMarkdownReaderInput(uri)).toBe(true)
    expect(focused).toEqual(['last'])
  })

  it('passes groupId through TriggerReportEditorInput.focus', () => {
    const input = new TriggerReportEditorInput({ runId: 'run-1', triggerName: 'Trigger' })
    const focused: string[] = []
    MarkdownPreviewRegistry.register(
      input.resource,
      makeController(() => focused.push('group-2')),
      {
        groupId: 2,
      },
    )

    expect(input.focus(1)).toBe(false)
    expect(input.focus(2)).toBe(true)
    expect(focused).toEqual(['group-2'])
  })
})
