import type {
  MobileTimelineItem,
  MobileTimelineMessageItem,
  MobileTimelineToolCallItem,
} from '@universe-editor/mobile-protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MobileClient } from '../../state/mobileClient.js'
import { strings } from '../../strings.js'
import { Timeline } from '../Timeline.js'
import { readTimelineScroll, writeTimelineScroll } from '../timelineScrollState.js'

const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')
const clientHeightDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientHeight',
)

/** happy-dom has no layout; give every element a fixed scroll viewport. */
function setScrollMetrics(scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
}

afterEach(() => {
  if (scrollHeightDescriptor !== undefined) {
    Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeightDescriptor)
  }
  if (clientHeightDescriptor !== undefined) {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeightDescriptor)
  }
})

function toolCall(
  id: string,
  overrides: Partial<MobileTimelineToolCallItem> = {},
): MobileTimelineToolCallItem {
  return {
    kind: 'toolCall',
    id,
    title: `Tool ${id}`,
    toolKind: 'execute',
    status: 'completed',
    hasDetail: true,
    ...overrides,
  }
}

function userMessage(
  id: string,
  text: string,
  overrides: Partial<MobileTimelineItem & { kind: 'message' }> = {},
): MobileTimelineItem {
  return { kind: 'message', id, role: 'user', text, streaming: false, ...overrides }
}

const clientMock = {
  requestToolCallDetail: vi.fn(),
  fetchAttachmentBlob: vi.fn<(attachmentId: string) => Promise<Blob>>(),
  fetchMessageImageBlob: vi.fn<(messageId: string, index: number) => Promise<Blob>>(),
  fetchWorkspaceImageBlob: vi.fn<(src: string) => Promise<Blob>>(),
  serverNow: vi.fn(() => 1_000_000),
}
const client = clientMock as unknown as Pick<
  MobileClient,
  | 'requestToolCallDetail'
  | 'fetchAttachmentBlob'
  | 'fetchMessageImageBlob'
  | 'fetchWorkspaceImageBlob'
  | 'serverNow'
>

function renderTimeline(
  timeline: readonly MobileTimelineItem[],
  displayMode: 'onlyMessage' | 'full',
  overrides: Partial<Parameters<typeof Timeline>[0]> = {},
): void {
  render(
    <Timeline
      sessionKey="1:s1"
      timeline={timeline}
      displayMode={displayMode}
      truncated={false}
      client={client}
      {...overrides}
    />,
  )
}

describe('Timeline mobile attachments', () => {
  it('renders an image thumbnail fetched as a blob URL', async () => {
    clientMock.fetchAttachmentBlob.mockResolvedValue(new Blob(['abc'], { type: 'image/png' }))
    renderTimeline(
      [
        userMessage('m1', '', {
          attachments: [
            {
              id: 'att-1',
              kind: 'image',
              name: 'shot.png',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        }),
      ] as MobileTimelineItem[],
      'full',
    )

    expect(screen.getByTestId('user-attachments')).toBeTruthy()
    await waitFor(() =>
      expect(screen.getByTestId('user-attachment-image').querySelector('img')?.src).toMatch(
        /^blob:/,
      ),
    )
    expect(clientMock.fetchAttachmentBlob).toHaveBeenCalledWith('att-1')
    expect(screen.queryByText(strings.messageNonText)).toBeNull()
  })

  it('renders a file card with name and size and no empty text paragraph', () => {
    renderTimeline(
      [
        userMessage('m1', '', {
          attachments: [
            {
              id: 'att-2',
              kind: 'file',
              name: 'notes.txt',
              mimeType: 'text/plain',
              size: 1536,
            },
          ],
        }),
      ] as MobileTimelineItem[],
      'full',
    )

    const card = screen.getByTestId('user-attachment-file')
    expect(card.textContent).toContain('notes.txt')
    expect(card.textContent).toContain('1.5 KB')
    expect(document.querySelector('.message__text')).toBeNull()
  })

  it('falls back to a file card when the image cannot be loaded', async () => {
    clientMock.fetchAttachmentBlob.mockRejectedValue(new Error('gone'))
    renderTimeline(
      [
        userMessage('m1', 'caption', {
          attachments: [
            {
              id: 'att-3',
              kind: 'image',
              name: 'missing.png',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        }),
      ] as MobileTimelineItem[],
      'full',
    )

    await waitFor(() =>
      expect(screen.getByTestId('user-attachment-image').textContent).toContain(
        strings.attachmentImageLoadFailed,
      ),
    )
    expect(screen.getByText('caption')).toBeTruthy()
  })
})

function anchoredUser(
  id: string,
  text: string,
  overrides: Partial<MobileTimelineMessageItem> = {},
): MobileTimelineMessageItem {
  return {
    kind: 'message',
    id,
    role: 'user',
    text,
    streaming: false,
    messageId: `msg-${id}`,
    ...overrides,
  }
}

describe('Timeline display modes', () => {
  it('filters before pagination so hidden tail items do not fake load-earlier', () => {
    const timeline: MobileTimelineItem[] = [
      ...Array.from({ length: 250 }, (_, index) => toolCall(`t${index}`)),
      userMessage('m1', 'hello'),
    ]
    renderTimeline(timeline, 'onlyMessage')

    expect(screen.getByText('hello')).toBeTruthy()
    expect(screen.queryByText(strings.loadEarlier)).toBeNull()
    expect(screen.queryByTestId('tool-call-row')).toBeNull()
  })

  it('shows load-earlier based on the filtered visible count', () => {
    const timeline = Array.from({ length: 250 }, (_, index) =>
      userMessage(`m${index}`, `hello ${index}`),
    )
    renderTimeline(timeline, 'full')

    expect(screen.getByText(strings.loadEarlier)).toBeTruthy()
  })

  it('keeps key tool cards as individual rows in only-message mode', () => {
    renderTimeline(
      [
        toolCall('d1', { requiresUserDecision: true }),
        toolCall('d2', { subagent: true }),
        toolCall('d3', { toolKind: 'switch_mode' }),
      ],
      'onlyMessage',
    )

    expect(screen.getAllByTestId('tool-call-row')).toHaveLength(3)
    expect(screen.queryByTestId('tool-call-group')).toBeNull()
  })

  it('keeps grouping consecutive tools in full mode', () => {
    renderTimeline([toolCall('t1'), toolCall('t2'), toolCall('t3')], 'full')

    expect(screen.getByTestId('tool-call-group')).toBeTruthy()
    expect(screen.getByText(strings.toolCallGroupTitle(3))).toBeTruthy()
  })
})

describe('Timeline hidden activity', () => {
  it('shows the current thought below a running only-message timeline', () => {
    renderTimeline(
      [
        userMessage('m1', 'hello'),
        {
          kind: 'message',
          id: 'th1',
          role: 'thought',
          text: '\n  Reading the parser  \nmore',
          streaming: true,
        },
      ],
      'onlyMessage',
      { active: true },
    )

    expect(screen.getByTestId('session-timeline-activity')).toBeTruthy()
    expect(screen.getByTestId('session-timeline-activity-primary').textContent).toBe(
      strings.activityThinking,
    )
    expect(screen.getByTestId('session-timeline-activity-detail').textContent).toBe(
      'Reading the parser',
    )
  })

  it('shows a running hidden tool with its path and elapsed time', () => {
    clientMock.serverNow.mockReturnValue(1_005_000)
    renderTimeline(
      [
        userMessage('m1', 'hello'),
        toolCall('t1', {
          status: 'in_progress',
          title: 'Edit parser',
          locations: [{ path: 'src/parser.ts', line: 42 }],
          startedAt: 1_000_000,
        }),
      ],
      'onlyMessage',
      { active: true },
    )

    expect(screen.getByTestId('session-timeline-activity-primary').textContent).toBe('Edit parser')
    expect(screen.getByTestId('session-timeline-activity-detail').textContent).toBe(
      'src/parser.ts:42 · 5s',
    )
  })

  it('shows the previous settled tool when the hidden tail failed', () => {
    renderTimeline(
      [
        userMessage('m1', 'hello'),
        toolCall('t1', {
          status: 'failed',
          title: 'Bash',
          preview: '```console\nboom\n```',
          durationMs: 2_000,
        }),
      ],
      'onlyMessage',
      { active: true },
    )

    expect(screen.getByTestId('session-timeline-activity-primary').textContent).toBe(
      strings.activityThinking,
    )
    expect(screen.getByTestId('session-timeline-activity-detail').textContent).toBe(
      `上一步 Bash · 失败：boom · 2s`,
    )
  })

  it('keeps an empty detail slot so activity swaps do not change the row height', () => {
    renderTimeline(
      [userMessage('m1', 'hello'), toolCall('t1', { status: 'in_progress', title: 'Bash' })],
      'onlyMessage',
      { active: true },
    )

    expect(screen.getByTestId('session-timeline-activity-primary').textContent).toBe('Bash')
    expect(screen.getByTestId('session-timeline-activity-detail').textContent).toBe('')
  })

  it('does not show the row in full mode', () => {
    renderTimeline(
      [userMessage('m1', 'hello'), toolCall('t1', { status: 'in_progress' })],
      'full',
      { active: true },
    )
    expect(screen.queryByTestId('session-timeline-activity')).toBeNull()
  })

  it('does not show the row when the session is inactive', () => {
    renderTimeline(
      [userMessage('m1', 'hello'), toolCall('t1', { status: 'in_progress' })],
      'onlyMessage',
    )
    expect(screen.queryByTestId('session-timeline-activity')).toBeNull()
  })
})

describe('Timeline sub-agent activity', () => {
  const task = (overrides: Partial<MobileTimelineToolCallItem> = {}): MobileTimelineToolCallItem =>
    toolCall('task', {
      title: 'Explore the repo',
      toolKind: 'think',
      status: 'in_progress',
      subagent: true,
      subagentTail: {
        kind: 'toolCall',
        title: 'Bash',
        toolKind: 'execute',
        status: 'in_progress',
        locations: [{ path: 'src/a.ts' }],
        startedAt: 1_000_000,
      },
      ...overrides,
    })

  it('shows the hidden step on a running sub-agent card in only-message mode', () => {
    clientMock.serverNow.mockReturnValue(1_003_000)
    renderTimeline([userMessage('m1', 'hello'), task()], 'onlyMessage', { active: true })

    const row = screen.getByTestId('tool-call-row')
    const activity = screen.getByTestId('session-subagent-activity')
    expect(row.contains(activity)).toBe(true)
    expect(screen.getByTestId('session-subagent-activity-primary').textContent).toBe('Bash')
    expect(screen.getByTestId('session-subagent-activity-detail').textContent).toBe('src/a.ts · 3s')
    // The tail is the visible card, so the timeline-level row stays away.
    expect(screen.queryByTestId('session-timeline-activity')).toBeNull()
  })

  it('hides the row in full mode and while awaiting a decision', () => {
    const { unmount } = render(
      <Timeline
        sessionKey="1:s1"
        timeline={[task()]}
        displayMode="full"
        truncated={false}
        client={client}
      />,
    )
    expect(screen.queryByTestId('session-subagent-activity')).toBeNull()
    unmount()

    renderTimeline([task()], 'onlyMessage', { awaitingDecision: true })
    expect(screen.queryByTestId('session-subagent-activity')).toBeNull()
  })

  it('keeps the row mounted while the sub-agent tail churns', () => {
    const view = render(
      <Timeline
        sessionKey="1:s1"
        timeline={[task()]}
        displayMode="onlyMessage"
        truncated={false}
        client={client}
      />,
    )
    const before = screen.getByTestId('session-subagent-activity')
    const { subagentTail: _tail, ...withoutTail } = task()
    view.rerender(
      <Timeline
        sessionKey="1:s1"
        timeline={[withoutTail]}
        displayMode="onlyMessage"
        truncated={false}
        client={client}
      />,
    )
    expect(screen.getByTestId('session-subagent-activity')).toBe(before)
    expect(screen.getByTestId('session-subagent-activity-primary').textContent).toBe(
      strings.activityThinking,
    )
  })

  it('drops the row once the sub-agent settles', () => {
    renderTimeline([task({ status: 'completed' })], 'onlyMessage')
    expect(screen.queryByTestId('session-subagent-activity')).toBeNull()
  })
})

describe('Timeline auto-retry rows', () => {
  it('renders a continuation as one compact status row', () => {
    renderTimeline(
      [
        {
          kind: 'message',
          id: 'm1',
          role: 'user',
          text: '继续',
          streaming: false,
          autoRetry: true,
        },
      ],
      'onlyMessage',
      { onOpenMessageActions: vi.fn() },
    )
    const row = screen.getByTestId('timeline-auto-retry')
    expect(row.getAttribute('title')).toBe('继续')
    expect(row.textContent).toContain(strings.autoRetry)
    expect(screen.queryByTestId('user-message')).toBeNull()
    expect(screen.queryByTestId('user-message-actions')).toBeNull()
  })
})

describe('Timeline message actions', () => {
  it('renders no action buttons without a handler', () => {
    renderTimeline([anchoredUser('m1', 'hello', { canFork: true })], 'onlyMessage')
    expect(screen.queryByTestId('user-message-actions')).toBeNull()
    expect(screen.queryByTestId('agent-message-actions')).toBeNull()
  })

  it('offers actions on a forked user message and passes the item and element back', () => {
    const onOpenMessageActions = vi.fn()
    renderTimeline([anchoredUser('m1', 'hello', { canFork: true })], 'onlyMessage', {
      onOpenMessageActions,
    })

    fireEvent.click(screen.getByTestId('user-message-actions'))
    expect(onOpenMessageActions).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'm1', messageId: 'msg-m1', canFork: true }),
      screen.getByTestId('user-message'),
    )
  })

  it('offers rewind on an anchored user message when the agent supports it', () => {
    renderTimeline([anchoredUser('m1', 'hello', { canFork: false })], 'onlyMessage', {
      rewindAvailable: true,
      onOpenMessageActions: vi.fn(),
    })
    expect(screen.getByTestId('user-message-actions')).toBeTruthy()
  })

  it('offers copy actions on a plain text user message', () => {
    renderTimeline([anchoredUser('m1', 'hello', { canFork: false })], 'onlyMessage', {
      onOpenMessageActions: vi.fn(),
    })
    expect(screen.getByTestId('user-message-actions')).toBeTruthy()
  })

  it('offers copy actions on attachment-only and image-only user messages', () => {
    clientMock.fetchMessageImageBlob.mockResolvedValue(new Blob(['img'], { type: 'image/png' }))
    renderTimeline(
      [
        userMessage('m1', '', {
          attachments: [
            { id: 'att-1', kind: 'file', name: 'notes.txt', mimeType: 'text/plain', size: 1 },
          ],
        }),
        {
          kind: 'message',
          id: 'm2',
          role: 'user',
          text: '',
          streaming: false,
          images: [{ index: 0, mimeType: 'image/png', size: 3 }],
        },
      ],
      'onlyMessage',
      { onOpenMessageActions: vi.fn() },
    )
    expect(screen.getAllByTestId('user-message-actions')).toHaveLength(2)
  })

  it('hides the user action button when nothing is available', () => {
    renderTimeline([anchoredUser('m1', '', { canFork: false })], 'onlyMessage', {
      onOpenMessageActions: vi.fn(),
    })
    expect(screen.queryByTestId('user-message-actions')).toBeNull()
  })

  it('offers copy actions on finished agent messages with content', () => {
    renderTimeline(
      [{ kind: 'message', id: 'a1', role: 'agent', text: 'answer', streaming: false }],
      'onlyMessage',
      { onOpenMessageActions: vi.fn() },
    )
    expect(screen.getByTestId('agent-message-actions')).toBeTruthy()
  })

  it('hides agent actions while streaming or without text', () => {
    renderTimeline(
      [
        { kind: 'message', id: 'a1', role: 'agent', text: 'partial', streaming: true },
        { kind: 'message', id: 'a2', role: 'agent', text: '   ', streaming: false },
      ],
      'onlyMessage',
      { running: true, sideTaskAvailable: true, onOpenMessageActions: vi.fn() },
    )
    expect(screen.queryByTestId('agent-message-actions')).toBeNull()
  })

  it('offers actions on a stale-streaming agent message once the session is idle', () => {
    renderTimeline(
      [{ kind: 'message', id: 'a1', role: 'agent', text: 'answer', streaming: true }],
      'onlyMessage',
      { running: false, onOpenMessageActions: vi.fn() },
    )
    expect(screen.getByTestId('agent-message-actions')).toBeTruthy()
  })
})

describe('Timeline streaming caret', () => {
  it('hides the agent caret when the session is idle even if the message is streaming', () => {
    renderTimeline(
      [{ kind: 'message', id: 'a1', role: 'agent', text: 'partial', streaming: true }],
      'onlyMessage',
      { running: false },
    )
    expect(document.querySelector('.streaming-cursor')).toBeNull()
  })

  it('shows the agent caret while the session is running', () => {
    renderTimeline(
      [{ kind: 'message', id: 'a1', role: 'agent', text: 'partial', streaming: true }],
      'onlyMessage',
      { running: true },
    )
    expect(document.querySelector('.streaming-cursor')).toBeTruthy()
  })

  it('hides the thought caret when the session is idle', () => {
    renderTimeline(
      [{ kind: 'message', id: 'th1', role: 'thought', text: 'thinking', streaming: true }],
      'full',
      { running: false },
    )
    expect(document.querySelector('.streaming-cursor')).toBeNull()
  })

  it('shows the thought caret while the session is running', () => {
    renderTimeline(
      [{ kind: 'message', id: 'th1', role: 'thought', text: 'thinking', streaming: true }],
      'full',
      { running: true },
    )
    expect(document.querySelector('.streaming-cursor')).toBeTruthy()
  })
})

describe('Timeline mobile image preview', () => {
  beforeEach(() => {
    clientMock.fetchMessageImageBlob.mockClear()
    clientMock.fetchWorkspaceImageBlob.mockClear()
  })

  it('opens and closes the full-screen viewer from a user attachment thumbnail', async () => {
    clientMock.fetchAttachmentBlob.mockResolvedValue(new Blob(['abc'], { type: 'image/png' }))
    renderTimeline(
      [
        userMessage('m1', '', {
          attachments: [
            { id: 'att-1', kind: 'image', name: 'shot.png', mimeType: 'image/png', size: 3 },
          ],
        }),
      ] as MobileTimelineItem[],
      'full',
    )

    await waitFor(() => screen.getByTestId('user-attachment-image-button'))
    fireEvent.click(screen.getByTestId('user-attachment-image-button'))
    expect(screen.getByTestId('image-preview')).toBeTruthy()
    expect(document.documentElement.classList.contains('is-scroll-locked')).toBe(true)

    fireEvent.click(screen.getByTestId('image-preview-close'))
    expect(screen.queryByTestId('image-preview')).toBeNull()
    expect(document.documentElement.classList.contains('is-scroll-locked')).toBe(false)
  })

  it('renders ACP image blocks for agent replies and previews them', async () => {
    clientMock.fetchMessageImageBlob.mockResolvedValue(new Blob(['img'], { type: 'image/png' }))
    renderTimeline(
      [
        {
          kind: 'message',
          id: 'a1',
          role: 'agent',
          text: 'see this',
          streaming: false,
          images: [{ index: 0, mimeType: 'image/png', size: 3 }],
        },
      ],
      'onlyMessage',
    )

    await waitFor(() => screen.getByTestId('message-image'))
    expect(clientMock.fetchMessageImageBlob).toHaveBeenCalledWith('a1', 0)
    expect(screen.queryByText(strings.messageNonText)).toBeNull()

    fireEvent.click(screen.getByTestId('message-image'))
    expect(screen.getByTestId('image-preview')).toBeTruthy()
    expect(screen.getByTestId('image-preview-image').getAttribute('src')).toMatch(/^blob:/)
  })

  it('does not request truncated agent images', () => {
    renderTimeline(
      [
        {
          kind: 'message',
          id: 'a1',
          role: 'agent',
          text: '',
          streaming: false,
          images: [{ index: 0, mimeType: 'image/png', size: 0, truncated: true }],
        },
      ],
      'onlyMessage',
    )

    expect(screen.getByTestId('message-image-unavailable').textContent).toContain(
      strings.messageImageUnavailable,
    )
    expect(clientMock.fetchMessageImageBlob).not.toHaveBeenCalled()
  })

  it('loads workspace markdown images through the session loader', async () => {
    clientMock.fetchWorkspaceImageBlob.mockResolvedValue(new Blob(['md'], { type: 'image/png' }))
    renderTimeline(
      [{ kind: 'message', id: 'a1', role: 'agent', text: '![shot](img/a.png)', streaming: false }],
      'onlyMessage',
    )

    await waitFor(() => screen.getByTestId('markdown-image'))
    expect(clientMock.fetchWorkspaceImageBlob).toHaveBeenCalledWith('img/a.png')

    fireEvent.click(screen.getByTestId('markdown-image'))
    expect(screen.getByTestId('image-preview')).toBeTruthy()
  })

  it('renders data: markdown images directly without a workspace request', async () => {
    renderTimeline(
      [
        {
          kind: 'message',
          id: 'a1',
          role: 'agent',
          text: '![dot](data:image/png;base64,AAA=)',
          streaming: false,
        },
      ],
      'onlyMessage',
    )

    await waitFor(() => screen.getByTestId('markdown-image'))
    expect(clientMock.fetchWorkspaceImageBlob).not.toHaveBeenCalled()
    expect(screen.getByTestId('markdown-image').querySelector('img')?.src).toBe(
      'data:image/png;base64,AAA=',
    )
  })
})

describe('Timeline scroll restore', () => {
  const items: MobileTimelineItem[] = [userMessage('m1', 'first'), userMessage('m2', 'second')]

  function seed(overrides: Partial<Parameters<typeof writeTimelineScroll>[1]>): void {
    writeTimelineScroll('1:s1', {
      scrollTop: 500,
      atBottom: false,
      visibleCount: 200,
      displayLength: items.length,
      displayMode: 'full',
      updatedAt: 7,
      ...overrides,
    })
  }

  it('restores a non-bottom position once the content is tall enough', async () => {
    seed({})
    renderTimeline(items, 'full')
    const scroll = screen.getByTestId('session-timeline')
    // The first restore frame runs before layout exists; provide the metrics
    // while the retry loop is still waiting, like a browser finishing layout.
    setScrollMetrics(1200, 300)

    await waitFor(() => expect(scroll.scrollTop).toBe(500))
    expect(readTimelineScroll('1:s1')?.atBottom).toBe(false)
  })

  it('does not persist the clamped intermediate position while restoring', () => {
    seed({})
    renderTimeline(items, 'full')
    const scroll = screen.getByTestId('session-timeline')
    // Content is still too short, so the restore cannot land yet. A scroll
    // event in this window (the browser clamping to 0) must not overwrite the
    // saved target.
    fireEvent.scroll(scroll)

    expect(readTimelineScroll('1:s1')?.scrollTop).toBe(500)
    expect(readTimelineScroll('1:s1')?.updatedAt).toBe(7)
  })

  it('re-pins to the newest message when the previous visit was at the bottom', () => {
    setScrollMetrics(2000, 300)
    seed({ scrollTop: 100, atBottom: true })
    renderTimeline(items, 'full')
    const scroll = screen.getByTestId('session-timeline')

    expect(scroll.scrollTop).toBe(2000)
    expect(screen.queryByText(strings.jumpToLatest)).toBeNull()
  })

  it('persists the live position and stick flag on scroll', () => {
    renderTimeline(items, 'full')
    const scroll = screen.getByTestId('session-timeline')
    setScrollMetrics(1000, 300)

    scroll.scrollTop = 200
    fireEvent.scroll(scroll)

    const stored = readTimelineScroll('1:s1')
    expect(stored?.scrollTop).toBe(200)
    expect(stored?.atBottom).toBe(false)
    expect(stored?.visibleCount).toBe(200)
    expect(stored?.displayLength).toBe(items.length)
  })

  it('widens the load-earlier window by the items that arrived while away', () => {
    const many = Array.from({ length: 300 }, (_, index) =>
      userMessage(`m${index}`, `hello ${index}`),
    )
    seed({ atBottom: true, visibleCount: 200, displayLength: 250 })
    renderTimeline(many, 'full')

    expect(screen.queryByText('hello 49')).toBeNull()
    expect(screen.getByText('hello 50')).toBeTruthy()
    expect(screen.getByText(strings.loadEarlier)).toBeTruthy()
  })

  it('cancels the pending restore when the user scrolls first', async () => {
    seed({})
    renderTimeline(items, 'full')
    const scroll = screen.getByTestId('session-timeline')

    fireEvent.wheel(scroll)
    setScrollMetrics(1200, 300)
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(scroll.scrollTop).toBe(0)
  })

  it('flushes the restore target when unmounted before it settles', () => {
    seed({})
    const view = render(
      <Timeline
        sessionKey="1:s1"
        timeline={items}
        displayMode="full"
        truncated={false}
        client={client}
      />,
    )
    view.unmount()

    expect(readTimelineScroll('1:s1')?.scrollTop).toBe(500)
    expect(readTimelineScroll('1:s1')?.atBottom).toBe(false)
  })

  it('resets to following the bottom when the display mode changes', () => {
    seed({})
    const view = render(
      <Timeline
        sessionKey="1:s1"
        timeline={items}
        displayMode="full"
        truncated={false}
        client={client}
      />,
    )
    view.rerender(
      <Timeline
        sessionKey="1:s1"
        timeline={items}
        displayMode="onlyMessage"
        truncated={false}
        client={client}
      />,
    )

    const stored = readTimelineScroll('1:s1')
    expect(stored?.displayMode).toBe('onlyMessage')
    expect(stored?.atBottom).toBe(true)
    expect(stored?.visibleCount).toBe(200)
  })

  it('carries the snapshot when the session key flips to the durable id', () => {
    const view = render(
      <Timeline
        sessionKey="1:local"
        timeline={items}
        displayMode="full"
        truncated={false}
        client={client}
      />,
    )
    const scroll = screen.getByTestId('session-timeline')
    setScrollMetrics(1000, 300)
    scroll.scrollTop = 240
    fireEvent.scroll(scroll)
    expect(readTimelineScroll('1:local')?.scrollTop).toBe(240)

    view.rerender(
      <Timeline
        sessionKey="1:durable"
        timeline={items}
        displayMode="full"
        truncated={false}
        client={client}
      />,
    )

    expect(readTimelineScroll('1:durable')?.scrollTop).toBe(240)
  })
})
