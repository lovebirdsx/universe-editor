import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ContextKeyService,
  IEditorService,
  InstantiationService,
  MenuId,
  MenuRegistry,
  ServiceCollection,
  observableValue,
  registerAction2,
  type IDisposable,
  type ServicesAccessor,
} from '@universe-editor/platform'
import {
  AgentCardVimNormalAction,
  AgentCardVimJumpAction,
  AgentCardVimVisualAction,
  AgentCardVimVisualLineAction,
  QuoteSelectionToInputAction,
} from '../agentCardVimActions.js'
import { formatMarkdownBlockquote } from '../_agentShared.js'
import {
  IAcpChatWidgetService,
  type AcpChatWidget,
} from '../../services/acp/session/acpChatWidgetService.js'
import { AcpPromptTextInbox } from '../../services/acp/session/acpPromptTextInbox.js'

const disposables: IDisposable[] = []

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.dispose()
  vi.restoreAllMocks()
  AcpPromptTextInbox._resetForTests()
})

function fakeWidget(overrides: Partial<AcpChatWidget> = {}): AcpChatWidget {
  return {
    sessionId: 's1',
    container: document.createElement('div'),
    enterCardVim: vi.fn(() => true),
    exitCardVim: vi.fn(),
    isCardVimActive: vi.fn(() => true),
    getCardVimSelectedText: vi.fn(() => ''),
    ...overrides,
  } as unknown as AcpChatWidget
}

function invoke(
  widget: AcpChatWidget | undefined,
  run: (accessor: ServicesAccessor) => void,
): { focusSessionInput: ReturnType<typeof vi.fn> } {
  const focusSessionInput = vi.fn(() => true)
  const services = new ServiceCollection()
  services.set(IAcpChatWidgetService, {
    _serviceBrand: undefined,
    lastFocusedWidget: widget,
    widgetForSession: () => widget,
    focusSessionInput,
  } as unknown as IAcpChatWidgetService)
  // No active session editor → resolveNavWidget falls back to lastFocusedWidget.
  services.set(IEditorService, {
    _serviceBrand: undefined,
    activeEditor: observableValue<unknown>('t.activeEditor', undefined),
  } as unknown as IEditorService)
  const inst = new InstantiationService(services)
  inst.invokeFunction(run)
  return { focusSessionInput }
}

function stubSelection(text: string | undefined): void {
  vi.spyOn(window, 'getSelection').mockReturnValue(
    text === undefined ? null : ({ toString: () => text } as unknown as Selection),
  )
}

describe('formatMarkdownBlockquote', () => {
  it('prefixes every line and keeps blank lines as a bare marker', () => {
    expect(formatMarkdownBlockquote('first\n\nsecond')).toBe('> first\n>\n> second')
  })
})

describe('card Vim entry actions', () => {
  it('enters the focused card in normal / jump / visual / visual-line mode', () => {
    const normal = fakeWidget()
    invoke(normal, (accessor) => new AgentCardVimNormalAction().run(accessor))
    expect(normal.enterCardVim).toHaveBeenCalledWith('normal')

    const jump = fakeWidget()
    invoke(jump, (accessor) => new AgentCardVimJumpAction().run(accessor))
    expect(jump.enterCardVim).toHaveBeenCalledWith('jump')

    const visual = fakeWidget()
    invoke(visual, (accessor) => new AgentCardVimVisualAction().run(accessor))
    expect(visual.enterCardVim).toHaveBeenCalledWith('visual')

    const line = fakeWidget()
    invoke(line, (accessor) => new AgentCardVimVisualLineAction().run(accessor))
    expect(line.enterCardVim).toHaveBeenCalledWith('visual-line')
  })
})

describe('QuoteSelectionToInputAction', () => {
  it('deposits the selection as a blockquote, exits card Vim, and focuses the prompt', () => {
    stubSelection('alpha\nbeta')
    const widget = fakeWidget()
    const { focusSessionInput } = invoke(widget, (accessor) =>
      new QuoteSelectionToInputAction().run(accessor, { sessionId: 's1' }),
    )

    expect(widget.exitCardVim).toHaveBeenCalled()
    expect(AcpPromptTextInbox.drain('s1')).toEqual(['> alpha\n> beta\n\n'])
    expect(focusSessionInput).toHaveBeenCalledWith('s1')
  })

  it('falls back to the card Vim snapshot when the DOM selection was cleared', () => {
    stubSelection(undefined)
    const widget = fakeWidget({ getCardVimSelectedText: vi.fn(() => 'snapshot text') })
    invoke(widget, (accessor) =>
      new QuoteSelectionToInputAction().run(accessor, { sessionId: 's1' }),
    )

    expect(AcpPromptTextInbox.drain('s1')).toEqual(['> snapshot text\n\n'])
  })

  it('prefers the card Vim snapshot over the DOM selection for multi-line ranges', () => {
    // Chromium joins block elements with `\n\n`; the snapshot keeps logical lines
    // joined by a single `\n`, so quoting must use it.
    stubSelection('alpha\n\nbeta')
    const widget = fakeWidget({ getCardVimSelectedText: vi.fn(() => 'alpha\nbeta') })
    invoke(widget, (accessor) =>
      new QuoteSelectionToInputAction().run(accessor, { sessionId: 's1' }),
    )

    expect(AcpPromptTextInbox.drain('s1')).toEqual(['> alpha\n> beta\n\n'])
  })

  it('is a no-op for a blank selection', () => {
    stubSelection('   ')
    const widget = fakeWidget()
    const { focusSessionInput } = invoke(widget, (accessor) =>
      new QuoteSelectionToInputAction().run(accessor, { sessionId: 's1' }),
    )

    expect(AcpPromptTextInbox.drain('s1')).toEqual([])
    expect(widget.exitCardVim).not.toHaveBeenCalled()
    expect(focusSessionInput).not.toHaveBeenCalled()
  })

  it('is listed only for a writable selection', () => {
    disposables.push(registerAction2(QuoteSelectionToInputAction))
    const items = (selection: boolean, readOnly: boolean) => {
      const ctx = new ContextKeyService()
      ctx.createKey<boolean>('acpChatFocused', true)
      ctx.createKey<boolean>('acpChatHasSelection', selection)
      ctx.createKey<boolean>('acpChatReadOnly', readOnly)
      return MenuRegistry.getMenuItems(MenuId.AcpChatContext, ctx).filter(
        (item) => 'command' in item && item.command === QuoteSelectionToInputAction.ID,
      )
    }

    expect(items(true, false)).toHaveLength(1)
    expect(items(false, false)).toHaveLength(0)
    expect(items(true, true)).toHaveLength(0)
  })
})
