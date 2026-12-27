/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import type { IConfigurationService, IContextKeyService } from '@universe-editor/platform'
import type { PromptRef } from '../../../../services/acp/promptRef.js'
import type { PromptEditorHandle } from '../../promptEditorTypes.js'
import { PromptRichEditor } from '../PromptRichEditor.js'

function services(): {
  config: IConfigurationService
  contextKeys: IContextKeyService
} {
  const config = {
    get: () => undefined,
    onDidChangeConfiguration: () => ({ dispose: () => undefined }),
  } as unknown as IConfigurationService
  const contextKeys = {
    set: vi.fn(),
  } as unknown as IContextKeyService
  return { config, contextKeys }
}

const REF: PromptRef = {
  id: 'ref-1',
  kind: 'file',
  label: 'src/a.ts',
  uri: 'file:///workspace/src/a.ts',
}

describe('PromptRichEditor', () => {
  it('mounts CodeMirror, seeds text and exposes the textarea-like handle', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    const onChange = vi.fn()
    const { container } = render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask the agent…"
        initialText="**hi**"
        onChange={onChange}
        onEnter={() => false}
      />,
    )

    await waitFor(() => expect(handleRef.current).not.toBeNull())
    expect(container.querySelector('.cm-editor')).not.toBeNull()
    expect(handleRef.current?.getText()).toBe('**hi**')
    expect(handleRef.current?.getCaret()).toBe(6)
    expect(onChange).toHaveBeenCalledWith('**hi**', 6, 'user', 'content')

    handleRef.current?.setText('hello', 5)
    expect(handleRef.current?.getText()).toBe('hello')
    expect(handleRef.current?.getCaret()).toBe(5)
    expect(onChange).toHaveBeenLastCalledWith('hello', 5, 'program', 'content')

    handleRef.current?.replaceRange(0, 5, 'world')
    expect(handleRef.current?.getText()).toBe('world')

    handleRef.current?.insertRef(REF, 0, 0)
    expect(handleRef.current?.listRefs()).toEqual([{ ref: REF, start: 0, end: '@src/a.ts'.length }])
    handleRef.current?.clearRefs()
    expect(handleRef.current?.listRefs()).toEqual([])
  })

  it('moves the alternative version forward on edits', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask"
        onChange={() => undefined}
        onEnter={() => false}
      />,
    )
    await waitFor(() => expect(handleRef.current).not.toBeNull())
    const initialVersion = handleRef.current?.getAlternativeVersionId()
    handleRef.current?.setText('abc')
    expect(handleRef.current?.getAlternativeVersionId()).not.toBe(initialVersion)
  })

  it('reports ready once under StrictMode', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    const onEditorReady = vi.fn()
    render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask"
        onChange={() => undefined}
        onEnter={() => false}
        onEditorReady={onEditorReady}
      />,
    )
    await waitFor(() => expect(onEditorReady).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onEditorReady).toHaveBeenCalledTimes(1)
  })

  it('ignores invalid and overlapping ranges in restoreRefs', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask"
        onChange={() => undefined}
        onEnter={() => false}
      />,
    )
    await waitFor(() => expect(handleRef.current).not.toBeNull())
    handleRef.current?.setText('@src/a.ts @src/a.ts', 19)
    handleRef.current?.restoreRefs([
      { ref: REF, start: -1, end: 0 },
      { ref: REF, start: 0, end: 9 },
      { ref: REF, start: 2, end: 11 },
      { ref: REF, start: 10, end: 19 },
    ])
    expect(handleRef.current?.listRefs()).toEqual([
      { ref: REF, start: 0, end: 9 },
      { ref: REF, start: 10, end: 19 },
    ])
  })

  it('defers a setText issued synchronously from onChange', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    let pending = true
    const onChange = vi.fn((text: string) => {
      if (pending && text === '@src/a.ts ') {
        pending = false
        handleRef.current?.setText('', 0)
      }
    })
    render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask"
        onChange={onChange}
        onEnter={() => false}
      />,
    )
    await waitFor(() => expect(handleRef.current).not.toBeNull())
    handleRef.current?.insertRef(REF, 0, 0)
    await waitFor(() => expect(handleRef.current?.getText()).toBe(''))
    expect(handleRef.current?.listRefs()).toEqual([])
  })

  it('does not steal focus from another text input when mounted with autoFocus', async () => {
    const { config, contextKeys } = services()
    const field = document.createElement('textarea')
    document.body.appendChild(field)
    try {
      field.focus()
      const handleRef = createRef<PromptEditorHandle>()
      render(
        <PromptRichEditor
          handleRef={handleRef}
          configService={config}
          contextKeyService={contextKeys}
          placeholder="Ask"
          autoFocus
          onChange={() => undefined}
          onEnter={() => false}
        />,
      )
      await waitFor(() => expect(handleRef.current).not.toBeNull())
      expect(document.activeElement).toBe(field)
    } finally {
      field.remove()
    }
  })

  it('focuses the editor on mount when autoFocus is set and nothing else holds focus', async () => {
    const { config, contextKeys } = services()
    const handleRef = createRef<PromptEditorHandle>()
    const { container } = render(
      <PromptRichEditor
        handleRef={handleRef}
        configService={config}
        contextKeyService={contextKeys}
        placeholder="Ask"
        autoFocus
        onChange={() => undefined}
        onEnter={() => false}
      />,
    )
    await waitFor(() => expect(handleRef.current).not.toBeNull())
    expect(document.activeElement).toBe(container.querySelector('.cm-content'))
  })
})
