/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/output/OutputModelService.ts
 *  Runs in renderer-dom (needs the Monaco stub via MonacoLoader).
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { LogLevel, type IStorageService } from '@universe-editor/platform'
import { OutputService } from '../OutputService.js'
import { OutputModelService } from '../OutputModelService.js'

function makeStorage(): IStorageService {
  return {
    _serviceBrand: undefined,
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
  } as unknown as IStorageService
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
}

function makeServices(storage = makeStorage()) {
  const output = new OutputService(makeStorage())
  const models = new OutputModelService(output, storage)
  return { output, models, storage }
}

describe('OutputModelService', () => {
  it('acquireModel seeds the model with the channel text', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('hello\n')
    const model = models.acquireModel(ch)
    expect(model.getValue()).toBe('hello\n')
    expect(model.getLanguageId()).toBe('log')
  })

  it('acquireModel returns the same model instance on second call', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const m1 = models.acquireModel(ch)
    const m2 = models.acquireModel(ch)
    expect(m2).toBe(m1)
  })

  it('does not double the content when appends are still buffered at acquire time', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    // append() buffers and flushes on a microtask, so acquiring the model in the
    // same task seeds text the pending flush is about to report again.
    ch.append('a\nb\n')
    const model = models.acquireModel(ch)
    await flushMicrotasks()
    expect(model.getValue()).toBe('a\nb\n')
    expect(model.getValue()).toBe(ch.getText())
  })

  it('mirrors appends that arrive after a buffered acquire', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('seed\n')
    const model = models.acquireModel(ch)
    ch.append('later\n')
    await flushMicrotasks()
    expect(model.getValue()).toBe('seed\nlater\n')
  })

  it('mirrors flushed appends into the model tail', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)

    ch.append('a\n')
    await flushMicrotasks()
    expect(model.getValue()).toBe('a\n')

    ch.appendLine('b')
    ch.appendLine('c')
    await flushMicrotasks()
    expect(model.getValue()).toBe('a\nb\nc\n')
  })

  it('an appender without a model stays lazy (no model created on append)', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('x')
    await flushMicrotasks()
    expect(models.peekModel('main')).toBeUndefined()
  })

  it('clear empties the model', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('data')
    const model = models.acquireModel(ch)
    ch.clear()
    expect(model.getValue()).toBe('')
  })

  it('model content stays identical to channel text across trims', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)
    // Push past the 4MB cap + 256KB slack so head trims kick in.
    for (let i = 0; i < 150_000; i++) {
      ch.appendLine(`entry-${i} with a reasonably long payload line`)
      if (i % 500 === 0) await flushMicrotasks()
    }
    await flushMicrotasks()
    expect(model.getValue()).toBe(ch.getText())
    expect(model.getValue().length).toBeLessThanOrEqual(4.5 * 1024 * 1024)
  }, 20_000)

  it('drops the model and view state when the channel is disposed', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)
    models.saveViewState('main', { fake: true } as never)

    ch.dispose()
    expect(models.peekModel('main')).toBeUndefined()
    expect(models.getViewState('main')).toBeUndefined()
    expect(model.isDisposed()).toBe(true)
  })

  it('a same-named channel recreated after dispose gets a fresh model', () => {
    const { output, models } = makeServices()
    const a = output.createChannel('acp/claude/h1')
    a.append('old')
    const m1 = models.acquireModel(a)
    a.dispose()

    const b = output.createChannel('acp/claude/h1')
    const m2 = models.acquireModel(b)
    expect(m2).not.toBe(m1)
    expect(m2.getValue()).toBe('')
  })

  it('view state save/get round-trips', () => {
    const { models } = makeServices()
    const state = { scrollTop: 42 } as never
    models.saveViewState('main', state)
    expect(models.getViewState('main')).toBe(state)
    models.saveViewState('main', null)
    expect(models.getViewState('main')).toBeUndefined()
  })

  it('autoScroll defaults to true and flips via setAutoScroll', () => {
    const { models } = makeServices()
    expect(models.autoScroll.get()).toBe(true)
    models.setAutoScroll(false)
    expect(models.autoScroll.get()).toBe(false)
  })

  it('getHiddenRanges reflects level filters over the model content', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('[debug] d1\n[info] i1\n[error] e1\n')
    models.acquireModel(ch)

    expect(models.getHiddenRanges('main')).toEqual([])
    models.setLevelHidden(LogLevel.Debug, true)
    expect(models.getHiddenRanges('main')).toEqual([{ startLine: 1, endLineExclusive: 2 }])
    models.setLevelHidden(LogLevel.Debug, false)
    expect(models.getHiddenRanges('main')).toEqual([])
  })

  it('getHiddenRanges reflects the text filter and recomputes after flushes', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('[info] alpha\n[info] beta\n')
    models.acquireModel(ch)

    models.setFilterText('alpha')
    expect(models.getHiddenRanges('main')).toEqual([{ startLine: 2, endLineExclusive: 4 }])

    ch.append('[info] alpha again\n')
    await flushMicrotasks()
    // Model is now alpha / beta / alpha again / '' — only the beta entry hides;
    // the trailing empty line belongs to the matching "alpha again" entry.
    expect(models.getHiddenRanges('main')).toEqual([{ startLine: 2, endLineExclusive: 3 }])

    models.setFilterText('')
    expect(models.getHiddenRanges('main')).toEqual([])
  })

  it('attachHiddenAreas applies ranges through setHiddenAreas and refreshes on filter change', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('[debug] d1\n[info] i1\n')
    models.acquireModel(ch)

    const applied: unknown[][] = []
    const fakeEditor = {
      setHiddenAreas: (ranges: unknown[]) => applied.push(ranges),
    }
    const d = models.attachHiddenAreas('main', fakeEditor as never)
    expect(d).toBeDefined()
    expect(applied).toEqual([[]])

    models.setLevelHidden(LogLevel.Debug, true)
    await flushMicrotasks()
    await new Promise((r) => setTimeout(r, 200))
    const last = applied[applied.length - 1] as Array<{
      startLineNumber: number
      endLineNumber: number
    }>
    // Model is d1 / i1 / '' — only the debug entry hides.
    expect(last.map((r) => [r.startLineNumber, r.endLineNumber])).toEqual([[1, 1]])

    d?.dispose()
    applied.length = 0
    models.setLevelHidden(LogLevel.Debug, false)
    await new Promise((r) => setTimeout(r, 200))
    expect(applied).toEqual([])
  })

  it('a continuous log stream does not postpone the hidden-areas refresh', async () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    ch.append('[info] i0\n')
    models.acquireModel(ch)

    const applied: unknown[][] = []
    models.attachHiddenAreas('main', {
      setHiddenAreas: (ranges: unknown[]) => applied.push(ranges),
    } as never)
    models.setLevelHidden(LogLevel.Info, true)
    applied.length = 0

    // Append faster than the 150ms filter window for ~500ms, as an ACP session
    // does while streaming. A debounced refresh would never fire here.
    const start = Date.now()
    while (Date.now() - start < 500) {
      ch.appendLine('[info] streaming')
      await flushMicrotasks()
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(applied.length).toBeGreaterThan(0)
    const last = applied[applied.length - 1] as Array<{ startLineNumber: number }>
    expect(last.length).toBeGreaterThan(0)
  })

  it('attachHiddenAreas returns undefined when the editor lacks setHiddenAreas', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    models.acquireModel(ch)
    expect(models.attachHiddenAreas('main', {} as never)).toBeUndefined()
  })

  it('persists filter text and hidden levels to workspace storage', () => {
    const { models, storage } = makeServices()
    models.setFilterText('foo, !bar')
    models.setLevelHidden(LogLevel.Debug, true)
    models.setLevelHidden(LogLevel.Trace, true)

    expect(storage.set).toHaveBeenLastCalledWith(
      'output.filter',
      { filterText: 'foo, !bar', hiddenLevels: [LogLevel.Debug, LogLevel.Trace] },
      1, // StorageScope.WORKSPACE
    )
  })

  it('hydrates filter text and hidden levels from workspace storage', async () => {
    const storage = makeStorage()
    storage.get = vi.fn().mockResolvedValue({
      filterText: 'restored',
      hiddenLevels: [LogLevel.Warning, LogLevel.Error],
    })
    const { models } = makeServices(storage)
    await flushMicrotasks()

    expect(models.filterText.get()).toBe('restored')
    expect(models.hiddenLevels.get().has(LogLevel.Warning)).toBe(true)
    expect(models.hiddenLevels.get().has(LogLevel.Error)).toBe(true)
    expect(models.hiddenLevels.get().size).toBe(2)
  })

  it('ignores a malformed persisted filter and starts clean', async () => {
    const storage = makeStorage()
    storage.get = vi.fn().mockResolvedValue('not-an-object')
    const { models } = makeServices(storage)
    await flushMicrotasks()

    expect(models.filterText.get()).toBe('')
    expect(models.hiddenLevels.get().size).toBe(0)
  })

  it('user edits made before hydration resolves are not clobbered', async () => {
    const storage = makeStorage()
    let resolveGet: (value: unknown) => void = () => {}
    storage.get = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve
        }),
    )
    const { models } = makeServices(storage)
    models.setFilterText('typed early')
    models.setLevelHidden(LogLevel.Debug, true)

    resolveGet({ filterText: 'stale', hiddenLevels: [LogLevel.Error] })
    await flushMicrotasks()

    expect(models.filterText.get()).toBe('typed early')
    expect(models.hiddenLevels.get().has(LogLevel.Debug)).toBe(true)
    expect(models.hiddenLevels.get().has(LogLevel.Error)).toBe(false)
  })

  const batch = ('x'.repeat(1023) + '\n').repeat(2048)

  it('compacts after a window of trims, resetting the budget on clear', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)
    const reset = vi.spyOn(model, 'setValue')
    const appendBatch = () => {
      ch.append(batch)
      ch.flushNow()
    }
    for (let i = 0; i < 3; i++) appendBatch()
    expect(reset).not.toHaveBeenCalled()
    ch.clear()
    reset.mockClear()
    for (let i = 0; i < 3; i++) appendBatch()
    expect(reset).not.toHaveBeenCalled()
    appendBatch()
    expect(reset).toHaveBeenCalledTimes(1)
    expect(model.getValue()).toBe(ch.getText())
  })

  it('never inserts a discarded oversized batch and resumes incremental updates', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)
    const edit = vi.spyOn(model, 'applyEdits')
    ch.append(batch.repeat(2) + batch.slice(0, 1024 * 1024) + 'tail\n')
    ch.flushNow()
    expect(edit.mock.calls.length).toBe(0)
    expect(model.getValue()).toBe(ch.getText())
    ch.appendLine('after')
    ch.flushNow()
    expect(edit).toHaveBeenCalledTimes(1)
    expect(model.getValue().endsWith('tail\nafter\n')).toBe(true)
  })

  it('shifts a saved background selection and resets a trimmed viewport within one long line', () => {
    const { output, models } = makeServices()
    output.createChannel('active')
    const ch = output.createChannel('background')
    ch.append('x'.repeat(4 * 1024 * 1024))
    models.acquireModel(ch)
    const cut = 512 * 1024
    models.saveViewState(ch.name, {
      cursorState: [
        {
          inSelectionMode: true,
          selectionStart: { lineNumber: 1, column: cut + 2 },
          position: { lineNumber: 1, column: cut + 8 },
        },
      ],
      viewState: {
        firstPosition: { lineNumber: 1, column: 123 },
        firstPositionDeltaTop: -7,
        scrollLeft: 0,
      },
      contributionsState: {},
    })
    ch.append('y'.repeat(cut))
    ch.flushNow()
    const saved = models.getViewState(ch.name)
    expect(saved?.cursorState[0]?.selectionStart).toEqual({ lineNumber: 1, column: 2 })
    expect(saved?.cursorState[0]?.position).toEqual({ lineNumber: 1, column: 8 })
    expect(saved?.viewState.firstPosition).toEqual({ lineNumber: 1, column: 1 })
    expect(saved?.viewState.firstPositionDeltaTop).toBe(0)
    ch.clear()
    expect(models.getViewState(ch.name)).toBeUndefined()
    models.dispose()
    output.dispose()
  })

  it('restores filters, selection and viewport across compaction without unlocking follow mode', () => {
    const { output, models } = makeServices()
    const ch = output.createChannel('main')
    const model = models.acquireModel(ch)
    const appendBatch = () => {
      ch.append(batch)
      ch.flushNow()
    }
    for (let i = 0; i < 3; i++) appendBatch()
    const editor = {
      getModel: () => model,
      setHiddenAreas: vi.fn(),
      saveViewState: () => ({
        cursorState: [
          {
            inSelectionMode: true,
            selectionStart: { lineNumber: 2000, column: 3 },
            position: { lineNumber: 2500, column: 9 },
          },
        ],
        viewState: {
          firstPosition: { lineNumber: 2200, column: 1 },
          firstPositionDeltaTop: -3,
          scrollLeft: 8,
        },
        contributionsState: {},
      }),
      restoreViewState: vi.fn(),
    }
    models.setFilterText('missing')
    models.setAutoScroll(false)
    const binding = models.attachHiddenAreas('main', editor as never)
    appendBatch()
    expect(editor.setHiddenAreas).toHaveBeenLastCalledWith(expect.any(Array), undefined, true)
    expect(editor.restoreViewState).toHaveBeenCalledWith({
      cursorState: [
        {
          inSelectionMode: true,
          selectionStart: { lineNumber: 1, column: 1 },
          position: { lineNumber: 452, column: 9 },
        },
      ],
      viewState: {
        firstPosition: { lineNumber: 152, column: 1 },
        firstPositionDeltaTop: -3,
        scrollLeft: 8,
      },
      contributionsState: {},
    })
    models.setAutoScroll(true)
    appendBatch()
    appendBatch()
    expect(editor.restoreViewState).toHaveBeenCalledTimes(1)
    expect(models.autoScroll.get()).toBe(true)
    binding?.dispose()
    models.dispose()
    output.dispose()
  })
})
