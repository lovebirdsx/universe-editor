import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { observableValue, type IObservable } from '@universe-editor/platform'
import type {
  AcpGenerationModelStat,
  AcpMessage,
  AcpToolCall,
  AcpUsage,
  IAcpSession,
} from '../../../services/acp/session/acpSessionService.js'
import { MessageThroughputBadge } from '../MessageThroughputBadge.js'
import { SubagentThroughputBadge } from '../SubagentThroughputBadge.js'
import { GenerationSpeedIndicator } from '../GenerationSpeedIndicator.js'
import { SessionCostIndicator } from '../SessionCostIndicator.js'
import { matchGenerationStat } from '../generationMetricsUi.js'

const NO_SPEED = observableValue<number | undefined>('t.none', undefined)

function fakeSession(over: {
  usage?: IAcpSession['usage']
  generationSpeed?: IAcpSession['generationSpeed']
  generationStats?: IAcpSession['generationStats']
  liveSpeeds?: Record<string, IObservable<number | undefined>>
  subagentLiveSpeeds?: Record<string, IObservable<number | undefined>>
}): IAcpSession {
  return {
    usage: over.usage ?? observableValue<AcpUsage | undefined>('t.usage', undefined),
    ...(over.generationSpeed !== undefined ? { generationSpeed: over.generationSpeed } : {}),
    ...(over.generationStats !== undefined ? { generationStats: over.generationStats } : {}),
    getGenerationLiveSpeed: (id: string) => over.liveSpeeds?.[id] ?? NO_SPEED,
    getSubagentGenerationLiveSpeed: (id: string) => over.subagentLiveSpeeds?.[id] ?? NO_SPEED,
  } as unknown as IAcpSession
}

function agentMessage(over: Partial<AcpMessage> = {}): AcpMessage {
  return {
    id: 'm1',
    role: 'agent',
    blocks: [{ type: 'text', text: 'hi' }],
    text: 'hi',
    streaming: false,
    ...over,
  }
}

function subagentCall(over: Partial<AcpToolCall> = {}): AcpToolCall {
  return {
    id: 'task1',
    title: 'Task',
    kind: 'think',
    status: 'in_progress',
    content: [],
    subagent: true,
    ...over,
  } as AcpToolCall
}

afterEach(cleanup)

describe('MessageThroughputBadge', () => {
  it('renders nothing without metrics and without live speed', () => {
    const session = fakeSession({})
    const { container } = render(
      <MessageThroughputBadge message={agentMessage()} session={session} />,
    )
    expect(container.textContent).toBe('')
  })

  it('renders settled speed with a TTFT / duration / token tooltip', () => {
    const session = fakeSession({})
    render(
      <MessageThroughputBadge
        message={agentMessage({
          metrics: { ttftMs: 800, genMs: 3000, estimatedTokens: 60, tokensPerSecond: 20 },
        })}
        session={session}
      />,
    )
    const badge = screen.getByTestId('acp-message-throughput')
    expect(badge.textContent).toContain('20')
    expect(badge.textContent).toContain('tok/s')
    const tooltip = badge.getAttribute('data-tooltip') ?? ''
    expect(tooltip).toContain('0.8s')
    expect(tooltip).toContain('3.0s')
    expect(tooltip).toContain('60')
  })

  it('omits TTFT from the tooltip when ttftMs is absent', () => {
    const session = fakeSession({})
    render(
      <MessageThroughputBadge
        message={agentMessage({
          metrics: { genMs: 1500, estimatedTokens: 12, tokensPerSecond: 8 },
        })}
        session={session}
      />,
    )
    const tooltip = screen.getByTestId('acp-message-throughput').getAttribute('data-tooltip') ?? ''
    expect(tooltip).not.toContain('TTFT')
    expect(tooltip).toContain('1.5s')
    expect(tooltip).toContain('12')
  })

  it('notes interrupted segments in the tooltip', () => {
    const session = fakeSession({})
    render(
      <MessageThroughputBadge
        message={agentMessage({
          metrics: {
            ttftMs: 0,
            genMs: 2000,
            estimatedTokens: 20,
            tokensPerSecond: 10,
            partial: true,
          },
        })}
        session={session}
      />,
    )
    expect(screen.getByTestId('acp-message-throughput').getAttribute('data-tooltip')).toContain(
      'interrupted',
    )
  })

  it('shows live speed from the per-message observable and updates on change', () => {
    const speed = observableValue<number | undefined>('t.live', 12)
    const session = fakeSession({ liveSpeeds: { m1: speed } })
    render(<MessageThroughputBadge message={agentMessage({ streaming: true })} session={session} />)
    const badge = screen.getByTestId('acp-message-throughput')
    expect(badge.textContent).toContain('12')
    expect(badge.getAttribute('data-pending')).toBeNull()
    act(() => speed.set(40, undefined))
    expect(badge.textContent).toContain('40')
  })

  it('shows live speed on a streaming thought message too', () => {
    const speed = observableValue<number | undefined>('t.live', 12)
    const session = fakeSession({ liveSpeeds: { m1: speed } })
    render(
      <MessageThroughputBadge
        message={agentMessage({ role: 'thought', streaming: true })}
        session={session}
      />,
    )
    expect(screen.getByTestId('acp-message-throughput').textContent).toContain('12')
  })

  it('prefers live speed over stale metrics while streaming', () => {
    const speed = observableValue<number | undefined>('t.live', 30)
    const session = fakeSession({ liveSpeeds: { m1: speed } })
    render(
      <MessageThroughputBadge
        message={agentMessage({
          streaming: true,
          metrics: { ttftMs: 0, genMs: 1000, estimatedTokens: 10, tokensPerSecond: 10 },
        })}
        session={session}
      />,
    )
    expect(screen.getByTestId('acp-message-throughput').textContent).toContain('30')
  })

  it('shows a width-reserving pending placeholder while the live speed is not ready', () => {
    const session = fakeSession({})
    render(<MessageThroughputBadge message={agentMessage({ streaming: true })} session={session} />)
    const badge = screen.getByTestId('acp-message-throughput')
    expect(badge.getAttribute('data-pending')).toBe('true')
    expect(badge.textContent).toContain('tok/s')
  })

  it('ignores live speed on a non-active message', () => {
    const speed = observableValue<number | undefined>('t.live', 12)
    const session = fakeSession({ liveSpeeds: { m1: speed } })
    const { container } = render(
      <MessageThroughputBadge message={agentMessage({ streaming: false })} session={session} />,
    )
    expect(container.textContent).toBe('')
  })
})

describe('SubagentThroughputBadge', () => {
  it('renders nothing for a non-subagent tool call', () => {
    const session = fakeSession({})
    const { container } = render(
      <SubagentThroughputBadge
        call={
          {
            ...subagentCall({ throughput: { genMs: 1000, estimatedTokens: 20 } }),
            subagent: false,
          } as unknown as AcpToolCall
        }
        session={session}
      />,
    )
    expect(container.textContent).toBe('')
  })

  it('shows aggregate speed from card totals with duration / token tooltip', () => {
    const session = fakeSession({})
    render(
      <SubagentThroughputBadge
        call={subagentCall({ throughput: { genMs: 2000, estimatedTokens: 40 } })}
        session={session}
      />,
    )
    const badge = screen.getByTestId('acp-subagent-throughput')
    expect(badge.textContent).toContain('20')
    expect(badge.textContent).toContain('tok/s')
    const tooltip = badge.getAttribute('data-tooltip') ?? ''
    expect(tooltip).toContain('2.0s')
    expect(tooltip).toContain('40')
  })

  it('holds the last live speed while running and falls back to totals once settled', () => {
    const live = observableValue<number | undefined>('t.sub', 30)
    const session = fakeSession({ subagentLiveSpeeds: { task1: live } })
    const { rerender } = render(
      <SubagentThroughputBadge
        call={subagentCall({ throughput: { genMs: 2000, estimatedTokens: 40 } })}
        session={session}
      />,
    )
    const badge = screen.getByTestId('acp-subagent-throughput')
    expect(badge.textContent).toContain('30')
    expect(badge.getAttribute('data-tooltip')).toContain('Current')
    act(() => live.set(undefined, undefined))
    expect(badge.textContent).toContain('30')
    rerender(
      <SubagentThroughputBadge
        call={subagentCall({
          status: 'completed',
          throughput: { genMs: 2000, estimatedTokens: 40 },
        })}
        session={session}
      />,
    )
    expect(badge.textContent).toContain('20')
    expect(badge.getAttribute('data-tooltip')).toContain('2.0s')
  })

  it('does not reserve space until a speed is available, then mounts the badge', () => {
    const live = observableValue<number | undefined>('t.sub', undefined)
    const session = fakeSession({ subagentLiveSpeeds: { task1: live } })
    const { container } = render(
      <SubagentThroughputBadge call={subagentCall()} session={session} />,
    )
    expect(container.textContent).toBe('')
    act(() => live.set(24, undefined))
    expect(screen.getByTestId('acp-subagent-throughput').textContent).toContain('24')
  })

  it('keeps the last shown speed when the run settles without aggregated totals', () => {
    const live = observableValue<number | undefined>('t.sub', 30)
    const session = fakeSession({ subagentLiveSpeeds: { task1: live } })
    const { rerender } = render(<SubagentThroughputBadge call={subagentCall()} session={session} />)
    expect(screen.getByTestId('acp-subagent-throughput').textContent).toContain('30')
    act(() => live.set(undefined, undefined))
    rerender(
      <SubagentThroughputBadge call={subagentCall({ status: 'completed' })} session={session} />,
    )
    expect(screen.getByTestId('acp-subagent-throughput').textContent).toContain('30')
  })

  it('renders nothing for a finished sub-agent without totals or live speed', () => {
    const session = fakeSession({})
    const { container } = render(
      <SubagentThroughputBadge call={subagentCall({ status: 'completed' })} session={session} />,
    )
    expect(container.textContent).toBe('')
  })
})

describe('GenerationSpeedIndicator', () => {
  it('hides before any speed is measured', () => {
    const speed = observableValue<number | undefined>('t.speed', undefined)
    const session = fakeSession({ generationSpeed: speed })
    const { container } = render(<GenerationSpeedIndicator session={session} />)
    expect(container.textContent).toBe('')
  })

  it('keeps showing the last measured speed after live sampling stops and replaces it later', () => {
    const speed = observableValue<number | undefined>('t.speed', undefined)
    const session = fakeSession({ generationSpeed: speed })
    render(<GenerationSpeedIndicator session={session} />)
    act(() => speed.set(58, undefined))
    const indicator = screen.getByTestId('acp-generation-speed')
    expect(indicator.textContent).toContain('58')
    expect(indicator.getAttribute('data-tooltip')).toContain('Current generation speed')
    act(() => speed.set(undefined, undefined))
    expect(screen.getByTestId('acp-generation-speed').textContent).toContain('58')
    expect(screen.getByTestId('acp-generation-speed').getAttribute('data-tooltip')).toContain(
      'Last measured generation speed',
    )
    act(() => speed.set(42, undefined))
    expect(screen.getByTestId('acp-generation-speed').textContent).toContain('42')
    expect(screen.getByTestId('acp-generation-speed').getAttribute('data-tooltip')).toContain(
      'Current generation speed',
    )
  })

  it('does not carry a held speed into another mounted session', () => {
    const first = observableValue<number | undefined>('t.speed.first', 58)
    const firstRender = render(
      <GenerationSpeedIndicator session={fakeSession({ generationSpeed: first })} />,
    )
    expect(firstRender.container.textContent).toContain('58')
    firstRender.unmount()
    const second = observableValue<number | undefined>('t.speed.second', undefined)
    const { container } = render(
      <GenerationSpeedIndicator session={fakeSession({ generationSpeed: second })} />,
    )
    expect(container.textContent).toBe('')
  })
})

describe('SessionCostIndicator speed column', () => {
  it('shows per-model speed when generation time was measured', () => {
    const usage = observableValue<AcpUsage | undefined>('t.usage', {
      used: 1000,
      size: 200_000,
      models: [
        {
          model: 'claude-opus-5',
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      ],
    })
    const stats = observableValue<readonly AcpGenerationModelStat[]>('t.stats', [
      { model: 'claude-opus-5', genMs: 2000, estimatedTokens: 40 },
    ])
    render(<SessionCostIndicator session={fakeSession({ usage, generationStats: stats })} />)
    fireEvent.click(screen.getByTestId('acp-session-cost-indicator'))
    const popover = screen.getByTestId('acp-session-cost-popover')
    expect(popover.textContent).toContain('Speed')
    expect(popover.textContent).toContain('20 tok/s')
  })

  it('matches model ids across casing, dates, dotted versions and lane suffixes', () => {
    const stats = [
      { model: 'claude-opus-4-8[1m]', genMs: 1000, estimatedTokens: 20 },
      { model: 'claude-sonnet-5-20260101', genMs: 1000, estimatedTokens: 10 },
    ]
    expect(matchGenerationStat(stats, 'claude-opus-4.8')).toEqual(stats[0])
    expect(matchGenerationStat(stats, 'CLAUDE-OPUS-4-8')).toEqual(stats[0])
    expect(matchGenerationStat(stats, 'claude-sonnet-5[high]')).toEqual(stats[1])
  })

  it('shows a dash for models without measured generation time', () => {
    const usage = observableValue<AcpUsage | undefined>('t.usage', {
      used: 1000,
      size: 200_000,
      models: [
        {
          model: 'gpt-5.5',
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      ],
    })
    render(<SessionCostIndicator session={fakeSession({ usage })} />)
    fireEvent.click(screen.getByTestId('acp-session-cost-indicator'))
    const popover = screen.getByTestId('acp-session-cost-popover')
    expect(popover.textContent).toContain('—')
  })
})
