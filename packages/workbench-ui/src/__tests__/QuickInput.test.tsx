/*---------------------------------------------------------------------------------------------
 *  Tests for QuickPickPanel prefix-mode behavior (VSCode-style ">" quick access).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Window } from 'happy-dom'
import { useLayoutEffect, useRef } from 'react'
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { QuickInputPanel, QuickPickPanel } from '../feedback/quickInput/QuickInputPanel.js'
import { BUSY_BAR_DELAY_MS } from '../feedback/quickInput/QuickInputProgress.js'
import type { QuickPickState } from '../feedback/quickInput/quickInputViewModel.js'
import type {
  QuickInputNavigationHandle,
  QuickInputNavigationOptions,
} from '../feedback/quickInput/quickInputNavigation.js'
import {
  IQuickInputButton,
  type IQuickPickItem,
  type QuickPickInput,
} from '@universe-editor/platform'

// happy-dom has no layout engine so @tanstack/react-virtual renders 0 visible items.
// Mock it so all items are "visible" and existing text assertions continue to work.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number; estimateSize: (index: number) => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, i) => ({
        index: i,
        key: i,
        start: i * opts.estimateSize(i),
        size: opts.estimateSize(i),
        lane: 0,
        end: (i + 1) * opts.estimateSize(i),
      })),
    getTotalSize: () =>
      Array.from({ length: opts.count }, (_, i) => opts.estimateSize(i)).reduce(
        (total, height) => total + height,
        0,
      ),
    scrollToIndex: vi.fn(),
  }),
}))

afterEach(() => cleanup())

const items = [
  { id: 'cmd.format', label: 'Format Document' },
  { id: 'cmd.line', label: 'Go to Line' },
]

const focusGroupCommands = [
  { id: 'workbench.action.focusNextGroup', label: 'Focus Next Group', description: 'View' },
  { id: 'workbench.action.focusFirstGroup', label: 'Focus First Group', description: 'View' },
  { id: 'workbench.action.focusLastGroup', label: 'Focus Last Group', description: 'View' },
  { id: 'workbench.action.focusPreviousGroup', label: 'Focus Previous Group', description: 'View' },
  {
    id: 'workbench.action.focusRightGroup',
    label: 'Focus Right Editor Group',
    description: 'View',
  },
  { id: 'workbench.action.focusLeftGroup', label: 'Focus Left Editor Group', description: 'View' },
]

function makeState(extra: Partial<QuickPickState> = {}): QuickPickState {
  return { type: 'pick', items, prefix: '>', onAccept: vi.fn(), onHide: vi.fn(), ...extra }
}

describe('QuickPickPanel prefix mode', () => {
  it('prefills the input with the prefix on open', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.value).toBe('>')
    expect(input.getAttribute('spellcheck')).toBe('false')
    // both items visible (empty filter text after stripping prefix)
    expect(screen.getByText('Format Document')).toBeTruthy()
    expect(screen.getByText('Go to Line')).toBeTruthy()
  })

  it('filters items by the text after the prefix', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: '>fmt' } })
    // Fuzzy mode highlights matches, splitting the label across <mark> nodes, so
    // assert on the option's full textContent rather than a single text node.
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('Format Document')
  })

  it('shows a hint and suppresses the list when the prefix is wiped', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.queryByText('Format Document')).toBeNull()
    expect(screen.queryByText('Go to Line')).toBeNull()
    expect(screen.getByText(/Type '>' followed by a command name/)).toBeTruthy()
  })

  it('behaves like a plain picker (no prefix) when state.prefix is undefined', () => {
    render(<QuickPickPanel state={makeState({ prefix: undefined })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: 'line' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('Go to Line')
  })

  it('renders keybinding hint when item has keybinding field', () => {
    const state = makeState({
      items: [{ id: 'cmd.format', label: 'Format Document', keybinding: 'Ctrl+Shift+P' }],
    })
    render(<QuickPickPanel state={state} onClose={() => undefined} />)
    expect(screen.getByText('Ctrl+Shift+P')).toBeTruthy()
  })

  it('reserves an aligned icon column when any item has an icon', () => {
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: [
            { id: 'open', label: 'Open workspace', iconId: 'check' },
            { id: 'closed', label: 'Closed workspace' },
          ],
        })}
        onClose={() => undefined}
      />,
    )

    const iconSlots = screen.getAllByTestId('quick-input-item-icon-slot')
    expect(iconSlots).toHaveLength(2)
    expect(iconSlots[0]?.getAttribute('data-icon-id')).toBe('check')
    expect(iconSlots[1]?.getAttribute('data-icon-id')).toBe('')
  })

  it('does not render keybinding when item has no keybinding field', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    // default items have no keybinding; no unexpected keybinding text should appear
    expect(screen.queryByText('Ctrl+')).toBeNull()
  })

  it('uses word filtering for command labels so focus ri selects Focus Right first', () => {
    render(
      <QuickPickPanel
        state={makeState({ items: focusGroupCommands, filterMode: 'word' })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: '>focus ri' } })

    const options = screen.getAllByRole('option').map((option) => option.textContent)
    expect(options).toHaveLength(1)
    expect(options[0]).toContain('Focus Right Editor Group')
  })

  it('word filter matches "Category: Title" label when searching by category name', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            { id: 'git.commit', label: 'Git: Commit' },
            { id: 'git.push', label: 'Git: Push' },
            { id: 'view.toggle', label: 'View: Toggle Sidebar' },
          ],
          filterMode: 'word',
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: '>git' } })
    expect(screen.getByText('Git: Commit')).toBeTruthy()
    expect(screen.getByText('Git: Push')).toBeTruthy()
    expect(screen.queryByText('View: Toggle Sidebar')).toBeNull()
  })

  it('word filter matches keywords (English title / command id) without rendering them', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            {
              id: 'ai.pickModel',
              label: 'AI: 选择 AI 模型',
              keywords: ['AI: Select AI Model', 'ai.pickModel'],
            },
            { id: 'view.toggle', label: '视图: 切换侧边栏', keywords: ['View: Toggle Sidebar'] },
          ],
          filterMode: 'word',
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement

    // English title matches the Chinese-labeled item.
    fireEvent.change(input, { target: { value: '>Select AI Model' } })
    expect(screen.getByText('AI: 选择 AI 模型')).toBeTruthy()
    expect(screen.queryByText('视图: 切换侧边栏')).toBeNull()
    // The keyword itself is never rendered.
    expect(screen.queryByText('AI: Select AI Model')).toBeNull()

    // Command id matches too.
    fireEvent.change(input, { target: { value: '>ai.pickModel' } })
    expect(screen.getByText('AI: 选择 AI 模型')).toBeTruthy()
  })

  it('fuzzy filter matches an item via its keywords', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            { id: 'ai.pickModel', label: '选择 AI 模型', keywords: ['Select AI Model'] },
            { id: 'other', label: '打开主题' },
          ],
          prefix: undefined,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Select AI' } })
    // Keyword hit surfaces the Chinese-labeled item; the keyword text is not rendered.
    expect(screen.getByText('选择 AI 模型')).toBeTruthy()
    expect(screen.queryByText('打开主题')).toBeNull()
    expect(screen.queryByText('Select AI Model')).toBeNull()
  })

  it('fuzzyKeepOrder filters with fuzzy matching but preserves provider order', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            { id: 'recent', label: 'a x b x c' },
            { id: 'older', label: 'abc' },
            { id: 'unrelated', label: 'zzz' },
          ],
          prefix: undefined,
          filterMode: 'fuzzyKeepOrder',
          mruIds: ['older'],
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'abc' } })

    const options = screen.getAllByRole('option').map((option) => option.textContent)
    // 'abc' is the stronger fuzzy hit and the MRU item, yet neither may re-sort
    // the list — the provider's date order (most recent first) wins.
    expect(options).toHaveLength(2)
    expect(options[0]).toContain('a x b x c')
    expect(options[1]).toContain('abc')
  })

  it('does not match description or detail unless enabled', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            {
              id: 'alpha',
              label: 'Alpha',
              description: 'description-hit',
              detail: 'detail-hit',
            },
          ],
          prefix: undefined,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'description-hit' } })
    expect(screen.queryByText('Alpha')).toBeNull()

    cleanup()
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            {
              id: 'alpha',
              label: 'Alpha',
              description: 'description-hit',
              detail: 'detail-hit',
            },
          ],
          prefix: undefined,
          matchOnDescription: true,
        })}
        onClose={() => undefined}
      />,
    )
    fireEvent.change(screen.getByTestId('quick-input-field'), {
      target: { value: 'description-hit' },
    })
    expect(screen.getByText('Alpha')).toBeTruthy()

    cleanup()
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            {
              id: 'alpha',
              label: 'Alpha',
              description: 'description-hit',
              detail: 'detail-hit',
            },
          ],
          prefix: undefined,
          matchOnDetail: true,
        })}
        onClose={() => undefined}
      />,
    )
    fireEvent.change(screen.getByTestId('quick-input-field'), {
      target: { value: 'detail-hit' },
    })
    expect(screen.getByText('Alpha')).toBeTruthy()
  })

  it('renders separators as group headers and accepts the first selectable item', () => {
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            { type: 'separator', id: 'group.src', label: 'a.ts', description: 'src' },
            { id: 'match.a', label: 'const needle = true' },
          ],
          prefix: undefined,
          filterExternally: true,
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )

    expect(screen.getByTestId('quick-input-separator').textContent).toContain('a.ts')
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([{ id: 'match.a', label: 'const needle = true' }], {
      ctrl: false,
      alt: false,
    })
  })

  it('keeps only separators that have matching items during internal filtering', () => {
    render(
      <QuickPickPanel
        state={makeState({
          items: [
            { type: 'separator', id: 'group.a', label: 'a.ts' },
            { id: 'match.a', label: 'alpha' },
            { type: 'separator', id: 'group.b', label: 'b.ts' },
            { id: 'match.b', label: 'beta' },
          ],
          prefix: undefined,
        })}
        onClose={() => undefined}
      />,
    )

    fireEvent.change(screen.getByTestId('quick-input-field'), { target: { value: 'beta' } })

    expect(screen.queryByText('a.ts')).toBeNull()
    expect(screen.queryByText('alpha')).toBeNull()
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()
  })

  it('renders label highlight ranges', () => {
    const { container } = render(
      <QuickPickPanel
        state={makeState({
          items: [{ id: 'match', label: 'needle', highlights: { label: [{ start: 1, end: 3 }] } }],
          prefix: undefined,
        })}
        onClose={() => undefined}
      />,
    )

    expect(container.querySelector('mark')?.textContent).toBe('ee')
  })

  it('highlights fuzzy matches it computes itself for the symbol picker', () => {
    const { container } = render(
      <QuickPickPanel
        state={makeState({
          prefix: '@',
          items: [
            { type: 'separator', id: 'kind.method', label: 'methods' },
            { id: 's0', label: 'GetEntityData' },
            { id: 's1', label: 'GetAbandonedEntityDataRecords' },
          ],
        })}
        onClose={() => undefined}
      />,
    )

    fireEvent.change(screen.getByTestId('quick-input-field'), {
      target: { value: '@GetEntityData' },
    })

    const options = screen.getAllByRole('option')
    expect(options[0]?.textContent).toContain('GetEntityData')
    // The matched run is wrapped in a <mark> so it can be styled (blue/bold).
    expect(container.querySelector('mark')?.textContent).toBe('GetEntityData')
  })

  it('applies compact presentation to item rows', () => {
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, presentation: 'compact' })}
        onClose={() => undefined}
      />,
    )

    expect(screen.getAllByRole('option')[0]?.className).toContain('compactItem')
  })
})

// `labelColor` is a semantic id, mapped to a CSS class by the panel. The set is
// closed: an id nobody maps must render uncolored rather than throw or borrow
// another row's color (the extension side keeps its own ids in sync with these).
describe('QuickPickPanel label colors', () => {
  const LABEL = 'Force-get: latest revision'
  const COLOR_CLASSES = ['itemLabelModified', 'itemLabelOrphan', 'itemLabelForce']

  const colorState = (labelColor: string) =>
    makeState({
      prefix: undefined,
      items: [{ id: 'row', label: LABEL, labelColor }],
    })

  // The color sits on the label span, not on the row: the row also carries
  // selection/hover classes, and those must not be overridden by a tint.
  const labelClassOf = () => screen.getByText(LABEL).className

  it('maps each known semantic id to its own class', () => {
    const expected: Record<string, string> = {
      modified: 'itemLabelModified',
      orphan: 'itemLabelOrphan',
      force: 'itemLabelForce',
    }
    for (const [id, className] of Object.entries(expected)) {
      const { unmount } = render(
        <QuickPickPanel state={colorState(id)} onClose={() => undefined} />,
      )
      expect(labelClassOf()).toContain(className)
      unmount()
    }
  })

  it('leaves an unmapped id uncolored instead of picking a class at random', () => {
    render(<QuickPickPanel state={colorState('no-such-color')} onClose={() => undefined} />)
    const className = labelClassOf()
    for (const cls of COLOR_CLASSES) expect(className).not.toContain(cls)
  })
})

/**
 * Fires Enter from a layout effect: the new item list is already committed, but
 * QuickPickPanel's passive focus-reconcile effect has not run yet. That is the
 * commit gap where the cursor still points at the previous list's slot.
 */
function PressEnterInCommitGap({ armed }: { armed: boolean }) {
  const fired = useRef(false)
  useLayoutEffect(() => {
    if (!armed || fired.current) return
    fired.current = true
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
  }, [armed])
  return null
}

describe('QuickPickPanel keyboard', () => {
  it('Enter selects the focused item and invokes onAccept + onClose', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={onClose} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('Enter in the list/focus commit gap accepts the match, not the separator', () => {
    // Text search commits [file separator, ...matches]; the preceding empty-list
    // commit leaves the cursor at 0, and the reconcile effect that moves it past
    // the separator runs after the commit. Enter in that gap must not silently
    // no-op on the separator (the picker has no onOk consumer).
    const prompt: IQuickPickItem = { id: 'prompt', label: 'Enter a term to search for.' }
    const match: IQuickPickItem = { id: 'match', label: 'const quick-search-probe-target = 1' }
    const results: QuickPickInput<IQuickPickItem>[] = [
      { type: 'separator', id: 'file.target.txt', label: 'target.txt' },
      match,
    ]
    const onAccept = vi.fn()
    const onClose = vi.fn()
    const ui = (list: QuickPickInput<IQuickPickItem>[], armed: boolean) => (
      <>
        <QuickPickPanel
          state={makeState({ prefix: undefined, items: list, filterExternally: true, onAccept })}
          onClose={onClose}
        />
        <PressEnterInCommitGap armed={armed} />
      </>
    )

    const { rerender } = render(ui([prompt], false))
    rerender(ui([], false)) // runSearch() drops the previous query's rows first
    rerender(ui(results, true)) // Enter fires before the passive focus-reconcile effect

    expect(onAccept).toHaveBeenCalledWith([match], { ctrl: false, alt: false })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('Enter during an IME composition is ignored (does not accept or preventDefault)', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={onClose} />)
    const input = screen.getByTestId('quick-input-field')
    const event = createEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent(input, event)
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('does not report value changes mid-composition, then reports the composed value once', () => {
    // IME bug: reporting onValueChange while composing lets the host autocomplete
    // rewrite the input, which duplicates the committed text. The panel must stay
    // silent during composition and report exactly once on compositionend.
    const onValueChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, filterExternally: true, onValueChange })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement

    fireEvent.compositionStart(input)
    // Intermediate composition keystrokes update the input but must not report.
    fireEvent.change(input, { target: { value: 'a' } })
    expect(onValueChange).not.toHaveBeenCalled()

    // The IME commits; compositionend reports the final value exactly once.
    fireEvent.compositionEnd(input, { target: { value: '啊' } })
    expect(onValueChange).toHaveBeenCalledTimes(1)
    expect(onValueChange).toHaveBeenCalledWith('啊')
  })

  it('reports value changes normally when not composing', () => {
    const onValueChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, filterExternally: true, onValueChange })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.change(input, { target: { value: 'abc' } })
    expect(onValueChange).toHaveBeenCalledWith('abc')
  })

  it('Enter calls preventDefault to prevent the key event from leaking to the editor', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    const event = createEvent.keyDown(input, { key: 'Enter' })
    fireEvent(input, event)
    expect(event.defaultPrevented).toBe(true)
  })

  it('Enter with no matching items does nothing', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept, items: [] })} onClose={onClose} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('ArrowDown moves focus to next item and Enter accepts it', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([items[1]], { ctrl: false, alt: false })
  })

  it('leaves Ctrl+N/P to the workbench — they no longer move the list', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    const down = createEvent.keyDown(input, { key: 'n', ctrlKey: true })
    const up = createEvent.keyDown(input, { key: 'p', ctrlKey: true })

    fireEvent(input, down)
    fireEvent(input, up)
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(down.defaultPrevented).toBe(false)
    expect(up.defaultPrevented).toBe(false)
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
  })

  it('Ctrl+J and Ctrl+K move down and up', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    const selected = () =>
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')
        ?.textContent

    const down = createEvent.keyDown(input, { key: 'j', ctrlKey: true })
    fireEvent(input, down)
    expect(down.defaultPrevented).toBe(true)
    expect(selected()).toContain('Go to Line')

    const up = createEvent.keyDown(input, { key: 'k', ctrlKey: true })
    fireEvent(input, up)
    expect(up.defaultPrevented).toBe(true)
    expect(selected()).toContain('Format Document')
  })

  it('does not treat Ctrl+Shift+J or Ctrl+Alt+J as list navigation', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    const selected = () =>
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')
        ?.textContent

    fireEvent.keyDown(input, { key: 'j', ctrlKey: true, shiftKey: true })
    fireEvent.keyDown(input, { key: 'j', ctrlKey: true, altKey: true })
    expect(selected()).toContain('Format Document')
  })

  it('Ctrl+Enter reports ctrl modifier to onAccept', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: true, alt: false })
  })

  it('Alt+Enter reports alt modifier (new-window gesture)', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter', altKey: true })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: true })
  })

  it('Ctrl+Alt+Enter reports both modifiers (new-window gesture)', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, altKey: true })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: true, alt: true })
  })
})

describe('QuickPickPanel item removal', () => {
  it('Delete on the focused item invokes onItemRemove and removes it from the list', () => {
    const onItemRemove = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel state={makeState({ onItemRemove, onAccept })} onClose={() => undefined} />,
    )
    const input = screen.getByTestId('quick-input-field')
    expect(screen.getByText('Format Document')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Delete' })
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
    expect(screen.queryByText('Format Document')).toBeNull()
    expect(screen.getByText('Go to Line')).toBeTruthy()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('Delete is a no-op when onItemRemove is not provided', () => {
    render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Delete' })
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('renders a remove button per item only when onItemRemove is set', () => {
    const { rerender } = render(<QuickPickPanel state={makeState()} onClose={() => undefined} />)
    expect(screen.queryAllByTestId('quick-input-item-remove')).toHaveLength(0)
    rerender(
      <QuickPickPanel state={makeState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    expect(screen.getAllByTestId('quick-input-item-remove')).toHaveLength(items.length)
  })

  it('clicking the remove button removes the item without accepting', () => {
    const onItemRemove = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove, onAccept })} onClose={onClose} />)
    const removeButtons = screen.getAllByTestId('quick-input-item-remove')
    fireEvent.click(removeButtons[0]!)
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByText('Format Document')).toBeNull()
  })

  it('keeps the row when onItemRemove returns false synchronously', () => {
    const onItemRemove = vi.fn(() => false)
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('keeps the row until the async removal settles, then hides it', async () => {
    let resolveRemoval!: (removed: boolean) => void
    const onItemRemove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRemoval = resolve
        }),
    )
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    })
    // A confirmation dialog is still up — the row must not vanish behind it.
    expect(screen.getByText('Format Document')).toBeTruthy()

    await act(async () => {
      resolveRemoval(true)
      await Promise.resolve()
    })
    expect(screen.queryByText('Format Document')).toBeNull()
  })

  it('keeps the row when an async removal resolves false', async () => {
    const onItemRemove = vi.fn(() => Promise.resolve(false))
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    })
    expect(screen.getByText('Format Document')).toBeTruthy()

    // A refused removal must release the pending slot, not wedge the row.
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    })
    expect(onItemRemove).toHaveBeenCalledTimes(2)
  })

  it('keeps the row when the removal handler rejects', async () => {
    const onItemRemove = vi.fn(() => Promise.reject(new Error('failed')))
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    })
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('ignores repeated remove requests while one is pending', async () => {
    let resolveRemoval!: (removed: boolean) => void
    const onItemRemove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRemoval = resolve
        }),
    )
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    const button = screen.getAllByTestId('quick-input-item-remove')[0]!

    await act(async () => {
      fireEvent.click(button)
      fireEvent.click(button)
    })
    expect(onItemRemove).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRemoval(true)
      await Promise.resolve()
    })
    expect(screen.queryByText('Format Document')).toBeNull()
  })

  it('does not let a previous picker settle removal of a same-id row in the next one', async () => {
    let resolveFirst!: (removed: boolean) => void
    const first = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve
        }),
    )
    const second = vi.fn()
    const { rerender } = render(
      <QuickPickPanel state={makeState({ onItemRemove: first })} onClose={() => undefined} />,
    )
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    })

    // The host swaps in another picker in place; React reuses this component.
    rerender(
      <QuickPickPanel state={makeState({ onItemRemove: second })} onClose={() => undefined} />,
    )
    await act(async () => {
      resolveFirst(true)
      await Promise.resolve()
    })

    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('starts a new pick with a clean removed set', () => {
    const onItemRemove = vi.fn()
    const { rerender } = render(
      <QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />,
    )
    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)
    expect(screen.queryByText('Format Document')).toBeNull()

    rerender(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('Ctrl+X on the focused item removes it in quick-navigate mode', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'x', ctrlKey: true })
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
    expect(screen.queryByText('Format Document')).toBeNull()
    expect(screen.getByText('Go to Line')).toBeTruthy()
  })

  // Locked mode swallows printable keys (the field is readOnly there), so a bare `x`
  // must neither remove a row nor be the way out of the lock.
  it('a bare x neither removes nor unlocks while locked', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    const event = createEvent.keyDown(input, { key: 'x' })
    fireEvent(input, event)
    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(input.readOnly).toBe(true)
    expect(screen.getByTestId('quick-input-hint')).toBeTruthy()
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('a bare x types once Enter handed the field over, so the filter stays usable', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'Enter' })
    const event = createEvent.keyDown(input, { key: 'x' })
    fireEvent(input, event)
    expect(event.defaultPrevented).toBe(false)
    expect(onItemRemove).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'lin' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('Go to Line')
  })

  // Release-to-open: letting go of Ctrl opens the highlighted row, which is the whole
  // point of the Ctrl+Tab gesture — and why the field is read-only until Enter.
  it('releasing Ctrl accepts the focused item in quick-navigate mode', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onAccept,
        })}
        onClose={onClose}
      />,
    )
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
    expect(onClose).toHaveBeenCalled()
  })

  it('x does not remove items outside quick-navigate mode', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, onItemRemove })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'x' })
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  // `removable: false` lets a picker mix closable and non-closable rows — the
  // Ctrl+Tab switcher lists editors (closable) alongside views (not).
  const mixedItems = [
    { id: 'cmd.format', label: 'Format Document', removable: false },
    { id: 'cmd.line', label: 'Go to Line' },
  ]

  it('rows opting out of removal render no remove button', () => {
    render(
      <QuickPickPanel
        state={makeState({ items: mixedItems, onItemRemove: vi.fn() })}
        onClose={() => undefined}
      />,
    )
    expect(screen.getAllByTestId('quick-input-item-remove')).toHaveLength(1)
  })

  it('Delete is a no-op on a row that opted out of removal', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ items: mixedItems, onItemRemove })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Delete' })
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('quick-navigate Ctrl+X is a no-op on a row that opted out of removal', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: mixedItems,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'x', ctrlKey: true })
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(screen.getByText('Format Document')).toBeTruthy()
  })
})

describe('QuickPickPanel Alt+C remove shortcut', () => {
  const fireAltC = (input: HTMLElement, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'c',
      altKey: true,
      ...init,
    })
    // happy-dom 把普通 Alt 也报告为 AltGraph，这里显式模拟浏览器的修饰键状态。
    const getModifierState = event.getModifierState.bind(event)
    vi.spyOn(event, 'getModifierState').mockImplementation((modifier: string) =>
      modifier === 'AltGraph' ? (init.modifierAltGraph ?? false) : getModifierState(modifier),
    )
    fireEvent(input, event)
    return event
  }

  it('removes the highlighted row (not the first) and keeps the panel open', () => {
    const onItemRemove = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove, onAccept })} onClose={onClose} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'ArrowDown' })

    const event = fireAltC(input)

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).toHaveBeenCalledWith(items[1])
    expect(screen.queryByText('Go to Line')).toBeNull()
    expect(screen.getByText('Format Document')).toBeTruthy()
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reuses the async removal flow: refusal keeps the row, pending is de-duplicated', async () => {
    let resolveRemoval!: (removed: boolean) => void
    const onItemRemove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRemoval = resolve
        }),
    )
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')

    await act(async () => {
      fireAltC(input)
    })
    expect(screen.getByText('Format Document')).toBeTruthy()

    await act(async () => {
      fireAltC(input)
    })
    expect(onItemRemove).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRemoval(false)
      await Promise.resolve()
    })
    expect(screen.getByText('Format Document')).toBeTruthy()

    // 取消后释放 pending，允许像点击 × 一样重试。
    await act(async () => {
      fireAltC(input)
    })
    expect(onItemRemove).toHaveBeenCalledTimes(2)
  })

  const actionableItems: IQuickPickItem[] = [
    {
      id: 'row.a',
      label: 'Alpha Row',
      buttons: [
        { iconId: 'settings-gear', tooltip: 'Configure' },
        { iconId: 'x', tooltip: 'Remove', role: 'remove' },
      ],
    },
    {
      id: 'row.b',
      label: 'Bravo Row',
      buttons: [{ iconId: 'settings-gear' }, { iconId: 'x', tooltip: 'Remove' }],
    },
  ]

  it("routes Alt+C to the highlighted row's role:'remove' button", () => {
    const onTriggerItemButton = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: actionableItems, onTriggerItemButton })}
        onClose={onClose}
      />,
    )
    const input = screen.getByTestId('quick-input-field')

    const event = fireAltC(input)

    const row = actionableItems[0]!
    expect(event.defaultPrevented).toBe(true)
    expect(onTriggerItemButton).toHaveBeenCalledWith(row, row.buttons![1], {
      ctrl: false,
      alt: true,
    })
    expect(screen.getByText('Alpha Row')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not trigger buttons without the remove role', () => {
    const onTriggerItemButton = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: actionableItems, onTriggerItemButton })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'ArrowDown' })

    const event = fireAltC(input)

    expect(event.defaultPrevented).toBe(true)
    expect(onTriggerItemButton).not.toHaveBeenCalled()
    expect(screen.getByText('Bravo Row')).toBeTruthy()
  })

  it('prefers the picker-wide remove handler over a role button on the same row', () => {
    const onItemRemove = vi.fn()
    const onTriggerItemButton = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: actionableItems,
          onItemRemove,
          onTriggerItemButton,
        })}
        onClose={() => undefined}
      />,
    )

    fireAltC(screen.getByTestId('quick-input-field'))

    expect(onItemRemove).toHaveBeenCalledWith(actionableItems[0])
    expect(onTriggerItemButton).not.toHaveBeenCalled()
    expect(screen.queryByText('Alpha Row')).toBeNull()
  })

  it('swallows Alt+C without side effects when the picker has no remove affordance', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={makeState({ onAccept })} onClose={onClose} />)

    const event = fireAltC(screen.getByTestId('quick-input-field'))

    expect(event.defaultPrevented).toBe(true)
    expect(screen.getByText('Format Document')).toBeTruthy()
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('swallows Alt+C on an empty list without side effects', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: [], onItemRemove })}
        onClose={() => undefined}
      />,
    )

    const event = fireAltC(screen.getByTestId('quick-input-field'))

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).not.toHaveBeenCalled()
  })

  it('leaves a removable:false row alone even when onItemRemove is wired', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: [
            { id: 'view.row', label: 'View Row', removable: false },
            { id: 'editor.row', label: 'Editor Row' },
          ],
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )

    const event = fireAltC(screen.getByTestId('quick-input-field'))

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(screen.getByText('View Row')).toBeTruthy()
  })

  it.each([
    ['plain c', { key: 'c' }],
    ['Control+Alt+C', { key: 'c', altKey: true, ctrlKey: true }],
    ['Meta+Alt+C', { key: 'c', altKey: true, metaKey: true }],
    ['Shift+Alt+C', { key: 'c', altKey: true, shiftKey: true }],
  ])('%s does not trigger row removal', (_name, init) => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')

    const event = fireAltC(input, { altKey: false, ...init })

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('recognizes macOS Option+C reported as ç with code KeyC', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)

    const event = fireAltC(screen.getByTestId('quick-input-field'), {
      key: 'ç',
      code: 'KeyC',
    })

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
  })

  it.each(['j', 'm', '©'])('does not treat Alt+%s at physical KeyC as removal', (key) => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)

    const event = fireAltC(screen.getByTestId('quick-input-field'), { key, code: 'KeyC' })

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('does not remove when AltGraph is active without Control', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    const event = fireAltC(input, { key: 'ç', code: 'KeyC', modifierAltGraph: true })

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('ignores Alt+C during an IME composition', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={makeState({ onItemRemove })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')

    const event = fireAltC(input, { isComposing: true })

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('removes via Alt+C after Enter unlocks a Ctrl+Tab picker', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter' })

    const event = fireAltC(input)

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
  })

  it('removes via Alt+C while an Alt quick-navigate picker is still locked', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'alt', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )

    const event = fireAltC(screen.getByTestId('quick-input-field'))

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
  })
})

describe('QuickPickPanel quick-navigate remove-C shortcut', () => {
  type CtrlCEventInit = KeyboardEventInit & { modifierAltGraph?: boolean }
  const fireC = (input: HTMLElement, init: CtrlCEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'c',
      ctrlKey: true,
      ...init,
    })
    const getModifierState = event.getModifierState.bind(event)
    vi.spyOn(event, 'getModifierState').mockImplementation((modifier: string) =>
      modifier === 'AltGraph' ? (init.modifierAltGraph ?? false) : getModifierState(modifier),
    )
    fireEvent(input, event)
    return event
  }

  const ctrlNavigateState = (extra: Partial<QuickPickState> = {}): QuickPickState =>
    makeState({
      prefix: undefined,
      quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
      ...extra,
    })

  it('removes the highlighted row while the Ctrl gesture is locked', () => {
    const onItemRemove = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel state={ctrlNavigateState({ onItemRemove, onAccept })} onClose={onClose} />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'ArrowDown' })

    const event = fireC(input)

    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).toHaveBeenCalledWith(items[1])
    expect(screen.queryByText('Go to Line')).toBeNull()
    expect(screen.getByText('Format Document')).toBeTruthy()
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('leaves Ctrl+C alone after Enter unlocks the field', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={ctrlNavigateState({ onItemRemove })} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter' })

    const event = fireC(input)

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('lets Ctrl+C through on a removable:false row', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={ctrlNavigateState({
          items: [
            { id: 'view.row', label: 'View Row', removable: false },
            { id: 'editor.row', label: 'Editor Row' },
          ],
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )

    const event = fireC(screen.getByTestId('quick-input-field'))

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it.each<[string, CtrlCEventInit, boolean]>([
    // A bare printable key is swallowed by the locked field on purpose.
    ['plain c', { ctrlKey: false }, true],
    ['Ctrl+Alt+C', { altKey: true }, false],
    ['Ctrl+Shift+C', { shiftKey: true }, false],
    ['Ctrl+Meta+C', { metaKey: true }, false],
  ])('%s does not trigger row removal', (_name, init, prevented) => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={ctrlNavigateState({ onItemRemove })} onClose={() => undefined} />)
    const event = fireC(screen.getByTestId('quick-input-field'), init)
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(prevented)
  })

  it('does not remove when AltGraph is active', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={ctrlNavigateState({ onItemRemove })} onClose={() => undefined} />)
    const event = fireC(screen.getByTestId('quick-input-field'), { modifierAltGraph: true })
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('ignores the auto-repeat of a held C', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={ctrlNavigateState({ onItemRemove })} onClose={() => undefined} />)
    const event = fireC(screen.getByTestId('quick-input-field'), { repeat: true })
    expect(event.defaultPrevented).toBe(true)
    expect(onItemRemove).not.toHaveBeenCalled()
  })

  it('ignores Ctrl+C during an IME composition', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={ctrlNavigateState({ onItemRemove })} onClose={() => undefined} />)
    const event = fireC(screen.getByTestId('quick-input-field'), { isComposing: true })
    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('keeps Alt+C locked-only for the Alt gesture', () => {
    const onItemRemove = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'alt', initialSelectionIndex: 0 },
          onItemRemove,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'Enter' })

    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'c',
      altKey: true,
    })
    const getModifierState = event.getModifierState.bind(event)
    vi.spyOn(event, 'getModifierState').mockImplementation((modifier: string) =>
      modifier === 'AltGraph' ? false : getModifierState(modifier),
    )
    fireEvent(input, event)

    expect(onItemRemove).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it('does not accept the highlighted row when the modifier is released mid-removal', async () => {
    let resolveRemoval!: (removed: boolean) => void
    const onItemRemove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRemoval = resolve
        }),
    )
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={ctrlNavigateState({ onItemRemove, onAccept })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')

    await act(async () => {
      fireC(input)
    })
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()

    await act(async () => {
      resolveRemoval(false)
      await Promise.resolve()
    })
    expect(screen.getByText('Format Document')).toBeTruthy()
  })

  it('advertises the remove shortcut in the locked hint only when rows are removable', () => {
    const { unmount } = render(
      <QuickPickPanel
        state={ctrlNavigateState({ onItemRemove: vi.fn() })}
        onClose={() => undefined}
      />,
    )
    expect(screen.getByTestId('quick-input-hint').textContent).toContain('Ctrl+C to close')
    unmount()

    render(<QuickPickPanel state={ctrlNavigateState()} onClose={() => undefined} />)
    expect(screen.getByTestId('quick-input-hint').textContent).not.toContain('Ctrl+C to close')
  })
})

describe('QuickPickPanel focus after removal', () => {
  const rows = [
    { id: 'cmd.a', label: 'Alpha' },
    { id: 'cmd.b', label: 'Bravo' },
    { id: 'cmd.c', label: 'Charlie' },
    { id: 'cmd.d', label: 'Delta' },
  ]

  const pickState = (extra: Partial<QuickPickState> = {}): QuickPickState =>
    makeState({ prefix: undefined, items: rows, ...extra })
  const options = () => screen.getAllByRole('option')
  const selectedText = () =>
    options().find((o) => o.getAttribute('aria-selected') === 'true')?.textContent
  const cursorTo = (index: number) => {
    const input = screen.getByTestId('quick-input-field')
    for (let i = 0; i < index; i++) fireEvent.keyDown(input, { key: 'ArrowDown' })
  }

  it('hands the cursor to the row below the removed one and leaves the viewport alone', () => {
    render(
      <QuickPickPanel state={pickState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    cursorTo(2)
    expect(selectedText()).toContain('Charlie')
    const list = screen.getByRole('listbox')
    list.scrollTop = 120

    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[2]!)

    expect(screen.queryByText('Charlie')).toBeNull()
    expect(selectedText()).toContain('Delta')
    expect(list.scrollTop).toBe(120)
  })

  it('clamps to the new last row when the last row is removed', () => {
    render(
      <QuickPickPanel state={pickState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    cursorTo(3)
    expect(selectedText()).toContain('Delta')

    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[3]!)

    expect(selectedText()).toContain('Charlie')
  })

  it('follows the highlighted row when a row above it is removed', () => {
    render(
      <QuickPickPanel state={pickState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    cursorTo(2)

    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)

    expect(screen.queryByText('Alpha')).toBeNull()
    expect(selectedText()).toContain('Charlie')
  })

  it('skips forward over a separator instead of falling back to the top', () => {
    const withSeparator: QuickPickInput[] = [
      { id: 'cmd.a', label: 'Alpha' },
      { id: 'cmd.b', label: 'Bravo' },
      { type: 'separator', id: 'sep.more', label: 'More' },
      { id: 'cmd.c', label: 'Charlie' },
      { id: 'cmd.d', label: 'Delta' },
    ]
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: withSeparator, onItemRemove: vi.fn() })}
        onClose={() => undefined}
      />,
    )
    cursorTo(1)
    expect(selectedText()).toContain('Bravo')

    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[1]!)

    expect(selectedText()).toContain('Charlie')
  })

  it('keeps the cursor on the same row when the host re-derives its items', () => {
    const { rerender } = render(
      <QuickPickPanel state={pickState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    cursorTo(2)

    // The command palette's × removes the row from the picker's own item list
    // instead of hiding it in the panel; same reconciliation must apply.
    rerender(
      <QuickPickPanel
        state={pickState({ items: rows.slice(1), onItemRemove: vi.fn() })}
        onClose={() => undefined}
      />,
    )

    expect(selectedText()).toContain('Charlie')
  })

  it('still resets the cursor to the first row when the filter changes', () => {
    render(
      <QuickPickPanel state={pickState({ onItemRemove: vi.fn() })} onClose={() => undefined} />,
    )
    cursorTo(3)

    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'a' } })

    expect(options().length).toBeGreaterThan(1)
    expect(selectedText()).toBe(options()[0]?.textContent)
  })

  it('still resets to the first row when an externally filtered host narrows the list', () => {
    const externalState = (items: readonly QuickPickInput[]) =>
      pickState({ filterExternally: true, items, onItemRemove: vi.fn() })
    const { rerender } = render(
      <QuickPickPanel state={externalState(rows)} onClose={() => undefined} />,
    )
    cursorTo(2)
    expect(selectedText()).toContain('Charlie')

    // Ctrl+P answering a keystroke: the host re-derives its items and the result
    // is a subset of the previous ones — the same shape a removal produces, and
    // the cursor still has to land on the best match at the top.
    rerender(
      <QuickPickPanel state={externalState([rows[0]!, rows[2]!])} onClose={() => undefined} />,
    )

    expect(selectedText()).toBe(options()[0]?.textContent)
    expect(options()[0]?.textContent).toContain('Alpha')
  })
})

describe('QuickPickPanel quick navigate locked mode', () => {
  const navigateState = (extra: Partial<QuickPickState> = {}): QuickPickState =>
    makeState({
      prefix: undefined,
      quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
      ...extra,
    })

  const field = () => screen.getByTestId('quick-input-field') as HTMLInputElement
  const selectedRow = () =>
    screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')

  it('opens read-only with the quick-navigate hint', () => {
    render(<QuickPickPanel state={navigateState()} onClose={() => undefined} />)
    expect(field().readOnly).toBe(true)
    expect(screen.getByTestId('quick-input-hint').textContent).toContain('Release Ctrl to open')
  })

  it('keeps the cursor on the highlighted row when a row above it is removed', () => {
    render(
      <QuickPickPanel
        state={navigateState({
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 1 },
          items: [
            { id: 'cmd.a', label: 'Alpha' },
            { id: 'cmd.b', label: 'Bravo' },
            { id: 'cmd.c', label: 'Charlie' },
          ],
          onItemRemove: vi.fn(),
        })}
        onClose={() => undefined}
      />,
    )
    // Ctrl+Tab parks the cursor on the second entry (the most recent editor), and
    // the first one is removed from under it.
    expect(selectedRow()?.textContent).toContain('Bravo')

    fireEvent.click(screen.getAllByTestId('quick-input-item-remove')[0]!)

    // Following the index would slide the cursor onto Charlie.
    expect(selectedRow()?.textContent).toContain('Bravo')
  })

  it('Enter hands the field over instead of accepting', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={navigateState({ onAccept })} onClose={onClose} />)
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(field().readOnly).toBe(false)
    expect(screen.queryByTestId('quick-input-hint')).toBeNull()
  })

  // The Tab branch of the switcher had no coverage at all before this.
  it('Tab cycles while locked, and a release after unlocking no longer accepts', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={navigateState({ onAccept })} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'Tab' })
    expect(selectedRow()?.textContent).toContain('Go to Line')

    fireEvent.keyDown(field(), { key: 'Enter' })
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()

    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([items[1]], { ctrl: false, alt: false })
  })

  it('Shift+Tab cycles backwards while locked', () => {
    render(<QuickPickPanel state={navigateState()} onClose={() => undefined} />)
    expect(selectedRow()?.textContent).toContain('Format Document')
    // Wraps past the head of the list to its last row.
    fireEvent.keyDown(field(), { key: 'Tab', shiftKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
  })

  // The lock only silences typing. Everything the switcher does with the keyboard
  // must keep working, or Ctrl+Tab would lose its arrows and its delete affordance.
  it('still navigates and removes rows while locked', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={navigateState({ onItemRemove })} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'ArrowDown' })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'ArrowUp' })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'Delete' })
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
  })

  it('moves with Ctrl+J/K while locked', () => {
    render(<QuickPickPanel state={navigateState()} onClose={() => undefined} />)

    fireEvent.keyDown(field(), { key: 'j', ctrlKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'j', ctrlKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'k', ctrlKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'k', ctrlKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('leaves Ctrl+N/P unclaimed while locked', () => {
    render(<QuickPickPanel state={navigateState()} onClose={() => undefined} />)

    const down = createEvent.keyDown(field(), { key: 'n', ctrlKey: true })
    fireEvent(field(), down)
    expect(down.defaultPrevented).toBe(false)
    expect(selectedRow()?.textContent).toContain('Format Document')

    const up = createEvent.keyDown(field(), { key: 'p', ctrlKey: true })
    fireEvent(field(), up)
    expect(up.defaultPrevented).toBe(false)
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  // The title-bar capsule opens the Alt+S picker without holding a modifier, so
  // bare letters must move instead of merely being swallowed.
  it('moves with bare J/K while locked without a modifier', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)

    fireEvent.keyDown(field(), { key: 'j' })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'j' })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'k' })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'k' })
    expect(selectedRow()?.textContent).toContain('Format Document')

    // Bare P/N are not aliases and must not move.
    fireEvent.keyDown(field(), { key: 'n' })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'p' })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('moves with Alt+J/K while the Alt gesture holds the modifier', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)

    fireEvent.keyDown(field(), { key: 'j', altKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'j', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'k', altKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: 'k', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')

    fireEvent.keyDown(field(), { key: 'n', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
    fireEvent.keyDown(field(), { key: 'p', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('recognises Alt+letter by physical code when Option composes a character', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)

    fireEvent.keyDown(field(), { key: '∆', code: 'KeyJ', altKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
    fireEvent.keyDown(field(), { key: '˚', code: 'KeyK', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('does not navigate on AltGr-shaped Ctrl+Alt+letter', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'j', ctrlKey: true, altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('lets bare J/K type once Enter handed the field over', () => {
    render(<QuickPickPanel state={navigateState()} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'Enter' })

    const event = createEvent.keyDown(field(), { key: 'j' })
    fireEvent(field(), event)
    expect(event.defaultPrevented).toBe(false)

    fireEvent.change(field(), { target: { value: 'line' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('swallows Space while locked, so a multi-select row is not toggled by it', () => {
    const onSelectionChange = vi.fn()
    render(
      <QuickPickPanel
        state={navigateState({ canSelectMany: true, onSelectionChange })}
        onClose={() => undefined}
      />,
    )
    const event = createEvent.keyDown(field(), { key: ' ' })
    fireEvent(field(), event)
    expect(event.defaultPrevented).toBe(true)
    expect(onSelectionChange).not.toHaveBeenCalled()
  })

  it('leaves ordinary pickers unlocked and hint-free', () => {
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, onAccept })}
        onClose={() => undefined}
      />,
    )
    expect(field().readOnly).toBe(false)
    expect(screen.queryByTestId('quick-input-hint')).toBeNull()
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('ignores a release when nothing is selectable', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={navigateState({ items: [], onAccept })} onClose={onClose} />)
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  // Alt+S (cross-window session switching) drives the same gesture with a different
  // modifier, so every branch below has to follow `quickNavigate.modifier` instead of
  // assuming Ctrl — including the trigger key, which the panel only gets for pickers
  // whose opening keystroke is not Tab.
  const altState = (extra: Partial<QuickPickState> = {}): QuickPickState =>
    makeState({
      prefix: undefined,
      quickNavigate: { modifier: 'alt', triggerKey: 's', initialSelectionIndex: 0 },
      ...extra,
    })

  it('names the picker’s own modifier in the hint', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    expect(screen.getByTestId('quick-input-hint').textContent).toContain('Release Alt to open')
  })

  it('releasing Alt accepts the focused item', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(<QuickPickPanel state={altState({ onAccept })} onClose={onClose} />)
    fireEvent.keyUp(document, { key: 'Alt' })
    expect(onAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
    expect(onClose).toHaveBeenCalled()
  })

  it('only the picker’s own modifier releases it', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={altState({ onAccept })} onClose={() => undefined} />)
    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()

    cleanup()
    const ctrlAccept = vi.fn()
    render(
      <QuickPickPanel state={navigateState({ onAccept: ctrlAccept })} onClose={() => undefined} />,
    )
    fireEvent.keyUp(document, { key: 'Alt' })
    expect(ctrlAccept).not.toHaveBeenCalled()
  })

  it('tapping the trigger key walks the list while locked, wrapping around', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    expect(selectedRow()?.textContent).toContain('Format Document')

    fireEvent.keyDown(field(), { key: 's', altKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')

    fireEvent.keyDown(field(), { key: 's', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('Shift reverses the trigger key walk', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'S', altKey: true, shiftKey: true })
    expect(selectedRow()?.textContent).toContain('Go to Line')
  })

  it('swallows a bare trigger key while locked, without moving the focus', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    const event = createEvent.keyDown(field(), { key: 's' })
    fireEvent(field(), event)
    expect(event.defaultPrevented).toBe(true)
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('the trigger key types once Enter handed the field over', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'Enter' })

    const event = createEvent.keyDown(field(), { key: 's' })
    fireEvent(field(), event)
    expect(event.defaultPrevented).toBe(false)

    fireEvent.change(field(), { target: { value: 'line' } })
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]?.textContent).toContain('Go to Line')
  })

  it('the trigger key is inert after unlocking, even with the modifier held', () => {
    render(<QuickPickPanel state={altState()} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 'Enter' })
    fireEvent.keyDown(field(), { key: 's', altKey: true })
    expect(selectedRow()?.textContent).toContain('Format Document')
  })

  it('honours initialSelectionIndex', () => {
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          quickNavigate: { modifier: 'alt', triggerKey: 's', initialSelectionIndex: 1 },
        })}
        onClose={() => undefined}
      />,
    )
    expect(selectedRow()?.textContent).toContain('Go to Line')
  })

  it('ignores the trigger key on an empty list', () => {
    const onAccept = vi.fn()
    render(<QuickPickPanel state={altState({ items: [], onAccept })} onClose={() => undefined} />)
    fireEvent.keyDown(field(), { key: 's', altKey: true })
    fireEvent.keyUp(document, { key: 'Alt' })
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('follows the picker’s modifier for the removal chord', () => {
    const onItemRemove = vi.fn()
    render(<QuickPickPanel state={altState({ onItemRemove })} onClose={() => undefined} />)

    // Ctrl+X belongs to the Ctrl-driven picker only; the alt one must not take it.
    fireEvent.keyDown(field(), { key: 'x', ctrlKey: true })
    expect(onItemRemove).not.toHaveBeenCalled()

    fireEvent.keyDown(field(), { key: 'x', altKey: true })
    expect(onItemRemove).toHaveBeenCalledWith(items[0])
  })
})

describe('QuickPickPanel item buttons', () => {
  const buttonedItems = [
    {
      id: 'cmd.format',
      label: 'Format Document',
      buttons: [{ iconId: 'settings-gear', tooltip: 'Configure Keybinding' }],
    },
    { id: 'cmd.line', label: 'Go to Line' },
  ]

  it('renders an inline button per item only for items carrying buttons', () => {
    render(<QuickPickPanel state={makeState({ items: buttonedItems })} onClose={() => undefined} />)
    const buttons = screen.getAllByTestId('quick-input-item-button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('data-icon-id')).toBe('settings-gear')
  })

  it('clicking an item button fires onTriggerItemButton without accepting the row', () => {
    const onTriggerItemButton = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ items: buttonedItems, onTriggerItemButton, onAccept })}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByTestId('quick-input-item-button'), { altKey: true })
    expect(onTriggerItemButton).toHaveBeenCalledWith(
      buttonedItems[0],
      buttonedItems[0]!.buttons![0]!,
      { ctrl: false, alt: true },
    )
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    // The row stays in the list — the handler owns the lifecycle.
    expect(screen.getByText('Format Document')).toBeTruthy()
  })
})

describe('QuickPickPanel active item (live preview)', () => {
  it('reports the first item on mount and the new item on navigation', () => {
    const onActiveChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, onActiveChange })}
        onClose={() => undefined}
      />,
    )
    expect(onActiveChange).toHaveBeenLastCalledWith(items[0])

    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'ArrowDown' })
    expect(onActiveChange).toHaveBeenLastCalledWith(items[1])
  })

  it('does not re-fire while the focused item id stays the same', () => {
    const onActiveChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, onActiveChange })}
        onClose={() => undefined}
      />,
    )
    onActiveChange.mockClear()
    // Typing a query that keeps the first item focused must not re-report it.
    fireEvent.change(screen.getByTestId('quick-input-field'), { target: { value: 'Format' } })
    expect(onActiveChange).not.toHaveBeenCalled()
  })

  it('reports undefined when the list becomes empty', () => {
    const onActiveChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, onActiveChange })}
        onClose={() => undefined}
      />,
    )
    fireEvent.change(screen.getByTestId('quick-input-field'), { target: { value: 'zzzznomatch' } })
    expect(onActiveChange).toHaveBeenLastCalledWith(undefined)
  })

  it('does not report a stray item when the list is rebuilt under host-managed focus', () => {
    // autoFocusFirstItem=false (simple file dialog): focus sits on a non-zero
    // index, then the host replaces the items (e.g. entering a directory). The
    // panel must NOT report whatever entry now lands at the old index — that would
    // auto-suggest the new folder's first child and clobber the host's input.
    const onActiveChange = vi.fn()
    const folderA = [
      { id: 'pa', label: '..' },
      { id: 'foo', label: 'foo' },
    ]
    const { rerender } = render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folderA,
          filterExternally: true,
          autoFocusFirstItem: false,
          activeItems: [folderA[1]!], // focus "foo" (index 1)
          onActiveChange,
        })}
        onClose={() => undefined}
      />,
    )
    expect(onActiveChange).toHaveBeenLastCalledWith(folderA[1])
    onActiveChange.mockClear()

    // Enter "foo": new listing, focus must reset, NOT report foo's first child
    // ("bar") that happens to sit at the old index 1.
    const folderB = [
      { id: 'pb', label: '..' },
      { id: 'bar', label: 'bar' },
    ]
    rerender(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folderB,
          filterExternally: true,
          autoFocusFirstItem: false,
          onActiveChange,
        })}
        onClose={() => undefined}
      />,
    )
    expect(onActiveChange).not.toHaveBeenCalledWith(folderB[1])
  })

  it('keeps the host-requested row focused when a growing list is rebuilt', () => {
    // Streaming search (quick search) rebuilds `items` every ~100ms while ripgrep
    // is still walking. The reset effect would drag focus back to row 1 on every
    // batch, so the host re-asserts the user's row through activeItems — that only
    // works because the activeItems effect is declared after the reset effect and
    // therefore wins in the same commit. This test fails if they are reordered.
    const onActiveChange = vi.fn()
    const batch1 = [
      { id: 'hit.a', label: 'a.ts' },
      { id: 'hit.b', label: 'b.ts' },
    ]
    const { rerender } = render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: batch1, onActiveChange })}
        onClose={() => undefined}
      />,
    )
    // The user arrows down to the second hit.
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'ArrowDown' })
    expect(onActiveChange).toHaveBeenLastCalledWith(batch1[1])

    const batch2 = [...batch1, { id: 'hit.c', label: 'c.ts' }]
    rerender(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: batch2,
          activeItems: [batch1[1]!],
          onActiveChange,
        })}
        onClose={() => undefined}
      />,
    )

    expect(onActiveChange).toHaveBeenLastCalledWith(batch1[1])
    expect(onActiveChange).not.toHaveBeenLastCalledWith(batch2[0])
  })
})

describe('QuickPickPanel simple-file-dialog extras', () => {
  it('renders a title bar only when state.title is a non-empty string', () => {
    const { rerender } = render(
      <QuickPickPanel state={makeState({ prefix: undefined })} onClose={() => undefined} />,
    )
    expect(screen.queryByTestId('quick-input-title')).toBeNull()

    rerender(
      <QuickPickPanel
        state={makeState({ prefix: undefined, title: 'Open Folder' })}
        onClose={() => undefined}
      />,
    )
    expect(screen.getByTestId('quick-input-title').textContent).toBe('Open Folder')
  })

  it('renders toolbar buttons and fires onTriggerButton on click', () => {
    const onTriggerButton = vi.fn()
    const button: IQuickInputButton = { id: 'eye', iconId: 'eye', tooltip: 'Toggle hidden files' }
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, buttons: [button], onTriggerButton })}
        onClose={() => undefined}
      />,
    )
    const btn = screen.getByTestId('quick-input-button')
    expect(btn.getAttribute('data-tooltip')).toBe('Toggle hidden files')
    fireEvent.click(btn)
    expect(onTriggerButton).toHaveBeenCalledWith(button)
  })

  it('renders an OK button that fires onOk in preference to accepting an item', () => {
    const onOk = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, okLabel: 'Open', onOk, onAccept })}
        onClose={() => undefined}
      />,
    )
    const ok = screen.getByTestId('quick-input-ok')
    expect(ok.textContent).toBe('Open')
    fireEvent.click(ok)
    expect(onOk).toHaveBeenCalledOnce()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('OK falls back to accepting the focused item when onOk is absent', () => {
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, okLabel: 'Open', onAccept })}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getByTestId('quick-input-ok'))
    expect(onAccept).toHaveBeenCalledWith([items[0]], undefined)
  })

  it('applies state.valueSelection to the input selection', () => {
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          value: '/foo/apps',
          valueSelection: [5, 9],
          filterExternally: true,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.value).toBe('/foo/apps')
    expect(input.selectionStart).toBe(5)
    expect(input.selectionEnd).toBe(9)
  })

  it('does not re-apply a stale valueSelection once the user edits the value', () => {
    // Regression: a prefilled filter (e.g. '#' + word-under-cursor) selects the
    // appended text via valueSelection. Typing replaces it — but the stale
    // selection must not be re-applied after the edit, or it selects the
    // just-typed char and every subsequent keystroke replaces instead of
    // appending ('#Test' → 'i' → '#i' → 'n' → '#n' instead of '#in').
    render(
      <QuickPickPanel
        state={makeState({
          prefix: '#',
          value: '#Test',
          valueSelection: [1, 5],
          filterExternally: true,
        })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.value).toBe('#Test')
    expect(input.selectionStart).toBe(1)
    expect(input.selectionEnd).toBe(5)

    // Type 'i' over the selected text: the browser replaces the selection and
    // collapses the caret right after the inserted char.
    input.setSelectionRange(2, 2)
    fireEvent.change(input, { target: { value: '#i' } })
    expect(input.value).toBe('#i')
    expect(input.selectionStart).toBe(2)
    expect(input.selectionEnd).toBe(2)

    // The next keystroke appends rather than replacing (caret ends at 3).
    input.setSelectionRange(3, 3)
    fireEvent.change(input, { target: { value: '#in' } })
    expect(input.value).toBe('#in')
    expect(input.selectionStart).toBe(3)
    expect(input.selectionEnd).toBe(3)
  })

  it('re-applies valueSelection when the host drives a new value (autocomplete)', () => {
    // The file dialog's path autocomplete relies on this: each keystroke makes
    // the host push a new value together with a selection to re-apply.
    const state = makeState({
      prefix: undefined,
      value: '/foo',
      valueSelection: [4, 4],
      filterExternally: true,
    })
    const { rerender } = render(<QuickPickPanel state={state} onClose={() => undefined} />)
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement

    const next = makeState({
      prefix: undefined,
      value: '/foo/apps',
      valueSelection: [5, 9],
      filterExternally: true,
    })
    rerender(<QuickPickPanel state={next} onClose={() => undefined} />)
    expect(input.value).toBe('/foo/apps')
    expect(input.selectionStart).toBe(5)
    expect(input.selectionEnd).toBe(9)
  })

  it('moves focus to the item named by state.activeItems', () => {
    const folders = [
      { id: 'a', label: 'apps' },
      { id: 'b', label: 'src' },
    ]
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folders,
          filterExternally: true,
          activeItems: [folders[1]!],
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([folders[1]], { ctrl: false, alt: false })
  })

  it('does not reset focus to the top when only the value changes (filterExternally)', () => {
    const folders = [
      { id: 'a', label: 'apps' },
      { id: 'b', label: 'src' },
    ]
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: folders, filterExternally: true, onAccept })}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field')
    fireEvent.keyDown(input, { key: 'ArrowDown' }) // focus -> src
    // The host autocompletes the input as the user types: query changes, items do
    // not. Focus must stay on `src`, not snap back to the first item.
    fireEvent.change(input, { target: { value: '/foo/src' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAccept).toHaveBeenCalledWith([folders[1]], { ctrl: false, alt: false })
  })

  it('Enter on an empty list falls back to onOk (open a trailing-separator path)', () => {
    const onOk = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: [], filterExternally: true, onOk, onAccept })}
        onClose={() => undefined}
      />,
    )
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onOk).toHaveBeenCalledOnce()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('autoFocusFirstItem=false: Enter without a selection opens the path via onOk', () => {
    const onOk = vi.fn()
    const onAccept = vi.fn()
    const folders = [
      { id: 'a', label: '..' },
      { id: 'b', label: 'childdir' },
    ]
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folders,
          filterExternally: true,
          autoFocusFirstItem: false,
          onOk,
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )
    // No row is auto-highlighted, so Enter resolves the typed value (the current
    // folder) rather than acting on a stray first item.
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onOk).toHaveBeenCalledOnce()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('autoFocusFirstItem=false: clearing activeItems drops the stale highlight so Enter opens the typed path', () => {
    // Bug 1/2 regression: the user typed a name that prefix-matched an existing
    // entry (so the host highlighted it), then typed further until it no longer
    // matched and the host cleared activeItems. Enter must NOT act on the stale
    // highlight (open the existing entry) — it must fall through to onOk so the
    // host resolves the typed value (offer-create).
    const onOk = vi.fn()
    const onAccept = vi.fn()
    const folders = [
      { id: 'a', label: '..' },
      { id: 'b', label: 'data.txt' },
    ]
    const { rerender } = render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folders,
          filterExternally: true,
          autoFocusFirstItem: false,
          activeItems: [folders[1]!], // "data.txt" highlighted by the autocomplete
          onOk,
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )

    // Typed segment stopped matching: host clears the highlight.
    rerender(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folders,
          filterExternally: true,
          autoFocusFirstItem: false,
          activeItems: [],
          onOk,
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )

    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onOk).toHaveBeenCalledOnce()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('autoFocusFirstItem=false: clicking a row still accepts that row', () => {
    const onAccept = vi.fn()
    const folders = [
      { id: 'a', label: '..' },
      { id: 'b', label: 'childdir' },
    ]
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: folders,
          filterExternally: true,
          autoFocusFirstItem: false,
          keepOpenOnAccept: true,
          onAccept,
        })}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getByRole('option', { name: 'childdir' }))
    expect(onAccept).toHaveBeenCalledWith([folders[1]], { ctrl: false, alt: false })
  })
})

describe('QuickPickPanel multi-select (canSelectMany)', () => {
  const multiItems = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta' },
    { id: 'c', label: 'Gamma' },
  ]

  function makeMultiState(extra: Partial<QuickPickState> = {}): QuickPickState {
    return {
      type: 'pick',
      items: multiItems,
      prefix: undefined,
      canSelectMany: true,
      selectedItems: [],
      onSelectionChange: vi.fn(),
      onAccept: vi.fn(),
      onHide: vi.fn(),
      ...extra,
    }
  }

  it('renders a checkbox per row reflecting selectedItems', () => {
    render(
      <QuickPickPanel
        state={makeMultiState({ selectedItems: [multiItems[1]!] })}
        onClose={() => undefined}
      />,
    )
    const boxes = screen.getAllByTestId('quick-input-item-checkbox')
    expect(boxes).toHaveLength(3)
    expect(boxes.map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
  })

  it('renders no checkboxes when canSelectMany is off', () => {
    render(<QuickPickPanel state={makeState({ prefix: undefined })} onClose={() => undefined} />)
    expect(screen.queryByTestId('quick-input-item-checkbox')).toBeNull()
  })

  it('clicking a checkbox proposes the toggled set without accepting the row', () => {
    const onSelectionChange = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ onSelectionChange, onAccept })}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getAllByTestId('quick-input-item-checkbox')[0]!)
    expect(onSelectionChange).toHaveBeenCalledWith([multiItems[0]])
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('clicking a checked checkbox proposes removing it', () => {
    const onSelectionChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ selectedItems: [multiItems[0]!], onSelectionChange })}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getAllByTestId('quick-input-item-checkbox')[0]!)
    expect(onSelectionChange).toHaveBeenCalledWith([])
  })

  it('Space toggles the focused row in a locally-filtered multi-select picker', () => {
    const onSelectionChange = vi.fn()
    render(
      <QuickPickPanel state={makeMultiState({ onSelectionChange })} onClose={() => undefined} />,
    )
    // autoFocusFirstItem defaults to true: the first row is focused.
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: ' ' })
    expect(onSelectionChange).toHaveBeenCalledWith([multiItems[0]])
  })

  it('Space stays a typed character in externally-filtered pickers (file dialog)', () => {
    const onSelectionChange = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ filterExternally: true, onSelectionChange, onAccept })}
        onClose={() => undefined}
      />,
    )
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: ' ' })
    expect(onSelectionChange).not.toHaveBeenCalled()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('Enter confirms the checked set and closes the panel (locally-filtered)', () => {
    const onOk = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({
          selectedItems: [multiItems[0]!, multiItems[2]!],
          okLabel: 'Force Get',
          onOk,
          onAccept,
        })}
        onClose={onClose}
      />,
    )
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    // Confirming goes through onOk (the whole checked set IS the answer), never
    // onAccept, and the panel must close — the `onOk` contract only fires the
    // event, so without an explicit close the panel stayed on screen.
    expect(onOk).toHaveBeenCalledOnce()
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('Enter with nothing checked is a no-op (matches the disabled OK button)', () => {
    const onOk = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ selectedItems: [], okLabel: 'Force Get', onOk })}
        onClose={onClose}
      />,
    )
    const okButton = screen.getByTestId('quick-input-ok') as HTMLButtonElement
    expect(okButton.disabled).toBe(true)
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onOk).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('clicking the OK button confirms the checked set and closes the panel', () => {
    const onOk = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ selectedItems: [multiItems[1]!], okLabel: 'Force Get', onOk })}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByTestId('quick-input-ok'))
    expect(onOk).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('clicking a row toggles its checkbox instead of accepting (locally-filtered)', () => {
    const onSelectionChange = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel state={makeMultiState({ onSelectionChange, onAccept })} onClose={onClose} />,
    )
    // Click the row body (role=option), not the checkbox span. Clicking the row
    // used to call accept([item]) → onDidAccept + onClose, which cancelled the
    // whole pick for consumers with no onDidAccept handler.
    fireEvent.click(screen.getAllByRole('option')[0]!)
    expect(onSelectionChange).toHaveBeenCalledWith([multiItems[0]])
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('clicking a row still accepts in an externally-filtered multi-select picker (file dialog)', () => {
    // The row-click → toggleCheckbox branch is gated on `!filterExternally`: the
    // file dialog's rows accept (navigate into a folder / pick the path), and an
    // empty checked set legitimately falls back to the typed path. Guards against
    // someone dropping the `!filterExternally` half of the condition.
    const onSelectionChange = vi.fn()
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({ filterExternally: true, onSelectionChange, onAccept })}
        onClose={() => undefined}
      />,
    )
    fireEvent.click(screen.getAllByRole('option')[0]!)
    expect(onAccept).toHaveBeenCalledWith([multiItems[0]], { ctrl: false, alt: false })
    expect(onSelectionChange).not.toHaveBeenCalled()
  })

  it('Enter on a keepOpenOnAccept multi-select picker fires onOk without closing', () => {
    // keepOpenOnAccept means the consumer owns the lifecycle (it calls hide()
    // itself), so the confirm path must NOT close the panel — mirrors accept()'s
    // `if (!keepOpenOnAccept) onClose()` gate.
    const onOk = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={makeMultiState({
          selectedItems: [multiItems[0]!],
          okLabel: 'Apply',
          keepOpenOnAccept: true,
          onOk,
        })}
        onClose={onClose}
      />,
    )
    fireEvent.keyDown(screen.getByTestId('quick-input-field'), { key: 'Enter' })
    expect(onOk).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('QuickPickPanel toolbar buttons', () => {
  it('returns focus to the input after a button is triggered', () => {
    const onTriggerButton = vi.fn()
    const onClose = vi.fn()
    render(
      <QuickPickPanel
        state={{
          type: 'pick',
          items: [
            { id: 'a', label: 'Alpha' },
            { id: 'b', label: 'Beta' },
          ],
          prefix: undefined,
          canSelectMany: true,
          selectedItems: [],
          onSelectionChange: vi.fn(),
          okLabel: 'Sync (0)',
          buttons: [{ id: 'toggleAll', iconId: 'changelist', tooltip: 'Select all' }],
          onTriggerButton,
          onAccept: vi.fn(),
          onHide: vi.fn(),
        }}
        onClose={onClose}
      />,
    )
    const button = screen.getByTestId('quick-input-button')
    button.focus()
    expect(document.activeElement).toBe(button)

    fireEvent.click(button)

    expect(onTriggerButton).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    // The keyboard contract (Space toggles, Enter confirms, arrows navigate) is
    // handled on the input, so a button that keeps focus would swallow all three
    // — Enter would re-trigger the button instead of confirming.
    expect(document.activeElement).toBe(screen.getByTestId('quick-input-field'))
  })
})

describe('QuickPickPanel empty list', () => {
  it('says "no results" once a settled picker has nothing to show', () => {
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: [] })}
        onClose={() => undefined}
      />,
    )
    expect(screen.getByText('No results')).toBeTruthy()
  })

  it('shows a loading placeholder instead while a busy picker is still filling', () => {
    render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: [], busy: true })}
        onClose={() => undefined}
      />,
    )
    // "No results" would be a verdict the picker cannot give yet — the async
    // items are still in flight (e.g. an extension querying p4/Swarm).
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No results')).toBeNull()
  })
})

describe('QuickPickPanel busy bar', () => {
  // Scoped to this describe: the sibling ones keep real timers, and vitest runs
  // the innermost afterEach first, so timers are real again before the file-level
  // `cleanup()` unmounts anything.
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  function renderBusy(extra: Partial<QuickPickState> = {}) {
    return render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, items: [], busy: true, ...extra })}
        onClose={() => undefined}
      />,
    )
  }

  function panel(state: Partial<QuickPickState>) {
    return (
      <QuickPickPanel
        state={makeState({ prefix: undefined, ...state })}
        onClose={() => undefined}
      />
    )
  }

  const bar = () => screen.queryByTestId('quick-input-busy')

  it('holds the bar back until the load outlasts the threshold', () => {
    vi.useFakeTimers()
    renderBusy()

    expect(bar()).toBeNull()
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS - 1)
    })
    expect(bar()).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(bar()).toBeTruthy()
  })

  it('drops the bar as soon as busy clears, without waiting for a timer', () => {
    vi.useFakeTimers()
    const { rerender } = renderBusy()
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS)
    })
    expect(bar()).toBeTruthy()

    rerender(panel({ items: [{ id: 'a', label: 'A' }] }))
    expect(bar()).toBeNull()
  })

  it('re-arms the delay on a fresh busy edge', () => {
    vi.useFakeTimers()
    const { rerender } = renderBusy()
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS - 300)
    })
    expect(bar()).toBeNull()

    rerender(panel({ items: [] }))
    rerender(panel({ items: [], busy: true }))
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS - 300)
    })
    // The second edge starts its own clock instead of inheriting the first one.
    expect(bar()).toBeNull()

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(bar()).toBeTruthy()
  })

  it('keeps the bar up while a busy picker is still filling in items', () => {
    vi.useFakeTimers()
    const { rerender } = renderBusy()
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS)
    })

    rerender(panel({ items: [{ id: 'a', label: 'A' }], busy: true }))
    expect(bar()).toBeTruthy()

    rerender(panel({ items: [{ id: 'a', label: 'A' }] }))
    expect(bar()).toBeNull()
  })

  it('marks the list busy from the first frame, before any bar is painted', () => {
    vi.useFakeTimers()
    renderBusy()

    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true')
    expect(bar()).toBeNull()
    // The loading row is the immediate signal; only the animation waits.
    expect(screen.getByText('Loading…')).toBeTruthy()
  })

  it('clears the busy state once the picker has settled', () => {
    vi.useFakeTimers()
    const { rerender } = renderBusy()
    act(() => {
      vi.advanceTimersByTime(BUSY_BAR_DELAY_MS)
    })
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true')

    rerender(panel({ items: [] }))
    expect(screen.getByRole('listbox').hasAttribute('aria-busy')).toBe(false)
  })
})

describe('QuickPickPanel owner document', () => {
  // 辅助窗口是独立 realm，其 KeyboardEvent 到不了主 renderer 的 document 监听；
  // 松手接受的监听必须跟随面板 portal 进去的那个 document。
  it('accepts the quick-navigate modifier release from the host document', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onAccept,
        })}
        onClose={() => undefined}
        targetDocument={doc}
      />,
    )

    doc.dispatchEvent(new win.KeyboardEvent('keyup', { key: 'Control' }) as unknown as Event)
    expect(onAccept).toHaveBeenCalledTimes(1)
  })

  it('ignores a modifier release delivered to another document', () => {
    const win = new Window()
    const doc = win.document as unknown as Document
    const onAccept = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
          onAccept,
        })}
        onClose={() => undefined}
        targetDocument={doc}
      />,
    )

    fireEvent.keyUp(document, { key: 'Control' })
    expect(onAccept).not.toHaveBeenCalled()
  })
})

describe('QuickPickPanel navigation handle', () => {
  const navigationOptions: QuickInputNavigationOptions = {
    filterLabel: 'Filter',
    browseLabel: 'Browse',
    filterHint: 'Type to filter',
    browseHint: 'Navigate the list',
  }

  const groupedItems: QuickPickInput<IQuickPickItem>[] = [
    { type: 'separator', id: 'sep.a', label: 'Group A' },
    { id: 'row.a', label: 'Alpha' },
    { id: 'row.b', label: 'Bravo' },
    { type: 'separator', id: 'sep.b', label: 'Group B' },
    { id: 'row.c', label: 'Charlie' },
    { id: 'row.d', label: 'Delta' },
  ]

  const multiItems: IQuickPickItem[] = [
    { id: 'multi.a', label: 'Alpha' },
    { id: 'multi.b', label: 'Bravo' },
  ]

  function renderWithNavigation(
    stateExtra: Partial<QuickPickState> = {},
    onClose = vi.fn(),
    navigation: QuickInputNavigationOptions | undefined = navigationOptions,
  ) {
    let handle: QuickInputNavigationHandle | null = null
    const onNavigationHandle = vi.fn((h: QuickInputNavigationHandle | null) => {
      handle = h
    })
    const view = render(
      <QuickPickPanel
        state={makeState({ prefix: undefined, ...stateExtra })}
        onClose={onClose}
        navigation={navigation}
        onNavigationHandle={onNavigationHandle}
      />,
    )
    return {
      ...view,
      onClose,
      onNavigationHandle,
      handle: () => {
        if (!handle) throw new Error('navigation handle was not published')
        return handle
      },
    }
  }

  const field = () => screen.getByTestId('quick-input-field') as HTMLInputElement
  const selectedText = () =>
    screen.getAllByRole('option').find((option) => option.getAttribute('aria-selected') === 'true')
      ?.textContent

  it('publishes the handle while navigation is enabled and clears it on unmount/navigation off', () => {
    const { handle, onNavigationHandle, unmount } = renderWithNavigation()
    const published = handle()
    expect(onNavigationHandle).toHaveBeenLastCalledWith(published)
    expect(published.getElement()).toBe(screen.getByTestId('quick-input'))
    expect(published.getPageSize()).toBe(8)
    unmount()
    expect(onNavigationHandle).toHaveBeenLastCalledWith(null)

    cleanup()
    const state = makeState({ prefix: undefined })
    const offHandle = vi.fn()
    const { rerender } = render(
      <QuickPickPanel
        state={state}
        onClose={() => undefined}
        navigation={navigationOptions}
        onNavigationHandle={offHandle}
      />,
    )
    expect(offHandle).toHaveBeenLastCalledWith(expect.any(Object))
    rerender(
      <QuickPickPanel state={state} onClose={() => undefined} onNavigationHandle={offHandle} />,
    )
    expect(offHandle).toHaveBeenLastCalledWith(null)
  })

  it('does not publish a handle or render navigation chrome without options', () => {
    const onNavigationHandle = vi.fn()
    const { container } = render(
      <QuickPickPanel
        state={makeState({ prefix: undefined })}
        onClose={() => undefined}
        onNavigationHandle={onNavigationHandle}
      />,
    )
    expect(onNavigationHandle).not.toHaveBeenCalled()
    expect(screen.queryByTestId('quick-input-navigation-label')).toBeNull()
    expect(screen.queryByTestId('quick-input-navigation-hint')).toBeNull()
    expect(container.querySelector('[data-navigation]')).toBeNull()
  })

  it('renders the badge/hint and switches read-only appearance with setNavigating', () => {
    const { handle } = renderWithNavigation()
    const root = screen.getByTestId('quick-input')
    const input = field()
    const label = () => screen.getByTestId('quick-input-navigation-label').textContent
    const hint = () => screen.getByTestId('quick-input-navigation-hint').textContent

    expect(root.getAttribute('data-navigation')).toBe('filter')
    expect(label()).toBe('Filter')
    expect(hint()).toBe('Type to filter')
    expect(input.readOnly).toBe(false)
    expect(handle().isNavigating()).toBe(false)

    act(() => handle().setNavigating(true))
    expect(handle().isNavigating()).toBe(true)
    expect(root.getAttribute('data-navigation')).toBe('browse')
    expect(input.readOnly).toBe(true)
    expect(label()).toBe('Browse')
    expect(hint()).toBe('Navigate the list')
    expect(document.activeElement).toBe(input)

    input.blur()
    expect(document.activeElement).not.toBe(input)
    act(() => handle().setNavigating(false))
    expect(handle().isNavigating()).toBe(false)
    expect(root.getAttribute('data-navigation')).toBe('filter')
    expect(input.readOnly).toBe(false)
    expect(label()).toBe('Filter')
    expect(hint()).toBe('Type to filter')
    expect(document.activeElement).toBe(input)
  })

  it('hides the hint when the current mode has none', () => {
    renderWithNavigation({}, vi.fn(), { filterLabel: 'F', browseLabel: 'B' })
    expect(screen.getByTestId('quick-input-navigation-label').textContent).toBe('F')
    expect(screen.queryByTestId('quick-input-navigation-hint')).toBeNull()
  })

  it('counts/indexes selectable rows across separators and clamps moves without wrapping', () => {
    const { handle } = renderWithNavigation({ items: groupedItems })
    expect(handle().getSelectableCount()).toBe(4)
    expect(handle().getPageSize()).toBe(8)
    expect(handle().getActiveIndex()).toBe(0)

    act(() => handle().setActiveIndex(2))
    expect(handle().getActiveIndex()).toBe(2)
    expect(selectedText()).toContain('Charlie')

    act(() => handle().setActiveIndex(99))
    expect(handle().getActiveIndex()).toBe(3)
    expect(selectedText()).toContain('Delta')

    act(() => handle().setActiveIndex(-5))
    expect(handle().getActiveIndex()).toBe(0)
    expect(selectedText()).toContain('Alpha')

    act(() => {
      handle().moveActive(1)
      handle().moveActive(1)
    })
    expect(handle().getActiveIndex()).toBe(2)
    expect(selectedText()).toContain('Charlie')

    act(() => handle().moveActive(10))
    expect(handle().getActiveIndex()).toBe(3)
    act(() => handle().moveActive(1))
    expect(handle().getActiveIndex()).toBe(3)
    expect(selectedText()).toContain('Delta')

    act(() => handle().moveActive(-10))
    expect(handle().getActiveIndex()).toBe(0)
    expect(selectedText()).toContain('Alpha')
  })

  it('filters live for count/active index/accept without waiting for the deferred list', () => {
    const onAccept = vi.fn()
    const { handle } = renderWithNavigation({
      items: focusGroupCommands,
      filterMode: 'word',
      onAccept,
    })
    expect(handle().getSelectableCount()).toBe(focusGroupCommands.length)

    fireEvent.change(field(), { target: { value: 'focus ri' } })
    expect(handle().getSelectableCount()).toBe(1)
    expect(handle().getActiveIndex()).toBe(0)

    act(() => handle().accept())
    expect(onAccept).toHaveBeenCalledWith([focusGroupCommands[4]], { ctrl: false, alt: false })
  })

  it('accept matches native Enter for single select and honours keepOpenOnAccept', () => {
    const nativeAccept = vi.fn()
    const nativeClose = vi.fn()
    const native = renderWithNavigation({ onAccept: nativeAccept }, nativeClose)
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(nativeAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
    expect(nativeClose).toHaveBeenCalledOnce()
    native.unmount()

    const handleAccept = vi.fn()
    const handleClose = vi.fn()
    const viaHandle = renderWithNavigation({ onAccept: handleAccept }, handleClose)
    act(() => viaHandle.handle().accept())
    expect(handleAccept).toHaveBeenCalledWith([items[0]], { ctrl: false, alt: false })
    expect(handleClose).toHaveBeenCalledOnce()
    viaHandle.unmount()

    const keepAccept = vi.fn()
    const keepClose = vi.fn()
    const kept = renderWithNavigation({ onAccept: keepAccept, keepOpenOnAccept: true }, keepClose)
    act(() => kept.handle().accept())
    expect(keepAccept).toHaveBeenCalledOnce()
    expect(keepClose).not.toHaveBeenCalled()
  })

  it('accept confirms the checked set like Enter, guards empty sets, and keeps open on request', () => {
    const onOk = vi.fn()
    const onAccept = vi.fn()
    const onClose = vi.fn()
    const first = renderWithNavigation(
      {
        items: multiItems,
        canSelectMany: true,
        selectedItems: [multiItems[0]!],
        okLabel: 'Apply',
        onOk,
        onAccept,
      },
      onClose,
    )
    act(() => first.handle().setNavigating(true))
    act(() => first.handle().accept())
    expect(onOk).toHaveBeenCalledWith({ ctrl: false, alt: false })
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
    first.unmount()

    const emptyOk = vi.fn()
    const emptyClose = vi.fn()
    const empty = renderWithNavigation(
      {
        items: multiItems,
        canSelectMany: true,
        selectedItems: [],
        okLabel: 'Apply',
        onOk: emptyOk,
      },
      emptyClose,
    )
    act(() => empty.handle().accept())
    expect(emptyOk).not.toHaveBeenCalled()
    expect(emptyClose).not.toHaveBeenCalled()
    empty.unmount()

    const keepOk = vi.fn()
    const keepClose = vi.fn()
    const kept = renderWithNavigation(
      {
        items: multiItems,
        canSelectMany: true,
        selectedItems: [multiItems[0]!],
        okLabel: 'Apply',
        keepOpenOnAccept: true,
        onOk: keepOk,
      },
      keepClose,
    )
    act(() => kept.handle().accept())
    expect(keepOk).toHaveBeenCalledWith({ ctrl: false, alt: false })
    expect(keepClose).not.toHaveBeenCalled()
  })

  it('swallows printable/unhandled keys synchronously after setNavigating(true)', () => {
    const onValueChange = vi.fn()
    const { handle } = renderWithNavigation({ onValueChange })
    const input = field()
    const event = createEvent.keyDown(input, { key: 'a' })
    act(() => {
      handle().setNavigating(true)
      fireEvent(input, event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(input.value).toBe('')
    expect(onValueChange).not.toHaveBeenCalled()

    const backspace = createEvent.keyDown(input, { key: 'Backspace' })
    fireEvent(input, backspace)
    expect(backspace.defaultPrevented).toBe(true)

    fireEvent.change(input, { target: { value: 'a' } })
    expect(input.value).toBe('')
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('returns -1 when nothing is selectable and ignores index changes', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    const { handle } = renderWithNavigation({ items: [], onAccept }, onClose)
    expect(handle().getSelectableCount()).toBe(0)
    expect(handle().getActiveIndex()).toBe(-1)

    act(() => {
      handle().setActiveIndex(2)
      handle().moveActive(1)
    })
    expect(handle().getActiveIndex()).toBe(-1)
    act(() => handle().accept())
    expect(onAccept).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('accept honours the row chosen through the handle', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    const { handle } = renderWithNavigation({ onAccept }, onClose)
    act(() => handle().setActiveIndex(1))
    act(() => handle().accept())
    expect(onAccept).toHaveBeenCalledWith([items[1]], { ctrl: false, alt: false })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps Space multi-select, Delete, arrows and Ctrl+J/K working in navigation mode', () => {
    const onSelectionChange = vi.fn()
    const onItemRemove = vi.fn()
    const { handle } = renderWithNavigation({
      items: multiItems,
      canSelectMany: true,
      selectedItems: [],
      onSelectionChange,
      onItemRemove,
    })
    act(() => handle().setNavigating(true))

    const space = createEvent.keyDown(field(), { key: ' ' })
    fireEvent(field(), space)
    expect(space.defaultPrevented).toBe(true)
    expect(onSelectionChange).toHaveBeenCalledWith([multiItems[0]])

    const ctrlJ = createEvent.keyDown(field(), { key: 'j', ctrlKey: true })
    fireEvent(field(), ctrlJ)
    expect(ctrlJ.defaultPrevented).toBe(true)
    expect(handle().getActiveIndex()).toBe(1)

    fireEvent.keyDown(field(), { key: 'ArrowUp' })
    expect(handle().getActiveIndex()).toBe(0)

    fireEvent.keyDown(field(), { key: 'Delete' })
    expect(onItemRemove).toHaveBeenCalledWith(multiItems[0])
  })

  it('lets Tab cycle in a locked quick-navigate picker while navigating', () => {
    const { handle } = renderWithNavigation({
      quickNavigate: { modifier: 'ctrl', initialSelectionIndex: 0 },
    })
    act(() => handle().setNavigating(true))
    const tab = createEvent.keyDown(field(), { key: 'Tab' })
    fireEvent(field(), tab)
    expect(tab.defaultPrevented).toBe(true)
    expect(selectedText()).toContain('Go to Line')
  })

  it('restores normal typing after setNavigating(false)', () => {
    const { handle } = renderWithNavigation()
    act(() => handle().setNavigating(true))
    act(() => handle().setNavigating(false))
    const event = createEvent.keyDown(field(), { key: 'a' })
    fireEvent(field(), event)
    expect(event.defaultPrevented).toBe(false)

    fireEvent.change(field(), { target: { value: 'line' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
  })

  it('drives an externally filtered item-navigation list through the handle', () => {
    const onAccept = vi.fn()
    const onClose = vi.fn()
    const hostItems: QuickPickInput<IQuickPickItem>[] = [
      { type: 'separator', id: 'sep.recent', label: 'Recently Opened' },
      { id: 'file.a', label: 'a.ts' },
      { id: 'file.b', label: 'b.ts' },
      { type: 'separator', id: 'sep.other', label: 'Other Results' },
      { id: 'file.c', label: 'c.ts' },
    ]
    const { handle } = renderWithNavigation(
      {
        items: hostItems,
        filterExternally: true,
        itemNavigation: true,
        onAccept,
      },
      onClose,
    )
    expect(handle().getSelectableCount()).toBe(3)
    expect(handle().getActiveIndex()).toBe(0)
    expect(selectedText()).toContain('a.ts')

    act(() => handle().moveActive(1))
    expect(handle().getActiveIndex()).toBe(1)
    expect(selectedText()).toContain('b.ts')
    act(() => handle().moveActive(10))
    expect(handle().getActiveIndex()).toBe(2)
    expect(selectedText()).toContain('c.ts')
    act(() => handle().moveActive(-10))
    expect(handle().getActiveIndex()).toBe(0)
    act(() => handle().setActiveIndex(2))
    expect(handle().getActiveIndex()).toBe(2)
    expect(selectedText()).toContain('c.ts')

    act(() => handle().accept())
    expect(onAccept).toHaveBeenCalledWith([{ id: 'file.c', label: 'c.ts' }], {
      ctrl: false,
      alt: false,
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('re-bases an externally filtered item-navigation handle on host-updated items', () => {
    const navigationOptionsForTest = navigationOptions
    const onAccept = vi.fn()
    const firstItems: QuickPickInput<IQuickPickItem>[] = [
      { id: 'file.a', label: 'a.ts' },
      { id: 'file.b', label: 'b.ts' },
    ]
    const secondItems: QuickPickInput<IQuickPickItem>[] = [
      { type: 'separator', id: 'sep.recent', label: 'Recently Opened' },
      { id: 'file.b', label: 'b.ts' },
      { id: 'file.c', label: 'c.ts' },
      { id: 'file.d', label: 'd.ts' },
    ]
    let handle: QuickInputNavigationHandle | null = null
    const onNavigationHandle = vi.fn((h: QuickInputNavigationHandle | null) => {
      handle = h
    })
    const getHandle = () => {
      if (!handle) throw new Error('navigation handle was not published')
      return handle
    }
    const stateFor = (list: QuickPickInput<IQuickPickItem>[]): QuickPickState =>
      makeState({
        prefix: undefined,
        items: list,
        filterExternally: true,
        itemNavigation: true,
        onAccept,
      })
    const { rerender } = render(
      <QuickPickPanel
        state={stateFor(firstItems)}
        onClose={() => undefined}
        navigation={navigationOptionsForTest}
        onNavigationHandle={onNavigationHandle}
      />,
    )
    act(() => getHandle().setNavigating(true))
    act(() => getHandle().moveActive(1))
    expect(getHandle().getActiveIndex()).toBe(1)
    expect(selectedText()).toContain('b.ts')

    rerender(
      <QuickPickPanel
        state={stateFor(secondItems)}
        onClose={() => undefined}
        navigation={navigationOptionsForTest}
        onNavigationHandle={onNavigationHandle}
      />,
    )
    expect(getHandle().getSelectableCount()).toBe(3)
    // The host's fresh items replace the list (a section separator now sits at
    // raw index 0); row b.ts stays highlighted, now at selectable offset 0.
    expect(getHandle().getActiveIndex()).toBe(0)
    expect(selectedText()).toContain('b.ts')

    act(() => getHandle().moveActive(1))
    expect(getHandle().getActiveIndex()).toBe(1)
    expect(selectedText()).toContain('c.ts')
    act(() => getHandle().accept())
    expect(onAccept).toHaveBeenCalledWith([{ id: 'file.c', label: 'c.ts' }], {
      ctrl: false,
      alt: false,
    })
  })

  it('starts in browse on the first commit when initialNavigating is set', () => {
    const { handle } = renderWithNavigation({}, vi.fn(), {
      ...navigationOptions,
      initialNavigating: true,
    })
    const root = screen.getByTestId('quick-input')
    expect(root.getAttribute('data-navigation')).toBe('browse')
    expect(screen.getByTestId('quick-input-navigation-label').textContent).toBe('Browse')
    expect(field().readOnly).toBe(true)
    expect(handle().isNavigating()).toBe(true)
    act(() => handle().setNavigating(false))
    expect(root.getAttribute('data-navigation')).toBe('filter')
    expect(field().readOnly).toBe(false)
  })

  it('keeps typing and host filtering locked out while navigating an externally filtered list', () => {
    const onValueChange = vi.fn()
    const { handle } = renderWithNavigation({
      items: [
        { id: 'file.a', label: 'a.ts' },
        { id: 'file.b', label: 'b.ts' },
      ],
      filterExternally: true,
      itemNavigation: true,
      onValueChange,
    })
    act(() => handle().setNavigating(true))
    const input = field()
    expect(input.readOnly).toBe(true)

    for (const key of [' ', 'j', 'Backspace']) {
      const event = createEvent.keyDown(input, { key })
      fireEvent(input, event)
      expect(event.defaultPrevented).toBe(true)
    }
    expect(input.value).toBe('')
    expect(onValueChange).not.toHaveBeenCalled()

    // Stray change / IME commit racing the navigation gate must not reach the host.
    fireEvent.change(input, { target: { value: 'x' } })
    fireEvent.compositionEnd(input, { data: 'x' })
    expect(onValueChange).not.toHaveBeenCalled()
  })

  it('does not enable navigation for an externally filtered picker without itemNavigation', () => {
    const onNavigationHandle = vi.fn()
    const onValueChange = vi.fn()
    render(
      <QuickPickPanel
        state={makeState({
          prefix: undefined,
          items: [{ id: 'folder.a', label: 'apps' }],
          filterExternally: true,
          onValueChange,
        })}
        onClose={() => undefined}
        navigation={navigationOptions}
        onNavigationHandle={onNavigationHandle}
      />,
    )
    expect(onNavigationHandle).not.toHaveBeenCalled()
    expect(screen.queryByTestId('quick-input-navigation-label')).toBeNull()
    expect(screen.queryByTestId('quick-input-navigation-hint')).toBeNull()
    const input = field()
    expect(input.readOnly).toBe(false)
    fireEvent.change(input, { target: { value: '/foo ' } })
    expect(onValueChange).toHaveBeenLastCalledWith('/foo ')
  })
})

describe('QuickInputPanel input box', () => {
  // The e2e harness drives every quick input through the shared
  // `quick-input-field` testid; the pick path always had it, the input-box
  // branch did not, so `showInputBox` callers (extensions included) were
  // undrivable end-to-end.
  it('exposes the shared field testid and submits the typed value', () => {
    const onInput = vi.fn()
    render(
      <QuickInputPanel
        state={{
          type: 'input',
          inputPrompt: 'Surface Id (Probe)',
          inputValue: 'default',
          placeholder: 'default',
          onInput,
        }}
        onClose={() => undefined}
      />,
    )
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.value).toBe('default')
    fireEvent.change(input, { target: { value: 'custom' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onInput).toHaveBeenCalledWith('custom')
  })
})
