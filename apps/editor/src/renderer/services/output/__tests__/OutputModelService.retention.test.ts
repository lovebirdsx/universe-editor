import { expect, it, vi } from 'vitest'
import { Event, type IStorageService } from '@universe-editor/platform'
import { OutputService } from '../OutputService.js'
import { OutputModelService } from '../OutputModelService.js'

// renderer-node：只替换 Monaco 的浏览器服务，保留真实 TextModel 和 PieceTree。
vi.mock('../../../workbench/editor/monaco/MonacoLoader.js', async () => {
  // @ts-expect-error Monaco 内部 ESM 模块没有类型声明
  const { TextModel } = await import('monaco-editor/esm/vs/editor/common/model/textModel.js')
  // @ts-expect-error Monaco 内部 ESM 模块没有类型声明
  const { Range } = await import('monaco-editor/esm/vs/editor/common/core/range.js')
  const editor = {
    getModel: () => null,
    createModel: (value: string, languageId: string) =>
      new TextModel(
        value,
        languageId,
        TextModel.DEFAULT_CREATION_OPTIONS,
        null,
        { removeElements() {} },
        { requestRichLanguageFeatures() {} },
        { onDidChange: Event.None },
        { createInstance: () => ({ handleDidChangeContent() {}, dispose() {} }) },
      ),
  }
  return { MonacoLoader: { get: () => ({ Uri: { parse: String }, Range, editor }) } }
})

// getValueLength() 只反映树节点引用的正文，已删除的历史仍可能被底层缓冲持有。
function pieceTreeBufferedChars(model: unknown): number {
  type Storage = { _buffer: { _pieceTree: { _buffers: Array<{ buffer: string }> } } }
  const buffers = (model as Storage)._buffer._pieceTree._buffers
  return buffers.reduce((sum, entry) => sum + entry.buffer.length, 0)
}

function makeServices() {
  const storage = {
    get: async () => undefined,
    set: vi.fn(),
    remove: vi.fn(),
    onDidChangeWorkspaceScope: Event.None,
  } as unknown as IStorageService
  const output = new OutputService(storage)
  return { output, models: new OutputModelService(output, storage) }
}

it('keeps the first retained line across mixed EOLs and a CRLF split over flushes', () => {
  const { output, models } = makeServices()
  try {
    const channel = output.createChannel('mixed')
    const model = models.acquireModel(channel)
    for (const part of [
      'a'.repeat(512 * 1024) + '\nkeep\r\nx\r',
      '\n',
      'z'.repeat(4 * 1024 * 1024 - 64),
    ]) {
      channel.append(part)
      channel.flushNow()
    }
    expect(channel.getText().startsWith('keep\r\nx\r\n')).toBe(true)
    expect(model.getLineContent(1)).toBe('keep')
    expect(model.getLineContent(2)).toBe('x')
    expect(model.getLineCount()).toBe(3)
  } finally {
    models.dispose()
    output.dispose()
  }
})

it('joins a split CRLF after seeding but not across a clear', () => {
  const { output, models } = makeServices()
  try {
    const channel = output.createChannel('seeded')
    channel.append('first\r')
    const model = models.acquireModel(channel)
    channel.append('\nsecond\r')
    channel.flushNow()
    expect(model.getLinesContent()).toEqual(['first', 'second', ''])
    channel.clear()
    channel.append('\nafter')
    channel.flushNow()
    expect(model.getLinesContent()).toEqual(['', 'after'])
  } finally {
    models.dispose()
    output.dispose()
  }
})

// 分别走 Monaco 的共享追加缓冲（< 65535 码元）和新分块路径。
it.each([32, 192])(
  'bounds real Monaco storage for a background channel (%i Ki characters per flush)',
  (batchKi) => {
    const { output, models } = makeServices()
    try {
      output.createChannel('active')
      const channel = output.createChannel('background')
      const model = models.acquireModel(channel)
      let peak = 0
      for (let i = 0; i < (12 * 1024) / batchKi; i++) {
        channel.append((String(i).padEnd(1023, 'x') + '\n').repeat(batchKi))
        channel.flushNow()
        peak = Math.max(peak, pieceTreeBufferedChars(model))
      }
      expect(channel.retainedChars).toBeGreaterThan(3.9 * 1024 * 1024)
      expect(model.getValue()).toBe(channel.getText())
      expect(peak).toBeLessThanOrEqual(8.5 * 1024 * 1024)
    } finally {
      models.dispose()
      output.dispose()
    }
  },
  20_000,
)
