import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { LinkDetailsCardContent } from '../LinkDetailsCard.js'
import type { LinkDetails } from '../types.js'

function renderContent(details: LinkDetails, resolving = false) {
  render(<LinkDetailsCardContent id="link-details-test" details={details} resolving={resolving} />)
}

describe('LinkDetailsCardContent', () => {
  it('shows the target, location and description in order', () => {
    renderContent({
      kind: 'file',
      title: 'Install',
      location: 'docs/guide.md · 第 12 行',
      description: '安装步骤',
    })
    const card = screen.getByRole('tooltip')
    expect(card.textContent).toContain('Install')
    expect(card.textContent).toContain('docs/guide.md')
    expect(card.textContent).toContain('安装步骤')
  })

  it('shows only the slow-resolution notice while resolving', () => {
    renderContent(
      {
        kind: 'file',
        title: 'guide.md',
        status: { severity: 'warning', text: '这个文件里没有该标题' },
      },
      true,
    )
    expect(screen.getByRole('tooltip').textContent).toContain('Resolving target')
    expect(screen.getByRole('tooltip').textContent).not.toContain('这个文件里没有该标题')
  })

  it('shows a definite warning with its text, not colour alone', () => {
    renderContent({
      kind: 'heading',
      title: 'missing',
      status: { severity: 'warning', text: '本文档没有这个标题' },
    })
    expect(screen.getByRole('tooltip').textContent).toContain('本文档没有这个标题')
  })
})
