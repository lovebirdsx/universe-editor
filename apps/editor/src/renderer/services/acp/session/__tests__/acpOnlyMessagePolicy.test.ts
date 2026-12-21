/*---------------------------------------------------------------------------------------------
 *  Shared onlyMessage / trim-priority predicates: one definition behind both
 *  the timeline display policy and the session's memory trim / replay gate.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  childItemTrimTier,
  hidesNestedContent,
  isAlwaysKeptToolCall,
  isChildItemVisible,
  isErrorMessage,
  isMessageRendered,
  isSubagentCall,
  messageTrimTier,
  toolCallTrimTier,
} from '../acpOnlyMessagePolicy.js'
import type { AcpMessage, AcpToolCall } from '../acpSessionModel.js'

function message(overrides: Partial<AcpMessage> = {}): AcpMessage {
  return {
    id: 'm1',
    role: 'agent',
    text: 'hello',
    blocks: [{ type: 'text', text: 'hello' }],
    streaming: false,
    ...overrides,
  }
}

function toolCall(overrides: Partial<AcpToolCall> = {}): AcpToolCall {
  return {
    id: 't1',
    title: 'Read',
    kind: 'read',
    status: 'completed',
    text: '',
    blocks: [],
    diffs: [],
    ...overrides,
  }
}

describe('onlyMessage policy predicates', () => {
  it('recognises sub-agent calls by stamp or children', () => {
    expect(isSubagentCall(toolCall({ subagent: true }))).toBe(true)
    expect(
      isSubagentCall(
        toolCall({
          children: [{ kind: 'message', id: 'c1', message: message() }],
        }),
      ),
    ).toBe(true)
    expect(isSubagentCall(toolCall())).toBe(false)
  })

  it('keeps sub-agent, switch_mode, and user-decision cards', () => {
    expect(isAlwaysKeptToolCall(toolCall({ subagent: true }))).toBe(true)
    expect(isAlwaysKeptToolCall(toolCall({ kind: 'switch_mode' }))).toBe(true)
    expect(isAlwaysKeptToolCall(toolCall({ requiresUserDecision: true }))).toBe(true)
    expect(
      isAlwaysKeptToolCall(
        toolCall({ children: [{ kind: 'message', id: 'c1', message: message() }] }),
      ),
    ).toBe(true)
    expect(isAlwaysKeptToolCall(toolCall())).toBe(false)
    expect(isAlwaysKeptToolCall(toolCall({ kind: 'edit' }))).toBe(false)
  })

  it('renders messages with visible content or a top-level streaming caret', () => {
    expect(isMessageRendered(message({ role: 'user', blocks: [], text: '' }), true)).toBe(true)
    expect(isMessageRendered(message(), true)).toBe(true)
    expect(isMessageRendered(message({ blocks: [], text: '', streaming: false }), false)).toBe(
      false,
    )
    expect(isMessageRendered(message({ blocks: [], text: '', streaming: true }), false)).toBe(true)
    expect(isMessageRendered(message({ blocks: [], text: '', streaming: true }), true)).toBe(false)
  })

  it('recognises error messages', () => {
    expect(isErrorMessage(message({ text: '[error] boom', blocks: [] }))).toBe(true)
    expect(
      isErrorMessage(
        message({ text: 'API Error: 400 upstream: {"error":{"code":400}}', blocks: [] }),
      ),
    ).toBe(true)
    expect(isErrorMessage(message({ text: 'mentions API Error: 400 later' }))).toBe(false)
    expect(isErrorMessage(message({ role: 'user', text: '[error] quoted', blocks: [] }))).toBe(
      false,
    )
  })

  it('hides nested content in hideThinking and onlyMessage', () => {
    expect(hidesNestedContent('hideThinking')).toBe(true)
    expect(hidesNestedContent('onlyMessage')).toBe(true)
    expect(hidesNestedContent('default')).toBe(false)
    expect(hidesNestedContent('collapsed')).toBe(false)
    expect(hidesNestedContent('expanded')).toBe(false)
  })

  it('applies the same visibility rules to child items', () => {
    const thought = { kind: 'message' as const, id: 'c1', message: message({ role: 'thought' }) }
    const reply = { kind: 'message' as const, id: 'c2', message: message() }
    const error = {
      kind: 'message' as const,
      id: 'c3',
      message: message({ text: '[error] boom', blocks: [] }),
    }
    const emptyStreaming = {
      kind: 'message' as const,
      id: 'c4',
      message: message({ blocks: [], text: '', streaming: true }),
    }
    const ordinary = { kind: 'toolCall' as const, id: 'c5', call: toolCall() }
    const key = { kind: 'toolCall' as const, id: 'c6', call: toolCall({ subagent: true }) }

    expect(isChildItemVisible(thought, 'default')).toBe(true)
    expect(isChildItemVisible(thought, 'hideThinking')).toBe(false)
    expect(isChildItemVisible(thought, 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(reply, 'onlyMessage')).toBe(true)
    expect(isChildItemVisible(error, 'onlyMessage')).toBe(true)
    expect(isChildItemVisible(emptyStreaming, 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(ordinary, 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(key, 'onlyMessage')).toBe(true)
  })
})

describe('trim priority tiers', () => {
  it('releases thoughts first, never user messages, and keeps agent replies in the core tier', () => {
    expect(messageTrimTier(message({ role: 'thought' }))).toBe(0)
    expect(messageTrimTier(message({ role: 'user' }))).toBeUndefined()
    expect(messageTrimTier(message({ role: 'agent' }))).toBe(2)
  })

  it('puts ordinary tool cards in tier 1 and onlyMessage keep-set cards in tier 2', () => {
    expect(toolCallTrimTier(toolCall())).toBe(1)
    expect(toolCallTrimTier(toolCall({ kind: 'edit' }))).toBe(1)
    expect(toolCallTrimTier(toolCall({ subagent: true }))).toBe(2)
    expect(toolCallTrimTier(toolCall({ kind: 'switch_mode' }))).toBe(2)
    expect(toolCallTrimTier(toolCall({ requiresUserDecision: true }))).toBe(2)
    expect(
      toolCallTrimTier(toolCall({ children: [{ kind: 'message', id: 'c1', message: message() }] })),
    ).toBe(2)
  })

  it('derives child item tiers from the item kind', () => {
    expect(
      childItemTrimTier({ kind: 'message', id: 'c1', message: message({ role: 'thought' }) }),
    ).toBe(0)
    expect(childItemTrimTier({ kind: 'message', id: 'c2', message: message() })).toBe(2)
    expect(childItemTrimTier({ kind: 'toolCall', id: 'c3', call: toolCall() })).toBe(1)
    expect(
      childItemTrimTier({ kind: 'toolCall', id: 'c4', call: toolCall({ subagent: true }) }),
    ).toBe(2)
  })
})
