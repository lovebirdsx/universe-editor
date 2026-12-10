/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Single-card Vim commands for the AI Session timeline. The timeline is a
 *  `list` Vim surface, so printable keys never reach it as text; the per-surface
 *  keymap (`CHAT_CARD_VIM_SURFACE_KEYMAP`) translates `n` / `s` / `v` / `V` into
 *  these commands, which enter card-local Vim on the focused card. Quote
 *  Selection to Input is the context-menu half: it appends the active Visual
 *  selection to the session prompt as a Markdown blockquote.
 *--------------------------------------------------------------------------------------------*/

import { Action2, MenuId, localize2, type ServicesAccessor } from '@universe-editor/platform'
import { IAcpChatWidgetService } from '../services/acp/session/acpChatWidgetService.js'
import { AcpPromptTextInbox } from '../services/acp/session/acpPromptTextInbox.js'
import {
  ACP_COPY_GROUP,
  ACP_NAV_WHEN,
  CATEGORY,
  formatMarkdownBlockquote,
  readChatSelectionText,
  resolveNavWidget,
} from './_agentShared.js'

export class AgentCardVimNormalAction extends Action2 {
  static readonly ID = 'workbench.action.agent.cardVimNormal'
  constructor() {
    super({
      id: AgentCardVimNormalAction.ID,
      title: localize2('action.agent.cardVimNormal', 'Enter Card Normal Mode'),
      category: CATEGORY,
      precondition: ACP_NAV_WHEN,
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.enterCardVim('normal')
  }
}

export class AgentCardVimJumpAction extends Action2 {
  static readonly ID = 'workbench.action.agent.cardVimJump'
  constructor() {
    super({
      id: AgentCardVimJumpAction.ID,
      title: localize2('action.agent.cardVimJump', 'Jump Within Card'),
      category: CATEGORY,
      precondition: ACP_NAV_WHEN,
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.enterCardVim('jump')
  }
}

export class AgentCardVimVisualAction extends Action2 {
  static readonly ID = 'workbench.action.agent.cardVimVisual'
  constructor() {
    super({
      id: AgentCardVimVisualAction.ID,
      title: localize2('action.agent.cardVimVisual', 'Select Within Card'),
      category: CATEGORY,
      precondition: ACP_NAV_WHEN,
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.enterCardVim('visual')
  }
}

export class AgentCardVimVisualLineAction extends Action2 {
  static readonly ID = 'workbench.action.agent.cardVimVisualLine'
  constructor() {
    super({
      id: AgentCardVimVisualLineAction.ID,
      title: localize2('action.agent.cardVimVisualLine', 'Select Lines Within Card'),
      category: CATEGORY,
      precondition: ACP_NAV_WHEN,
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor): void {
    resolveNavWidget(accessor)?.enterCardVim('visual-line')
  }
}

/**
 * Append the active card Visual selection to the session prompt as a Markdown
 * blockquote. Read-only foreign previews hide the row (`acpChatReadOnly`), so
 * this never quotes into a prompt the user cannot send.
 */
export class QuoteSelectionToInputAction extends Action2 {
  static readonly ID = 'workbench.action.agent.quoteSelectionToInput'
  constructor() {
    super({
      id: QuoteSelectionToInputAction.ID,
      icon: 'quote',
      title: localize2('action.agent.quoteSelectionToInput', 'Quote Selection to Input'),
      category: CATEGORY,
      precondition: ACP_NAV_WHEN,
      menu: [
        {
          id: MenuId.AcpChatContext,
          group: ACP_COPY_GROUP,
          order: 4,
          when: 'acpChatHasSelection && !acpChatReadOnly',
        },
      ],
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor, arg?: { sessionId?: unknown }): void {
    // Snapshot every service synchronously — the accessor dies past the first await.
    const widgetService = accessor.get(IAcpChatWidgetService)
    const widget = resolveNavWidget(accessor)
    const text = readChatSelectionText(widget)
    if (text.trim().length === 0) return
    const sessionId =
      (typeof arg?.sessionId === 'string' && arg.sessionId.length > 0
        ? arg.sessionId
        : undefined) ?? widget?.sessionId
    if (sessionId === undefined) return
    // Exit card Vim *before* depositing: leaving Visual clears the DOM Selection,
    // and the prompt input takes focus next anyway.
    widget?.exitCardVim()
    AcpPromptTextInbox.deposit(sessionId, `${formatMarkdownBlockquote(text)}\n\n`)
    widgetService.focusSessionInput(sessionId)
  }
}
