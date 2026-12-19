import { describe, expect, it } from 'vitest'
import {
  applyMermaidSubgraphSourceToggle,
  computeMermaidFenceEdit,
  type MermaidFenceModelEdit,
  type MermaidFenceTextModel,
} from '../mermaidFenceEdit.js'

const CODE = ['flowchart TD', '  subgraph one [One]', '    A --> B', '  end'].join('\n')

function fenceLines(code: string, eol = '\n'): string[] {
  return ['# Doc', '', '```mermaid', ...code.split('\n'), '```', ''].join(eol).split(eol)
}

function offsetOf(
  lines: readonly string[],
  eol: string,
  lineNumber: number,
  column: number,
): number {
  let offset = 0
  for (let line = 1; line < lineNumber; line++)
    offset += (lines[line - 1]?.length ?? 0) + eol.length
  return offset + column - 1
}

function applyEdit(lines: readonly string[], eol: string, edit: MermaidFenceModelEdit): string {
  const text = lines.join(eol)
  const start = offsetOf(lines, eol, edit.startLineNumber, edit.startColumn)
  const end = offsetOf(lines, eol, edit.endLineNumber, edit.endColumn)
  return text.slice(0, start) + edit.text + text.slice(end)
}

class FakeModel implements MermaidFenceTextModel {
  stackPushes = 0
  edits: Array<{ range: object; text: string }> = []
  constructor(
    public lines: string[],
    private readonly eol = '\n',
  ) {}

  getLinesContent(): string[] {
    return [...this.lines]
  }

  getEOL(): string {
    return this.eol
  }

  pushStackElement(): void {
    this.stackPushes++
  }

  pushEditOperations(
    _beforeCursorState: never[] | null,
    edits: Array<{ range: MermaidFenceModelEdit; text: string }>,
  ): null {
    for (const edit of edits) {
      this.edits.push({ range: edit.range, text: edit.text })
      const text = this.lines.join(this.eol)
      const start = offsetOf(
        this.lines,
        this.eol,
        edit.range.startLineNumber,
        edit.range.startColumn,
      )
      const end = offsetOf(this.lines, this.eol, edit.range.endLineNumber, edit.range.endColumn)
      this.lines = (text.slice(0, start) + edit.text + text.slice(end)).split(this.eol)
    }
    return null
  }

  get text(): string {
    return this.lines.join(this.eol)
  }
}

describe('computeMermaidFenceEdit', () => {
  it('inserts an annotation after the matching end line', () => {
    const lines = fenceLines(CODE)
    const result = computeMermaidFenceEdit(lines, 2, CODE, 'one', 'collapsed', '\n')
    expect(result.kind).toBe('edit')
    if (result.kind !== 'edit') return
    expect(result.edit).toEqual({
      startLineNumber: 7,
      startColumn: 6,
      endLineNumber: 7,
      endColumn: 6,
      text: '\n  one@{ view: collapsed }',
    })
    expect(applyEdit(lines, '\n', result.edit)).toBe(
      ['# Doc', '', '```mermaid', CODE, '  one@{ view: collapsed }', '```', ''].join('\n'),
    )
  })

  it('normalizes inserted newlines to the model EOL', () => {
    const lines = fenceLines(CODE, '\r\n')
    const result = computeMermaidFenceEdit(lines, 2, CODE, 'one', 'collapsed', '\r\n')
    expect(result.kind).toBe('edit')
    if (result.kind !== 'edit') return
    expect(result.edit.text).toBe('\r\n  one@{ view: collapsed }')
    expect(applyEdit(lines, '\r\n', result.edit)).toBe(
      ['# Doc', '', '```mermaid', ...CODE.split('\n'), '  one@{ view: collapsed }', '```', ''].join(
        '\r\n',
      ),
    )
  })

  it('replaces an existing view token in place', () => {
    const code = [...CODE.split('\n'), '  one@{ view: "collapsed", tooltip: "x" }'].join('\n')
    const lines = fenceLines(code)
    const result = computeMermaidFenceEdit(lines, 2, code, 'one', 'expanded', '\n')
    expect(result.kind).toBe('edit')
    if (result.kind !== 'edit') return
    expect(result.edit.startLineNumber).toBe(8)
    expect(result.edit.endLineNumber).toBe(8)
    expect(result.edit.text).toBe('"expanded"')
    expect(applyEdit(lines, '\n', result.edit)).toBe(
      [
        '# Doc',
        '',
        '```mermaid',
        ...CODE.split('\n'),
        '  one@{ view: "expanded", tooltip: "x" }',
        '```',
        '',
      ].join('\n'),
    )
  })

  it('returns noop when the subgraph is already at the requested view', () => {
    const code = [...CODE.split('\n'), '  one@{ view: collapsed }'].join('\n')
    const lines = fenceLines(code)
    expect(computeMermaidFenceEdit(lines, 2, code, 'one', 'collapsed')).toEqual({ kind: 'noop' })
  })

  it('refuses fences whose code text does not match the model lines', () => {
    const lines = ['- item', '  ```mermaid', '  flowchart TD', '  subgraph one [One]', '  end']
    expect(computeMermaidFenceEdit(lines, 1, CODE, 'one', 'collapsed')).toEqual({
      kind: 'unmapped',
    })
  })

  it('refuses blockquote fences, wrong languages and out-of-range lines', () => {
    const quoted = ['> ```mermaid', ...CODE.split('\n').map((line) => `> ${line}`)]
    expect(computeMermaidFenceEdit(quoted, 0, CODE, 'one', 'collapsed')).toEqual({
      kind: 'unmapped',
    })
    const wrongLang = ['```ts', ...CODE.split('\n'), '```']
    expect(computeMermaidFenceEdit(wrongLang, 0, CODE, 'one', 'collapsed')).toEqual({
      kind: 'unmapped',
    })
    expect(computeMermaidFenceEdit(fenceLines(CODE), 99, CODE, 'one', 'collapsed')).toEqual({
      kind: 'unmapped',
    })
  })
})

describe('applyMermaidSubgraphSourceToggle', () => {
  it('pushes one undoable edit and updates the model with its EOL', () => {
    const lines = fenceLines(CODE, '\r\n')
    const model = new FakeModel(lines, '\r\n')
    expect(
      applyMermaidSubgraphSourceToggle(model, {
        line: 2,
        code: CODE,
        id: 'one',
        view: 'collapsed',
      }),
    ).toBe('applied')
    expect(model.stackPushes).toBe(2)
    expect(model.edits).toHaveLength(1)
    expect(model.text).toBe(
      ['# Doc', '', '```mermaid', ...CODE.split('\n'), '  one@{ view: collapsed }', '```', ''].join(
        '\r\n',
      ),
    )
  })

  it('reports unmapped without editing when the fence cannot be mapped', () => {
    const model = new FakeModel(['> ```mermaid', ...CODE.split('\n')], '\n')
    expect(
      applyMermaidSubgraphSourceToggle(model, {
        line: 0,
        code: CODE,
        id: 'one',
        view: 'collapsed',
      }),
    ).toBe('unmapped')
    expect(model.stackPushes).toBe(0)
    expect(model.edits).toHaveLength(0)
  })

  it('reports noop for an already-applied view without an edit', () => {
    const code = [...CODE.split('\n'), '  one@{ view: collapsed }'].join('\n')
    const model = new FakeModel(fenceLines(code), '\n')
    expect(
      applyMermaidSubgraphSourceToggle(model, {
        line: 2,
        code,
        id: 'one',
        view: 'collapsed',
      }),
    ).toBe('noop')
    expect(model.stackPushes).toBe(0)
    expect(model.edits).toHaveLength(0)
  })
})
