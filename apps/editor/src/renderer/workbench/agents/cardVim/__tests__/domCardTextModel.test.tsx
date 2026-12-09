import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { buildDomCardTextModel } from '../domCardTextModel.js'

afterEach(() => {
  cleanup()
})

describe('buildDomCardTextModel', () => {
  it('projects paragraphs, inline code, lists and skips buttons/aria-hidden Chrome', () => {
    const { container } = render(
      <div>
        <button type="button">Copy</button>
        <span aria-hidden="true">icon</span>
        <p>
          Hello <code>world</code> and <strong>friends</strong>!
        </p>
        <ul>
          <li>First item</li>
          <li>Second item</li>
        </ul>
      </div>,
    )
    const root = container.firstElementChild as HTMLElement
    const model = buildDomCardTextModel(root)

    expect(model.hasContent).toBe(true)
    expect(model.getLineCount()).toBe(3)
    expect(model.getLineContent(1)).toBe('Hello world and friends!')
    expect(model.getLineContent(2)).toBe('First item')
    expect(model.getLineContent(3)).toBe('Second item')

    // `world` starts at column 7 (1-based) on line 1.
    const spanRange = model.getSpanRange(1, 7, 5)
    expect(spanRange?.toString()).toBe('world')
    expect(model.getElementAt({ line: 1, column: 7 })?.tagName).toBe('CODE')

    // Cross-element selection from `world` (col 7) through `friends` (col 23, exclusive 24).
    const domRange = model.toDomRange({
      startLineNumber: 1,
      startColumn: 7,
      endLineNumber: 1,
      endColumn: 24,
    })
    expect(domRange?.toString()).toBe('world and friends')
  })

  it('handles Monaco-colorized code blocks with nbsp and trailing sentinel <br/>', () => {
    const { container } = render(
      <div>
        <div className="codeBlockWrap">
          <button type="button" data-testid="code-block-copy">
            Copy
          </button>
          <pre>
            <code
              dangerouslySetInnerHTML={{
                __html: '<span>const x = 1</span><br/><span>  return x</span><br/>',
              }}
            />
          </pre>
        </div>
      </div>,
    )
    const root = container.firstElementChild as HTMLElement
    const model = buildDomCardTextModel(root)

    expect(model.getLineCount()).toBe(2)
    expect(model.getLineContent(1)).toBe('const x = 1')
    expect(model.getLineContent(2)).toBe('  return x')
    expect(
      model.getValueInRange({
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: 2,
        endColumn: 11,
      }),
    ).toBe('const x = 1\n  return x')

    // Offset alignment stays 1:1 with the underlying nbsp text node.
    const returnSpan = model.getSpanRange(2, 3, 6)
    expect(returnSpan?.toString()).toBe('return')
  })

  it('preserves literal newlines in plain-text user messages and separates table cells with tabs', () => {
    const { container } = render(
      <div>
        <div data-testid="acp-plaintext">
          <span>{'line one\nline two'}</span>
        </div>
        <table>
          <tbody>
            <tr>
              <td>colA</td>
              <td>colB</td>
            </tr>
          </tbody>
        </table>
      </div>,
    )
    const root = container.firstElementChild as HTMLElement
    const model = buildDomCardTextModel(root)

    expect(model.getLineCount()).toBe(3)
    expect(model.getLineContent(1)).toBe('line one')
    expect(model.getLineContent(2)).toBe('line two')
    expect(model.getLineContent(3)).toBe('colA\tcolB')
    expect(model.getSpanRange(3, 6, 4)?.toString()).toBe('colB')
  })

  it('reports hasContent=false for empty or button-only cards', () => {
    const { container } = render(
      <div>
        <button type="button">Expand</button>
        <div hidden>secret</div>
      </div>,
    )
    const root = container.firstElementChild as HTMLElement
    const model = buildDomCardTextModel(root)
    expect(model.hasContent).toBe(false)
  })
})
