/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for ToolCallCard — kind-based body rendering (read collapse, execute
 *  terminal output) and the status icon.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  IConfigurationService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  InstantiationService,
  ServiceCollection,
} from '@universe-editor/platform'
import type {
  IConfigurationService as IConfigurationServiceType,
  IEditorGroupsService as IEditorGroupsServiceType,
  IEditorResolverService as IEditorResolverServiceType,
  IEditorService as IEditorServiceType,
} from '@universe-editor/platform'
import type {
  AcpMessage,
  AcpToolCall,
  AcpToolCallStatus,
} from '../../../services/acp/session/acpSessionService.js'
import type { IAcpSession } from '../../../services/acp/session/acpSessionModel.js'
import type { CollapseMode } from '../../../services/acp/session/acpChatViewStateCache.js'
import { AcpSessionOutlineRegistry } from '../../../services/acp/session/acpSessionOutlineRegistry.js'
import type { IAcpSessionOutlineController } from '../../../services/acp/session/acpSessionOutlineRegistry.js'
import { memoryTrimmedNotice } from '../../../services/acp/session/acpSession.js'
import { resolveChatContextTarget } from '../../../services/acp/chatContextTarget.js'
import { ToolCallCard } from '../ToolCallCard.js'
import { ServicesContext } from '../../useService.js'
import {
  readHeapFlowTotals,
  type HeapFlowName,
  type HeapFlowSnapshot,
} from '../../../services/memory/heapFlowCounters.js'

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => new Promise(() => {}) },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  AcpSessionOutlineRegistry._resetForTests()
  openedInGroup.length = 0
  openedInWhichGroup.length = 0
  resolvedOpens.length = 0
})

function makeCall(overrides: Partial<AcpToolCall>): AcpToolCall {
  return {
    id: 't1',
    title: 'a tool call',
    kind: 'other',
    status: 'completed',
    text: '',
    blocks: [],
    diffs: [],
    ...overrides,
  }
}

function makeChildMessage(text: string): AcpMessage {
  return {
    id: `cm-${text}`,
    role: 'agent',
    text,
    blocks: [{ type: 'text', text }],
    streaming: false,
  }
}

/** Captures editors opened through the group service (the preview button's route). */
const openedInGroup: unknown[] = []

/** Which group each `openedInGroup` entry landed in, in the same order. */
const openedInWhichGroup: ('main' | 'side')[] = []

/** Captures files opened through the resolver (the "Open File" button's route). */
const resolvedOpens: { resource: unknown; options: unknown }[] = []

interface StubGroup {
  readonly editors: unknown[]
  readonly findEditor: () => undefined
  readonly openEditor: ReturnType<typeof vi.fn>
}

function makeStubGroup(id: 'main' | 'side'): StubGroup {
  const editors: unknown[] = []
  return {
    // openSingletonWithTarget scans group.editors by input id for the globally
    // unique preview; keep the list in sync with what openEditor receives.
    editors,
    // No preview is ever already open in these tests, so the dedupe lookup that
    // openPreviewInGroup performs always misses.
    findEditor: () => undefined,
    openEditor: vi.fn((input: unknown) => {
      editors.push(input)
      openedInGroup.push(input)
      openedInWhichGroup.push(id)
      return Promise.resolve(undefined)
    }),
  }
}

/**
 * A two-group stand-in: `main` is where the card lives, `side` is added on the
 * first beside-open and reused by every later one from the same source —
 * mirroring EditorGroupsService's findGroup(Right) ?? addGroup(Right) sequence,
 * including activateGroup moving `activeGroup` onto the group just opened into.
 */
function makeGroupsService(): IEditorGroupsServiceType {
  const main = makeStubGroup('main')
  let side: StubGroup | undefined
  let active: StubGroup = main
  const all = (): StubGroup[] => (side ? [main, side] : [main])
  return {
    _serviceBrand: undefined,
    get activeGroup() {
      return active
    },
    get openTargetGroup() {
      return active
    },
    get groups() {
      return all()
    },
    get count() {
      return all().length
    },
    getGroups: all,
    findGroup: (_scope: unknown, source: unknown) => (source === main ? side : undefined),
    addGroup: vi.fn(() => {
      side = makeStubGroup('side')
      return side
    }),
    activateGroup: vi.fn((group: unknown) => {
      active = group as StubGroup
      return group
    }),
  } as unknown as IEditorGroupsServiceType
}

interface CardExtras {
  /** Session id; the card only needs `id` for the jump action. */
  sessionId?: string
  exploreResultKey?: string
  exploreResultPath?: string
  /** Drives the shared collapse store, as ChatBody does. */
  collapseMode?: CollapseMode
  collapsed?: boolean
  activitySuppressed?: boolean
}

function cardElement(call: AcpToolCall, extras: CardExtras, inst: InstantiationService) {
  return (
    <ServicesContext.Provider value={inst}>
      <ul>
        <ToolCallCard
          call={call}
          {...(extras.sessionId !== undefined
            ? { session: { id: extras.sessionId } as unknown as IAcpSession }
            : {})}
          {...(extras.exploreResultKey !== undefined
            ? { exploreResultKey: extras.exploreResultKey }
            : {})}
          {...(extras.exploreResultPath !== undefined
            ? { exploreResultPath: extras.exploreResultPath }
            : {})}
          {...(extras.collapseMode !== undefined
            ? {
                subtreeCollapse: {
                  stickyKey: `t:${call.id}`,
                  depth: 0,
                  collapse: {
                    mode: extras.collapseMode,
                    overrides: new Map<string, boolean>(),
                    openSubagent: null,
                  },
                  toggle: () => {},
                  ...(extras.activitySuppressed !== undefined
                    ? { activitySuppressed: extras.activitySuppressed }
                    : {}),
                },
              }
            : {})}
          {...(extras.collapsed !== undefined ? { collapsed: extras.collapsed } : {})}
        />
      </ul>
    </ServicesContext.Provider>
  )
}

function renderCard(
  call: AcpToolCall,
  config: Record<string, unknown> = {},
  extras: CardExtras = {},
) {
  const services = new ServiceCollection()
  services.set(IEditorService, {
    _serviceBrand: undefined,
    openEditor: vi.fn().mockResolvedValue(undefined),
  } as unknown as IEditorServiceType)
  services.set(IConfigurationService, {
    _serviceBrand: undefined,
    get: (key: string) => config[key],
  } as unknown as IConfigurationServiceType)
  const groups = makeGroupsService()
  services.set(IEditorGroupsService, groups)
  services.set(IEditorResolverService, {
    _serviceBrand: undefined,
    openEditor: vi.fn((resource: unknown, options: unknown) => {
      resolvedOpens.push({ resource, options })
      return Promise.resolve(undefined)
    }),
  } as unknown as IEditorResolverServiceType)
  const inst = new InstantiationService(services)
  const view = render(cardElement(call, extras, inst))
  return { view, groups, inst }
}

describe('ToolCallCard', () => {
  it('labels a sub-agent card as such, keeping the wire kind on the row', () => {
    // claude reports Agent/Task as `think`: the header tooltip must say what the
    // card actually is, while `data-kind` keeps the wire value for selectors.
    renderCard(makeCall({ kind: 'think', subagent: true, title: 'Explore the repo' }))
    const header = screen.getByTestId('acp-collapsible-toggle')
    expect(header.getAttribute('data-tooltip')).toBe('Sub Agent')
    expect(header.closest('li')?.getAttribute('data-kind')).toBe('think')
  })

  it('labels an ordinary tool card with its wire kind', () => {
    renderCard(makeCall({ kind: 'read' }))
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('data-tooltip')).toBe('read')
  })

  it('collapses a read card by default and expands on click', () => {
    renderCard(makeCall({ kind: 'read', blocks: [{ type: 'text', text: 'file contents here' }] }))
    expect(screen.queryByTestId('acp-markdown')).toBeNull()
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    expect(screen.getByTestId('acp-markdown')).toBeTruthy()
  })

  it('collapses a search card by default and expands on click', () => {
    renderCard(makeCall({ kind: 'search', blocks: [{ type: 'text', text: 'search results' }] }))
    expect(screen.queryByTestId('acp-markdown')).toBeNull()
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    expect(screen.getByTestId('acp-markdown')).toBeTruthy()
  })

  it('renders execute output as ANSI terminal output', () => {
    renderCard(makeCall({ kind: 'execute', text: '\x1b[32mok\x1b[0m' }))
    const out = screen.getByTestId('acp-terminal-output')
    expect(out).toBeTruthy()
    expect(out.textContent).toBe('ok')
  })

  it('drops the console fence the fork wraps shell output in', () => {
    renderCard(
      makeCall({ kind: 'execute', title: 'Get-ChildItem', text: '```console\nCargo.lock\n```' }),
    )
    expect(screen.getByTestId('acp-terminal-output').textContent).toBe('Cargo.lock')
  })

  it('shows a Bash description as the title and moves the command into the body', () => {
    renderCard(
      makeCall({
        kind: 'execute',
        title: 'git status',
        rawInput: { command: 'git status', description: '查看工作区状态' },
      }),
    )
    // Title shows only the friendly description, not the raw command.
    const title = screen.getByText('查看工作区状态')
    expect(title.querySelector('code')).toBeNull()
    // The raw command is demoted into the (expanded) card body.
    expect(screen.getByText('git status')).toBeTruthy()
  })

  it('falls back to the command as title when execute has no description', () => {
    renderCard(makeCall({ kind: 'execute', title: 'ls -la', rawInput: { command: 'ls -la' } }))
    const title = screen.getByText('ls -la')
    expect(title.querySelector('code')).toBeNull()
  })

  it('renders non-read/execute bodies eagerly (no collapse)', () => {
    renderCard(makeCall({ kind: 'fetch', blocks: [{ type: 'text', text: 'visible' }] }))
    expect(screen.getByTestId('acp-markdown')).toBeTruthy()
  })

  it.each<AcpToolCallStatus>(['pending', 'in_progress', 'completed', 'failed', 'cancelled'])(
    'renders a status icon labelled %s',
    (status) => {
      renderCard(makeCall({ status }))
      expect(screen.getByLabelText(status)).toBeTruthy()
    },
  )

  it('renders the settle-reason notice on a card the session cancelled locally', () => {
    renderCard(
      makeCall({
        status: 'cancelled',
        settleReason: 'No result received (the turn ended).',
      }),
    )
    const notice = screen.getByTestId('acp-toolcall-settle-reason')
    expect(notice.textContent).toContain('No result received (the turn ended).')
  })

  it('presents a synthesized denial as an upstream interruption and hides the harness text', () => {
    renderCard(
      makeCall({
        status: 'failed',
        syntheticDenial: true,
        blocks: [{ type: 'text', text: "The user doesn't want to proceed with this tool use" }],
        text: "The user doesn't want to proceed with this tool use",
      }),
    )
    // The misleading harness denial text is suppressed and replaced by the
    // upstream-interruption notice plus a header badge (visible even folded).
    expect(screen.queryByText("The user doesn't want to proceed with this tool use")).toBeNull()
    expect(screen.queryByTestId('acp-markdown')).toBeNull()
    expect(screen.getByTestId('acp-toolcall-synthetic-denial')).toBeTruthy()
    expect(screen.getByTestId('acp-toolcall-synthetic-denial-badge')).toBeTruthy()
  })

  it('keeps an ordinary failed card rendering its result text', () => {
    renderCard(
      makeCall({
        status: 'failed',
        blocks: [{ type: 'text', text: 'command exited non-zero' }],
        text: 'command exited non-zero',
      }),
    )
    expect(screen.getByText('command exited non-zero')).toBeTruthy()
    expect(screen.queryByTestId('acp-toolcall-synthetic-denial')).toBeNull()
    expect(screen.queryByTestId('acp-toolcall-synthetic-denial-badge')).toBeNull()
  })

  it('renders a sub-agent timeline (message + nested tool call) inside the parent card', () => {
    // kind 'other' renders expanded standalone, so the folded children show.
    renderCard(
      makeCall({
        kind: 'other',
        children: [
          { kind: 'message', id: 'sm1', message: makeChildMessage('sub thinking') },
          {
            kind: 'toolCall',
            id: 'sc1',
            call: makeCall({ id: 'sc1', kind: 'read', title: 'Read' }),
          },
        ],
      }),
    )
    expect(screen.getByTestId('acp-subagent-timeline')).toBeTruthy()
    expect(screen.getByTestId('acp-subagent-message')).toBeTruthy()
    // The nested tool call renders its own card (a second collapsible toggle).
    expect(screen.getAllByTestId('acp-collapsible-toggle').length).toBeGreaterThanOrEqual(2)
  })

  it('tags sub-agent children with composite data-sticky-key when collapse is controlled', () => {
    const services = new ServiceCollection()
    services.set(IEditorService, {
      _serviceBrand: undefined,
      openEditor: vi.fn().mockResolvedValue(undefined),
    } as unknown as IEditorServiceType)
    services.set(IConfigurationService, {
      _serviceBrand: undefined,
      get: () => undefined,
    } as unknown as IConfigurationServiceType)
    const inst = new InstantiationService(services)
    const { container } = render(
      <ServicesContext.Provider value={inst}>
        <ul>
          <ToolCallCard
            call={makeCall({
              kind: 'other',
              children: [
                { kind: 'message', id: 'sm1', message: makeChildMessage('sub thinking') },
                {
                  kind: 'toolCall',
                  id: 'sc1',
                  call: makeCall({ id: 'sc1', kind: 'read', title: 'Read' }),
                },
              ],
            })}
            collapsed={false}
            onToggleCollapse={() => {}}
            subtreeCollapse={{
              stickyKey: 't:t1',
              depth: 0,
              collapse: { mode: 'default', overrides: new Map(), openSubagent: null },
              toggle: () => {},
            }}
          />
        </ul>
      </ServicesContext.Provider>,
    )
    expect(container.querySelector('[data-sticky-key="t:t1/m:sm1"]')).not.toBeNull()
    expect(container.querySelector('[data-sticky-key="t:t1/t:sc1"]')).not.toBeNull()
  })

  it('filters sub-agent children by the display mode when controlled', () => {
    const { view } = renderCard(
      makeCall({
        kind: 'other',
        blocks: [{ type: 'text', text: 'final result' }],
        children: [
          { kind: 'message', id: 'sm-agent', message: makeChildMessage('kept') },
          {
            kind: 'message',
            id: 'sm-thought',
            message: { ...makeChildMessage('hidden'), role: 'thought' },
          },
          {
            kind: 'toolCall',
            id: 'sc-read',
            call: makeCall({ id: 'sc-read', kind: 'read', title: 'Read' }),
          },
          {
            kind: 'toolCall',
            id: 'sc-plan',
            call: makeCall({ id: 'sc-plan', kind: 'switch_mode', title: 'Plan' }),
          },
        ],
      }),
      {},
      { collapseMode: 'onlyMessage' },
    )
    expect(view.container.querySelector('[data-sticky-key="t:t1/m:sm-agent"]')).not.toBeNull()
    expect(view.container.querySelector('[data-sticky-key="t:t1/m:sm-thought"]')).toBeNull()
    expect(view.container.querySelector('[data-sticky-key="t:t1/t:sc-read"]')).toBeNull()
    expect(view.container.querySelector('[data-sticky-key="t:t1/t:sc-plan"]')).not.toBeNull()
    // The card body is message content, not a child card, so it stays visible.
    expect(
      screen.getAllByTestId('acp-markdown').some((el) => el.textContent?.includes('final result')),
    ).toBe(true)
  })

  it('shows the hidden tail of a running sub-agent on the card, folded or open', () => {
    const running = makeCall({
      kind: 'think',
      subagent: true,
      status: 'in_progress',
      title: 'Explore the repo',
      children: [
        { kind: 'message', id: 'sm-agent', message: makeChildMessage('looking') },
        {
          kind: 'toolCall',
          id: 'sc-read',
          call: makeCall({
            id: 'sc-read',
            kind: 'read',
            title: 'Read file',
            status: 'in_progress',
            locations: [{ path: 'src/a.ts' }],
          }),
        },
      ],
    })
    for (const collapsed of [true, false]) {
      renderCard(running, {}, { collapseMode: 'onlyMessage', collapsed })
      expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe(
        'Read file',
      )
      expect(screen.getByTestId('acp-subagent-hidden-activity-detail').textContent).toContain(
        'src/a.ts',
      )
      cleanup()
    }

    renderCard(running, {}, { collapseMode: 'onlyMessage', activitySuppressed: true })
    expect(screen.queryByTestId('acp-subagent-hidden-activity')).toBeNull()
    cleanup()
    renderCard({ ...running, status: 'completed' }, {}, { collapseMode: 'onlyMessage' })
    expect(screen.queryByTestId('acp-subagent-hidden-activity')).toBeNull()
    cleanup()
    renderCard(running, {}, { collapseMode: 'default' })
    expect(screen.queryByTestId('acp-subagent-hidden-activity')).toBeNull()
  })

  it('keeps an empty detail slot so activity swaps do not change the row height', () => {
    renderCard(
      makeCall({
        kind: 'think',
        subagent: true,
        status: 'in_progress',
        title: 'Explore the repo',
        children: [
          {
            kind: 'toolCall',
            id: 'sc-read',
            call: makeCall({
              id: 'sc-read',
              kind: 'read',
              title: 'Read file',
              status: 'in_progress',
            }),
          },
        ],
      }),
      {},
      { collapseMode: 'onlyMessage', collapsed: true },
    )

    expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('Read file')
    expect(screen.getByTestId('acp-subagent-hidden-activity-detail').textContent).toBe('')
  })

  it('keeps the activity row while a running sub-agent has no step yet', () => {
    const running = makeCall({
      kind: 'think',
      subagent: true,
      status: 'in_progress',
      title: 'Explore the repo',
      children: [],
    })
    for (const collapsed of [true, false]) {
      renderCard(running, {}, { collapseMode: 'onlyMessage', collapsed })
      expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe(
        'Thinking…',
      )
      expect(screen.getByTestId('acp-subagent-hidden-activity-detail').textContent).toBe('')
      cleanup()
    }
  })

  it('skips trailing sub-agent prose back to the last tool step', () => {
    renderCard(
      makeCall({
        kind: 'think',
        subagent: true,
        status: 'in_progress',
        title: 'Explore the repo',
        children: [
          {
            kind: 'toolCall',
            id: 'sc-read',
            call: makeCall({
              id: 'sc-read',
              kind: 'read',
              title: 'Read file',
              status: 'in_progress',
              locations: [{ path: 'src/a.ts' }],
            }),
          },
          { kind: 'message', id: 'sm-agent', message: makeChildMessage('done reading') },
        ],
      }),
      {},
      { collapseMode: 'onlyMessage', collapsed: true },
    )

    expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('Read file')
    expect(screen.getByTestId('acp-subagent-hidden-activity-detail').textContent).toContain(
      'src/a.ts',
    )
  })

  it('keeps the activity row mounted while the sub-agent tail churns', () => {
    const extras: CardExtras = { collapseMode: 'onlyMessage', collapsed: true }
    const toolTail = makeCall({
      kind: 'think',
      subagent: true,
      status: 'in_progress',
      title: 'Explore the repo',
      children: [
        {
          kind: 'toolCall',
          id: 'sc-read',
          call: makeCall({
            id: 'sc-read',
            kind: 'read',
            title: 'Read file',
            status: 'in_progress',
          }),
        },
      ],
    })
    const { view, inst } = renderCard(toolTail, {}, extras)
    const before = screen.getByTestId('acp-subagent-hidden-activity')

    view.rerender(
      cardElement(
        makeCall({
          kind: 'think',
          subagent: true,
          status: 'in_progress',
          title: 'Explore the repo',
          children: [
            { kind: 'message', id: 'sm-agent', message: makeChildMessage('done reading') },
          ],
        }),
        extras,
        inst,
      ),
    )
    expect(screen.getByTestId('acp-subagent-hidden-activity')).toBe(before)
    expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('Thinking…')

    view.rerender(
      cardElement(
        makeCall({
          kind: 'think',
          subagent: true,
          status: 'in_progress',
          title: 'Explore the repo',
          children: [],
        }),
        extras,
        inst,
      ),
    )
    expect(screen.getByTestId('acp-subagent-hidden-activity')).toBe(before)
    expect(screen.getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('Thinking…')
  })

  it('keeps the row on a settled spawn card while its sub-agent run is anchored', () => {
    const anchored = makeCall({
      kind: 'think',
      subagent: true,
      status: 'completed',
      subagentRunStartedAt: 5_000,
      title: 'Explore the repo',
      children: [
        {
          kind: 'message',
          id: 'sm-thought',
          message: { ...makeChildMessage('working'), role: 'thought' },
        },
      ],
    })
    renderCard(anchored, {}, { collapseMode: 'onlyMessage', collapsed: true })
    expect(screen.getByTestId('acp-subagent-hidden-activity-detail').textContent).toBe('working')
    cleanup()

    renderCard(
      { ...anchored, durationMs: 12_000 },
      {},
      { collapseMode: 'onlyMessage', collapsed: true },
    )
    expect(screen.queryByTestId('acp-subagent-hidden-activity')).toBeNull()
  })

  it('hides the sub-agent timeline while the parent card is collapsed', () => {
    renderCard(
      makeCall({
        kind: 'read',
        children: [{ kind: 'message', id: 'sm1', message: makeChildMessage('hidden') }],
      }),
    )
    // read cards start collapsed → nested timeline not mounted.
    expect(screen.queryByTestId('acp-subagent-timeline')).toBeNull()
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    expect(screen.getByTestId('acp-subagent-timeline')).toBeTruthy()
  })

  it('renders a sub-agent message as a card shell (role + collapsible header)', () => {
    renderCard(
      makeCall({
        kind: 'other',
        children: [{ kind: 'message', id: 'sm1', message: makeChildMessage('sub thinking') }],
      }),
    )
    const msg = screen.getByTestId('acp-subagent-message')
    expect(msg.getAttribute('data-role')).toBe('agent')
    expect(msg.querySelector('[data-testid="acp-collapsible-toggle"]')).not.toBeNull()
  })

  it('marks a sub-agent thought message with data-role=thought', () => {
    renderCard(
      makeCall({
        kind: 'other',
        children: [
          {
            kind: 'message',
            id: 'sm1',
            message: { ...makeChildMessage('reasoning'), role: 'thought' },
          },
        ],
      }),
    )
    expect(screen.getByTestId('acp-subagent-message').getAttribute('data-role')).toBe('thought')
  })

  it('renders a sub-agent user message verbatim (no markdown)', () => {
    renderCard(
      makeCall({
        kind: 'other',
        children: [
          {
            kind: 'message',
            id: 'sm1',
            message: { ...makeChildMessage('do **this** now'), role: 'user' },
          },
        ],
      }),
    )
    const msg = screen.getByTestId('acp-subagent-message')
    expect(within(msg).getByTestId('acp-plaintext').textContent).toBe('do **this** now')
    expect(within(msg).queryByTestId('acp-markdown')).toBeNull()
    expect(msg.querySelector('strong')).toBeNull()
  })

  /**
   * Characters handed to one flow counter since `before` — 0 when it saw none.
   * Monotonic totals rather than `drainHeapFlow`: the heap sampler drains the same
   * counters every 5s, so a destructive read here would race it.
   */
  function flowCharsSince(before: readonly HeapFlowSnapshot[], name: HeapFlowName): number {
    const now = readHeapFlowTotals().find((s) => s.name === name)?.chars ?? 0
    return now - (before.find((s) => s.name === name)?.chars ?? 0)
  }

  describe('sub-agent request body', () => {
    it('shows the whole task a codex spawn was given, whose card carries no content of its own', () => {
      // The first line is repeated by the card title — intended: the body is the request verbatim.
      const prompt = 'Find all logging call sites\nand report them'
      renderCard(
        makeCall({
          kind: 'other',
          title: 'spawnAgent',
          subagent: true,
          rawInput: { prompt, receiverThreadIds: ['t'] },
        }),
      )
      const request = screen.getByTestId('acp-subagent-request')
      expect(request.textContent).toContain('Find all logging call sites')
      expect(request.textContent).toContain('and report them')
    })

    it('does not repeat the prompt a running claude Task already renders as its body', () => {
      // claude streams the prompt as the display content; it lands in `blocks`/`text` verbatim.
      const prompt = 'Explore the codebase'
      renderCard(
        makeCall({
          kind: 'think',
          title: 'Explore the codebase',
          subagent: true,
          rawInput: { prompt },
          text: prompt,
          blocks: [{ type: 'text', text: prompt }],
          status: 'in_progress',
        }),
      )
      expect(screen.queryByTestId('acp-subagent-request')).toBeNull()
      expect(screen.getAllByTestId('acp-markdown')).toHaveLength(1)
    })

    it('brings the request back above the report once the result replaced the body', () => {
      renderCard(
        makeCall({
          kind: 'think',
          title: 'Explore the codebase',
          subagent: true,
          rawInput: { prompt: 'Explore the codebase' },
          text: 'Found 3 call sites',
          blocks: [{ type: 'text', text: 'Found 3 call sites' }],
        }),
      )
      const request = screen.getByTestId('acp-subagent-request')
      expect(request.textContent).toContain('Explore the codebase')
      // Request first, report after: the card reads as what was asked, then what came back.
      expect(screen.getAllByTestId('acp-markdown')[0]).toBe(
        within(request).getByTestId('acp-markdown'),
      )
      expect(screen.getAllByTestId('acp-markdown')[1]?.textContent).toContain('Found 3 call sites')
    })

    it('stays quiet when the report happens to be the prompt itself', () => {
      renderCard(
        makeCall({
          kind: 'think',
          subagent: true,
          rawInput: { prompt: 'Explore the codebase' },
          text: 'Explore the codebase',
          blocks: [{ type: 'text', text: 'Explore the codebase' }],
        }),
      )
      expect(screen.queryByTestId('acp-subagent-request')).toBeNull()
    })

    it('renders no request block on an ordinary tool card', () => {
      renderCard(makeCall({ kind: 'other', rawInput: { prompt: 'not an agent' } }))
      expect(screen.queryByTestId('acp-subagent-request')).toBeNull()
    })
  })

  describe('sub-agent message body', () => {
    // Trailing newline included — that is the fence body the parser yields.
    const CODE = 'const x = 1\n'
    // The blank line seals `intro`; the unclosed fence stays in the tail, which is
    // the only part a growing stream re-parses and re-renders.
    const BODY = `intro\n\n\`\`\`ts\n${CODE}`

    const liveChild = (text: string): AcpToolCall =>
      makeCall({
        kind: 'other',
        children: [
          { kind: 'message', id: 'sm1', message: { ...makeChildMessage(text), live: true } },
        ],
      })

    it('parses a live sub-agent message incrementally and skips tail fence colorization', () => {
      const before = readHeapFlowTotals()
      renderCard(liveChild(BODY))

      expect(screen.getByTestId('acp-markdown')).toBeTruthy()
      // `mdparse` is bumped only by the incremental parser; a static parse never
      // touches it, so a non-zero reading is the proof this took the stream path.
      // (StrictMode rehearses the render, so only the per-pass lower bound holds.)
      expect(flowCharsSince(before, 'mdparse')).toBeGreaterThanOrEqual(BODY.length)
      // A fence that grows every batch must not be re-tokenized on every batch.
      expect(flowCharsSince(before, 'colorize')).toBe(0)
      expect(flowCharsSince(before, 'colorize.skip')).toBeGreaterThanOrEqual(CODE.length)
    })

    it('keeps a settled sub-agent message on the static path', () => {
      const before = readHeapFlowTotals()
      renderCard(
        makeCall({
          kind: 'other',
          children: [{ kind: 'message', id: 'sm1', message: makeChildMessage(BODY) }],
        }),
      )

      expect(screen.getByTestId('acp-markdown')).toBeTruthy()
      expect(flowCharsSince(before, 'mdparse')).toBe(0)
      expect(flowCharsSince(before, 'colorize')).toBe(CODE.length)
      expect(flowCharsSince(before, 'colorize.skip')).toBe(0)
    })
  })

  it('folds a sub-agent message on click in standalone usage', () => {
    renderCard(
      makeCall({
        kind: 'other',
        children: [{ kind: 'message', id: 'sm1', message: makeChildMessage('sub thinking') }],
      }),
    )
    // kind 'other' renders expanded → the child message body is visible.
    expect(screen.getByTestId('acp-markdown')).toBeTruthy()
    const msg = screen.getByTestId('acp-subagent-message')
    const childToggle = within(msg).getByTestId('acp-collapsible-toggle')
    fireEvent.click(childToggle)
    expect(screen.queryByTestId('acp-markdown')).toBeNull()
    fireEvent.click(childToggle)
    expect(screen.getByTestId('acp-markdown')).toBeTruthy()
  })

  it('folds a sub-agent message via the shared collapse store', () => {
    const services = new ServiceCollection()
    services.set(IEditorService, {
      _serviceBrand: undefined,
      openEditor: vi.fn().mockResolvedValue(undefined),
    } as unknown as IEditorServiceType)
    services.set(IConfigurationService, {
      _serviceBrand: undefined,
      get: () => undefined,
    } as unknown as IConfigurationServiceType)
    const inst = new InstantiationService(services)
    const toggle = vi.fn()
    render(
      <ServicesContext.Provider value={inst}>
        <ul>
          <ToolCallCard
            call={makeCall({
              kind: 'other',
              children: [{ kind: 'message', id: 'sm1', message: makeChildMessage('sub thinking') }],
            })}
            collapsed={false}
            onToggleCollapse={() => {}}
            subtreeCollapse={{
              stickyKey: 't:t1',
              depth: 0,
              collapse: {
                mode: 'default',
                overrides: new Map([['t:t1/m:sm1', true]]),
                openSubagent: null,
              },
              toggle,
            }}
          />
        </ul>
      </ServicesContext.Provider>,
    )
    // The override pins the child message collapsed → its body is not mounted.
    expect(screen.queryByTestId('acp-markdown')).toBeNull()
    // Clicking the child toggle dispatches its composite key through the store.
    fireEvent.click(
      within(screen.getByTestId('acp-subagent-message')).getByTestId('acp-collapsible-toggle'),
    )
    expect(toggle).toHaveBeenCalledWith('t:t1/m:sm1')
  })

  it('humanizes an MCP tool title and shows a server badge', () => {
    renderCard(
      makeCall({
        kind: 'read',
        title: 'mcp_universe-editor_ue_create_session',
        mcpServer: 'universe-editor',
        mcpTool: 'ue_create_session',
      }),
    )
    expect(screen.getByText('Create Session')).toBeTruthy()
    expect(screen.getByText('MCP · universe-editor')).toBeTruthy()
  })

  it('renders MCP input (pretty JSON) and output sections expanded by default', () => {
    renderCard(
      makeCall({
        kind: 'read',
        mcpServer: 'fs',
        mcpTool: 'read_file',
        rawInput: { path: '/tmp/a.txt' },
        text: '{"ok":true}',
        blocks: [],
      }),
    )
    expect(screen.getByTestId('acp-mcp-input')).toBeTruthy()
    expect(screen.getByTestId('acp-mcp-output')).toBeTruthy()
  })

  it('linkifies file paths inside MCP input/output code blocks', async () => {
    const { view } = renderCard(
      makeCall({
        kind: 'read',
        mcpServer: 'fs',
        mcpTool: 'read_file',
        rawInput: { path: 'StructCodec.ts:166-186' },
        text: '{"file":"a.ts:12"}',
        blocks: [],
      }),
    )
    await vi.waitFor(() => {
      expect(
        view.container.querySelectorAll('[data-testid="md-codeblock-filepath"]').length,
      ).toBeGreaterThanOrEqual(2)
    })
    const links = Array.from(
      view.container.querySelectorAll<HTMLAnchorElement>('[data-testid="md-codeblock-filepath"]'),
    )
    expect(
      links.some((a) => a.dataset['path'] === 'StructCodec.ts' && a.dataset['endline'] === '186'),
    ).toBe(true)
    expect(links.some((a) => a.dataset['path'] === 'a.ts' && a.dataset['line'] === '12')).toBe(true)
  })

  it('collapses MCP sections when configured to none', () => {
    renderCard(
      makeCall({
        kind: 'read',
        mcpServer: 'fs',
        mcpTool: 'read_file',
        rawInput: { path: '/tmp/a.txt' },
        text: '{"ok":true}',
      }),
      { 'acp.mcpCard.defaultExpanded': 'none' },
    )
    // Section headers still render; their toggle buttons report collapsed.
    const input = screen.getByTestId('acp-mcp-input')
    expect(input.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
    const output = screen.getByTestId('acp-mcp-output')
    expect(output.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('omits the MCP input section when there is no rawInput', () => {
    renderCard(
      makeCall({
        kind: 'read',
        mcpServer: 'fs',
        mcpTool: 'ping',
        text: '{"ok":true}',
      }),
    )
    expect(screen.queryByTestId('acp-mcp-input')).toBeNull()
    expect(screen.getByTestId('acp-mcp-output')).toBeTruthy()
  })

  it('renders a rejected ExitPlanMode as a neutral "kept planning" card', () => {
    renderCard(
      makeCall({
        kind: 'switch_mode',
        title: 'Ready to code?',
        status: 'failed',
        text: 'User rejected request to exit plan mode.',
        blocks: [{ type: 'text', text: 'User rejected request to exit plan mode.' }],
      }),
    )
    // Friendly title, not the raw "Ready to code?".
    expect(screen.getByText('Continued planning')).toBeTruthy()
    // The internal (default, no-note) rejection text is suppressed from the body.
    expect(screen.queryByText(/User rejected request to exit plan mode/)).toBeNull()
    expect(screen.queryByTestId('acp-keep-planning-feedback')).toBeNull()
    // Status is downgraded from the red failed icon to a neutral completed one.
    expect(screen.getByLabelText('completed')).toBeTruthy()
    expect(screen.queryByLabelText('failed')).toBeNull()
  })

  it('surfaces the user steering note on a kept-planning card', () => {
    renderCard(
      makeCall({
        kind: 'switch_mode',
        title: 'Ready to code?',
        status: 'failed',
        text: '先不做了',
        blocks: [{ type: 'text', text: '先不做了' }],
      }),
    )
    expect(screen.getByText('Continued planning')).toBeTruthy()
    const feedback = screen.getByTestId('acp-keep-planning-feedback')
    expect(feedback.textContent).toContain('先不做了')
    expect(screen.getByLabelText('completed')).toBeTruthy()
  })

  it('renders the sub-agent stats line (model + tokens + estimated cost)', () => {
    renderCard(
      makeCall({
        kind: 'other',
        title: 'Explore the codebase',
        status: 'completed',
        durationMs: 12_000,
        subagentStats: {
          model: 'claude-sonnet-5',
          inputTokens: 12_000,
          outputTokens: 3_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          costUSD: 0.081,
        },
      }),
    )
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(stats.textContent).toContain('sonnet-5')
    // duration frozen at 12s, token summary, and an estimated (≈¥) cost.
    expect(stats.textContent).toContain('12s')
    expect(stats.textContent).toContain('↑')
    expect(stats.textContent).toContain('≈¥')
  })

  it('renders a codex-shaped stats line: model + tokens + estimated cost', () => {
    renderCard(
      makeCall({
        kind: 'other',
        title: 'Find the logging call sites',
        status: 'completed',
        durationMs: 12_000,
        // Codex reports the model it spawned the sub-agent with; the estimated
        // cost is priced locally (the fork never bills per sub-agent), hence ≈.
        subagentStats: {
          model: 'gpt-5.5-codex',
          inputTokens: 12_000,
          outputTokens: 3_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          costUSD: 0.081,
        },
      }),
    )
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(stats.textContent).toContain('gpt-5.5-codex')
    expect(stats.textContent).toContain('12s')
    expect(stats.textContent).toContain('↑')
    expect(stats.textContent).toContain('≈¥')
  })

  it('renders tokens without model or cost when the tally names no model', () => {
    renderCard(
      makeCall({
        kind: 'other',
        title: 'Explore the codebase',
        status: 'completed',
        durationMs: 12_000,
        subagentStats: {
          inputTokens: 12_000,
          outputTokens: 3_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      }),
    )
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(stats.textContent).toContain('↑')
    expect(stats.textContent).toContain('↓')
    // No model badge and no estimated-cost badge — a nameless model is never guessed.
    expect(stats.textContent).not.toContain('¥')
  })

  it('keeps the run clock ticking on a settled card whose sub-agent is still going', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:10Z'))
    renderCard(
      makeCall({
        status: 'completed',
        subagent: true,
        // The spawning item settles in milliseconds while the sub-agent runs on:
        // the fork's anchor, not the card's own status, says it is still running.
        subagentRunStartedAt: Date.now() - 5_000,
      }),
    )
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(stats.textContent).toContain('5s')

    act(() => vi.advanceTimersByTime(3_000))
    expect(stats.textContent).toContain('8s')
    vi.useRealTimers()
  })

  it('freezes the run clock at the span the fork reported', () => {
    vi.useFakeTimers()
    renderCard(
      makeCall({
        status: 'completed',
        subagent: true,
        subagentRunStartedAt: Date.now() - 90_000,
        durationMs: 12_000,
      }),
    )
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(stats.textContent).toContain('12s')

    act(() => vi.advanceTimersByTime(3_000))
    expect(stats.textContent).toContain('12s')
    vi.useRealTimers()
  })

  it('omits the stats line entirely when there is nothing to show', () => {
    renderCard(makeCall({ kind: 'other', title: 'plain tool' }))
    expect(screen.queryByTestId('acp-subagent-stats')).toBeNull()
  })

  it('renders clickable location links on a read card and opens on click', () => {
    renderCard(
      makeCall({
        kind: 'read',
        title: 'Read foo.ts',
        locations: [{ path: '/repo/src/foo.ts', line: 42 }],
      }),
    )
    // read cards start collapsed → expand to reveal the body.
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    const link = screen.getByTestId('acp-toolcall-location')
    // Basename label + line suffix; full path lives in the tooltip.
    expect(link.textContent).toContain('foo.ts')
    expect(link.textContent).toContain(':42')
    expect(link.getAttribute('data-tooltip')).toBe('/repo/src/foo.ts:42')
    // Clicking is wired to the file opener (a no-op without file services here,
    // but must not throw).
    fireEvent.click(link)
  })

  it('does not render a location row on a card with a diff (path shown in the diff header)', () => {
    renderCard(
      makeCall({
        kind: 'edit',
        title: 'Edit foo.ts',
        locations: [{ path: '/repo/src/foo.ts' }],
        diffs: [{ path: '/repo/src/foo.ts', oldText: 'a', newText: 'b' }],
      }),
    )
    expect(screen.queryByTestId('acp-toolcall-locations')).toBeNull()
    // The diff header path is itself clickable.
    expect(screen.getByTestId('acp-inline-diff-path')).toBeTruthy()
  })

  describe('created-file card', () => {
    const RESULT_PATH = '/repo/.claude/explore-results/20260829-sess-agent.md'

    function makeResultCall(path = RESULT_PATH): AcpToolCall {
      return makeCall({
        kind: 'edit',
        title: 'Saved Explore result: 20260829-sess-agent.md',
        diffs: [{ path, oldText: '', newText: '# Explore subagent result\n' }],
      })
    }

    function makeSourceCreateCall(path = '/repo/src/newModule.ts'): AcpToolCall {
      return makeCall({
        kind: 'edit',
        title: 'Write newModule.ts',
        diffs: [{ path, oldText: '', newText: 'export const a = 1\n' }],
      })
    }

    it('starts collapsed and expands on click', () => {
      renderCard(makeResultCall())
      expect(screen.queryByTestId('acp-inline-diff')).toBeNull()
      fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
      expect(screen.getByTestId('acp-inline-diff')).toBeTruthy()
    })

    it('starts a non-previewable create collapsed too', () => {
      renderCard(makeSourceCreateCall())
      expect(screen.queryByTestId('acp-inline-diff')).toBeNull()
    })

    it('renders the read action inside the header, never as a nested button', () => {
      renderCard(makeResultCall())
      const preview = screen.getByTestId('acp-toolcall-open-preview')
      // It lives in the header (inline, so it does not shift the trailing
      // elapsed-time / status columns), which makes the header's own <button>
      // its ancestor — hence a role="button" span: nesting real buttons is
      // invalid HTML that the browser silently re-parents.
      const toggle = screen.getByTestId('acp-collapsible-toggle')
      expect(toggle.contains(preview)).toBe(true)
      expect(preview.tagName).toBe('SPAN')
      expect(preview.getAttribute('role')).toBe('button')
      expect(preview.closest('button')).toBe(toggle)
    })

    it('places the read action before the stats badge', () => {
      // `durationMs` is what makes SubagentStatsBadge render at all — without it
      // there is no trailing column to order against.
      renderCard({ ...makeResultCall(), durationMs: 1200 })
      const preview = screen.getByTestId('acp-toolcall-open-preview')
      const stats = screen.getByTestId('acp-subagent-stats')
      // Left of the elapsed time, per the header's trailing-column order.
      expect(preview.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('opens a markdown preview (not the source) when the button is clicked', () => {
      renderCard(makeResultCall())
      fireEvent.click(screen.getByTestId('acp-toolcall-open-preview'))
      expect(openedInGroup).toHaveLength(1)
      expect((openedInGroup[0] as { typeId: string }).typeId).toBe('markdown.preview')
      // Clicking the action must not also toggle the card open.
      expect(screen.queryByTestId('acp-inline-diff')).toBeNull()
    })

    it('keeps the preview button available once expanded', () => {
      renderCard(makeResultCall())
      fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
      expect(screen.getByTestId('acp-toolcall-open-preview')).toBeTruthy()
    })

    it('offers "open file" instead of a preview for a non-previewable document', () => {
      renderCard(makeSourceCreateCall())
      expect(screen.queryByTestId('acp-toolcall-open-preview')).toBeNull()
      expect(screen.getByTestId('acp-toolcall-open-file')).toBeTruthy()
    })

    it('opens the file itself (pinned) when the open button is clicked', () => {
      renderCard(makeSourceCreateCall())
      fireEvent.click(screen.getByTestId('acp-toolcall-open-file'))
      expect(resolvedOpens).toHaveLength(1)
      expect((resolvedOpens[0]?.resource as { path: string }).path).toBe('/repo/src/newModule.ts')
      expect(resolvedOpens[0]?.options).toEqual({ pinned: true })
      // The click must not also toggle the card open.
      expect(screen.queryByTestId('acp-inline-diff')).toBeNull()
    })

    // Ctrl/Cmd+click reads the document beside the chat instead of over it. The
    // plain click is asserted alongside every case so the modifier can never
    // silently become the default.
    it('opens the preview in a new side group on Ctrl+click', () => {
      renderCard(makeResultCall())

      fireEvent.click(screen.getByTestId('acp-toolcall-open-preview'), { ctrlKey: true })

      expect(openedInWhichGroup).toEqual(['side'])
    })

    it('treats Cmd+click the same as Ctrl+click', () => {
      renderCard(makeResultCall())

      fireEvent.click(screen.getByTestId('acp-toolcall-open-preview'), { metaKey: true })

      expect(openedInWhichGroup).toEqual(['side'])
    })

    it('treats Ctrl+Enter as the keyboard equivalent of Ctrl+click', () => {
      renderCard(makeResultCall())

      fireEvent.keyDown(screen.getByTestId('acp-toolcall-open-preview'), {
        key: 'Enter',
        ctrlKey: true,
      })

      expect(openedInWhichGroup).toEqual(['side'])
    })

    it('keeps a plain click in the active group', () => {
      renderCard(makeResultCall())

      fireEvent.click(screen.getByTestId('acp-toolcall-open-preview'))

      expect(openedInWhichGroup).toEqual(['main'])
    })

    it('activates the side group before handing a non-previewable file to the resolver', () => {
      const { groups } = renderCard(makeSourceCreateCall())

      fireEvent.click(screen.getByTestId('acp-toolcall-open-file'), { ctrlKey: true })

      // The resolver routes a new editor through `activeGroupForOpen`, so the
      // side group has to exist and be active by the time it runs.
      expect(groups.count).toBe(2)
      expect(groups.activeGroup).not.toBe(groups.getGroups()[0])
      expect(resolvedOpens).toHaveLength(1)
    })

    it('leaves a plain click on the open-file button in the active group', () => {
      const { groups } = renderCard(makeSourceCreateCall())

      fireEvent.click(screen.getByTestId('acp-toolcall-open-file'))

      expect(groups.count).toBe(1)
      expect(resolvedOpens).toHaveLength(1)
    })

    it('leaves an ordinary edit card expanded and without any header action', () => {
      renderCard(
        makeCall({
          kind: 'edit',
          title: 'Edit foo.ts',
          diffs: [{ path: '/repo/src/foo.ts', oldText: 'a', newText: 'b' }],
        }),
      )
      expect(screen.getByTestId('acp-inline-diff')).toBeTruthy()
      expect(screen.queryByTestId('acp-toolcall-open-preview')).toBeNull()
      expect(screen.queryByTestId('acp-toolcall-open-file')).toBeNull()
    })
  })
})

describe('ToolCallCard — Explore result actions', () => {
  const RESULT_PATH = '/repo/.claude/explore-results/a.md'
  const RESULT_KEY = 't:explore-result-a'
  const LINK = {
    sessionId: 's1',
    exploreResultKey: RESULT_KEY,
    exploreResultPath: RESULT_PATH,
  }

  function makeExploreCall(over: Partial<AcpToolCall> = {}): AcpToolCall {
    return makeCall({ kind: 'think', subagent: true, title: 'Explore the repo', ...over })
  }

  function stubOutlineController() {
    const controller = {
      scrollToKey: vi.fn(),
      focus: vi.fn(),
    }
    return controller as unknown as IAcpSessionOutlineController & {
      scrollToKey: ReturnType<typeof vi.fn>
      focus: ReturnType<typeof vi.fn>
    }
  }

  it('renders both actions inside the header, never as nested buttons', () => {
    renderCard(makeExploreCall(), {}, LINK)
    const jump = screen.getByTestId('acp-toolcall-explore-result-jump')
    const open = screen.getByTestId('acp-toolcall-explore-result-open')
    const toggle = screen.getByTestId('acp-collapsible-toggle')

    expect(toggle.contains(jump)).toBe(true)
    expect(toggle.contains(open)).toBe(true)
    for (const action of [jump, open]) {
      expect(action.tagName).toBe('SPAN')
      expect(action.getAttribute('role')).toBe('button')
      expect(action.closest('button')).toBe(toggle)
    }
  })

  it('places the actions before the stats badge', () => {
    renderCard(makeExploreCall({ durationMs: 1200 }), {}, LINK)
    const jump = screen.getByTestId('acp-toolcall-explore-result-jump')
    const stats = screen.getByTestId('acp-subagent-stats')
    expect(jump.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('jumps to the result card and focuses the chat without expanding this card', () => {
    const controller = stubOutlineController()
    const get = vi.spyOn(AcpSessionOutlineRegistry, 'get').mockReturnValue(controller)
    renderCard(makeExploreCall(), {}, LINK)

    fireEvent.click(screen.getByTestId('acp-toolcall-explore-result-jump'))

    expect(get).toHaveBeenCalledWith('s1')
    expect(controller.scrollToKey).toHaveBeenCalledWith(RESULT_KEY)
    expect(controller.focus).toHaveBeenCalledTimes(1)
    // A think card starts expanded; a click that bubbled to the header's toggle
    // would have collapsed it. Jumping is navigation, not an expand.
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('aria-expanded')).toBe('true')
  })

  it('activates the jump action with Enter and Space', () => {
    const controller = stubOutlineController()
    vi.spyOn(AcpSessionOutlineRegistry, 'get').mockReturnValue(controller)
    renderCard(makeExploreCall(), {}, LINK)
    const jump = screen.getByTestId('acp-toolcall-explore-result-jump')

    fireEvent.keyDown(jump, { key: 'Enter' })
    expect(controller.scrollToKey).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(jump, { key: ' ' })
    expect(controller.scrollToKey).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(jump, { key: 'a' })
    expect(controller.scrollToKey).toHaveBeenCalledTimes(2)
  })

  it('opens the saved report as a markdown preview', () => {
    renderCard(makeExploreCall(), {}, LINK)

    fireEvent.click(screen.getByTestId('acp-toolcall-explore-result-open'))

    expect(openedInGroup).toHaveLength(1)
    expect((openedInGroup[0] as { typeId: string }).typeId).toBe('markdown.preview')
    expect(openedInWhichGroup).toEqual(['main'])
    // Opening must not toggle the card either (a think card starts expanded).
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('aria-expanded')).toBe('true')
  })

  it('opens the report in a side group on Ctrl+click', () => {
    const { groups } = renderCard(makeExploreCall(), {}, LINK)

    fireEvent.click(screen.getByTestId('acp-toolcall-explore-result-open'), { ctrlKey: true })

    expect(groups.count).toBe(2)
    expect(openedInWhichGroup).toEqual(['side'])
  })

  it('shows only the jump action when the result card has no path', () => {
    renderCard(
      makeExploreCall(),
      {},
      {
        sessionId: 's1',
        exploreResultKey: RESULT_KEY,
      },
    )

    expect(screen.getByTestId('acp-toolcall-explore-result-jump')).toBeTruthy()
    expect(screen.queryByTestId('acp-toolcall-explore-result-open')).toBeNull()
  })

  it('shows no actions without a linked result card', () => {
    renderCard(makeExploreCall(), {}, { sessionId: 's1' })
    expect(screen.queryByTestId('acp-toolcall-explore-result-jump')).toBeNull()
    expect(screen.queryByTestId('acp-toolcall-explore-result-open')).toBeNull()
  })

  it('shows no actions without a session (detached ToolCallList)', () => {
    renderCard(
      makeExploreCall(),
      {},
      {
        exploreResultKey: RESULT_KEY,
        exploreResultPath: RESULT_PATH,
      },
    )
    expect(screen.queryByTestId('acp-toolcall-explore-result-jump')).toBeNull()
  })

  it('shows no actions on a non-sub-agent card even when linked', () => {
    renderCard(makeCall({ kind: 'think', title: 'Not a sub-agent' }), {}, LINK)
    expect(screen.queryByTestId('acp-toolcall-explore-result-jump')).toBeNull()
  })

  it('does nothing when no controller is registered for the session', () => {
    renderCard(makeExploreCall(), {}, LINK)

    // No throw, and the click does not fall through to the header toggle.
    fireEvent.click(screen.getByTestId('acp-toolcall-explore-result-jump'))
    expect(screen.getByTestId('acp-collapsible-toggle').getAttribute('aria-expanded')).toBe('true')
  })
})

describe('ToolCallCard — memory-trimmed cards', () => {
  it('shows the notice in place of the released body', () => {
    renderCard(makeCall({ memoryTrimmed: true }))
    expect(screen.getByTestId('acp-toolcall-memory-trimmed').textContent).toBe(
      memoryTrimmedNotice(),
    )
  })
})

// The chat context menu resolves a right-clicked path through the component's
// `data-uri` attribute — the components themselves know nothing about menus, so
// this attribute *is* the contract. It is asserted through
// resolveChatContextTarget rather than by string, so a rename of the attribute
// fails here instead of silently killing Copy Path in the running app.
describe('ToolCallCard — copyable path attributes', () => {
  it('stamps the inline diff path with the resolved URI', () => {
    renderCard(
      makeCall({
        kind: 'edit',
        title: 'Edit foo.ts',
        diffs: [{ path: '/repo/src/foo.ts', oldText: 'a', newText: 'b' }],
      }),
    )
    const pathButton = screen.getByTestId('acp-inline-diff-path')
    expect(resolveChatContextTarget(pathButton)).toEqual({
      kind: 'path',
      uri: 'file:///repo/src/foo.ts',
    })
  })

  it('stamps each file location with its resolved URI', () => {
    renderCard(
      makeCall({
        kind: 'read',
        locations: [{ path: '/repo/src/foo.ts', line: 12 }],
      }),
    )
    // A read card starts collapsed; the body (and its location rows) mount on expand.
    fireEvent.click(screen.getByTestId('acp-collapsible-toggle'))
    expect(resolveChatContextTarget(screen.getByTestId('acp-toolcall-location'))).toEqual({
      kind: 'path',
      uri: 'file:///repo/src/foo.ts',
    })
  })
})

describe('ToolCallCard — sub-agent throughput', () => {
  it('shows aggregated throughput in the sub-agent card header', () => {
    renderCard(
      makeCall({
        kind: 'think',
        subagent: true,
        title: 'Explore the repo',
        throughput: { genMs: 2000, estimatedTokens: 40 },
      }),
    )
    const badge = screen.getByTestId('acp-subagent-throughput')
    expect(badge.textContent).toContain('20')
    expect(badge.getAttribute('data-tooltip')).toContain('40')
    const toggle = screen.getByTestId('acp-collapsible-toggle')
    expect(toggle.contains(badge)).toBe(true)
  })

  it('does not show the sub-agent badge on an ordinary tool call', () => {
    renderCard(makeCall({ kind: 'read', throughput: { genMs: 2000, estimatedTokens: 40 } }))
    expect(screen.queryByTestId('acp-subagent-throughput')).toBeNull()
  })

  it('shows a child message throughput badge in the sub-message header row', () => {
    const child: AcpMessage = {
      ...makeChildMessage('report'),
      metrics: { genMs: 1000, estimatedTokens: 20, tokensPerSecond: 20 },
    }
    renderCard(
      makeCall({
        kind: 'think',
        subagent: true,
        children: [{ kind: 'message', id: 'sm1', message: child }],
      }),
      {},
      { sessionId: 's1' },
    )
    const message = screen.getByTestId('acp-subagent-message')
    const toggle = within(message).getByTestId('acp-collapsible-toggle')
    const badge = within(toggle).getByTestId('acp-message-throughput')
    expect(badge.textContent).toContain('20')
    expect(message.querySelector('footer [data-testid="acp-message-throughput"]')).toBeNull()
  })
})
