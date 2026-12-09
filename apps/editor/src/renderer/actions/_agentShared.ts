/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shared building blocks for the agent (ACP) Action2 definitions, split across
 *  agentSessionActions / agentModelActions / agentSettingsActions /
 *  agentTimelineActions. Keep cross-file helpers here; helpers used by a single
 *  group live next to that group.
 *--------------------------------------------------------------------------------------------*/

import {
  IEditorService,
  KeybindingWeight,
  localize2,
  type ServicesAccessor,
} from '@universe-editor/platform'
import {
  IAcpChatWidgetService,
  type AcpChatWidget,
} from '../services/acp/session/acpChatWidgetService.js'
import type { IAcpSessionService } from '../services/acp/session/acpSessionService.js'
import { AcpSessionEditorInput } from '../services/acp/session/acpSessionEditorInput.js'
import { currentWorkbenchDocumentOrUndefined } from '../services/windows/workbenchDocuments.js'
import { basenameOfPath } from '../workbench/files/resourceInfo.js'
import { hasTabActionTarget, resolveTargetEditor } from './editorActionHelpers.js'

export const CATEGORY = localize2('command.category.agents', 'Agents')

// Groups of MenuId.AcpChatContext. Three action files register into that one menu
// (agentTimelineActions' copy / card rows, agentRewindActions' rewind rows and
// agentSessionActions' session rows), so the names live here rather than as
// literals on either side: MenuRegistry sorts by group name and inserts a
// separator whenever the group changes, which makes the numbering the whole order
// of the menu. The copy group is deliberately first — a right-click on a
// selection must find "Copy" where it has always been — and is shared with
// MenuId.AcpPromptContext, which numbers its own rows independently.
export const ACP_COPY_GROUP = '1_copy'
export const ACP_CHAT_CARD_GROUP = '2_card'
export const ACP_CHAT_SESSION_GROUP = '3_session'
export const ACP_CHAT_SWITCH_GROUP = '4_switch'
// Destructive session rows (Delete Session) go last, in their own group so the
// renderer inserts a separator before them.
export const ACP_CHAT_DANGER_GROUP = '5_danger'

/** Trailing segment of a session's cwd, for disambiguating same-titled rows. */
export function sessionDirectoryName(cwd: string | undefined): string | undefined {
  if (cwd === undefined || cwd.length === 0) return undefined
  const normalized = cwd.replace(/[\\/]+$/, '')
  if (normalized.length === 0) return cwd
  const name = basenameOfPath(normalized)
  return name.length > 0 ? name : cwd
}

// The prompt-suggestion popover, in-session find, and turn-cancel bind keys that
// would otherwise hit Monaco / global bindings (down/up/tab/enter/escape/f3).
// Registering them above the default WorkbenchContrib guarantees the scoped
// binding wins whenever its ContextKey is set, independent of registration order.
export const ACP_SCOPED_KEY_WEIGHT = KeybindingWeight.WorkbenchContrib + 50

// Gate for session-scoped navigation commands (timeline move/scroll, collapse,
// find-open, font, copy). Focus reaches a chat timeline two ways:
//   - DOM focus is inside the chat container (the user clicked the timeline, or
//     the session editor auto-focused its input) → `acpChatFocused`.
//   - the active editor is a session editor AND focus is somewhere in the editor
//     area (notably a read-only foreign session, which auto-focuses the editor
//     group body rather than a chat input) → `editorAreaFocus && activeEditorTypeId`.
// The `editorAreaFocus` conjunct is what keeps these keys from firing when the
// active editor merely *happens* to be a session while focus sits elsewhere — the
// command palette, a focused terminal/panel, or a sidebar view. `activeEditorTypeId`
// (NOT the group-scoped `activeEditorType` used by the editor title menus) is the
// root context key that global keybinding resolution can see.
export const ACP_NAV_WHEN = `acpChatFocused || (editorAreaFocus && activeEditorTypeId == '${AcpSessionEditorInput.TYPE_ID}')`

// Stricter gate for keys that address the session *editor*'s config bar by
// position (Alt+<n>): they must resolve against the editor in front, so a chat
// widget that merely held focus last can never answer them.
export const ACP_EDITOR_ONLY_WHEN = `editorAreaFocus && activeEditorTypeId == '${AcpSessionEditorInput.TYPE_ID}'`

// Same editor check as ACP_EDITOR_ONLY_WHEN minus the focus conjunct, for rows
// that must survive the command palette: opening it moves focus into the quick
// input (so `editorAreaFocus` flips false) while the active editor is untouched.
// Keybindings want the focus conjunct — a chord pressed over a focused panel
// must not reach a session editor sitting behind it; palette listing does not.
export const ACP_SESSION_EDITOR_ACTIVE_WHEN = `activeEditorTypeId == '${AcpSessionEditorInput.TYPE_ID}'`

// Resolve which chat widget a session command should target. Prefer the widget
// behind the active session editor (so commands work even when DOM focus never
// landed in its timeline); otherwise fall back to whichever chat last held focus.
// An explicit editor-title target (e.g. a non-active split's title bar) skips
// both fallbacks: it must answer for that editor only, never another chat.
export function resolveNavWidget(
  accessor: ServicesAccessor,
  arg?: unknown,
): AcpChatWidget | undefined {
  const widgets = accessor.get(IAcpChatWidgetService)
  if (hasTabActionTarget(arg)) {
    const target = resolveTargetEditor(accessor, arg)
    if (!(target?.editor instanceof AcpSessionEditorInput)) return undefined
    return widgets.widgetForSession(target.editor.sessionId)
  }
  const active = accessor.get(IEditorService).activeEditor.get()
  if (active instanceof AcpSessionEditorInput) {
    const w = widgets.widgetForSession(active.sessionId)
    if (w) return w
  }
  return widgets.lastFocusedWidget
}

// ...and the strict variant for keys gated on ACP_EDITOR_ONLY_WHEN. There the
// last-focused fallback is actively wrong: between an editor becoming active and
// its widget registering (ChatBody registers on mount), it would hand the key to
// another session's chat — exactly what the gate exists to keep out. A session
// editor with no widget yet simply has no target.
export function resolveEditorNavWidget(accessor: ServicesAccessor): AcpChatWidget | undefined {
  const active = accessor.get(IEditorService).activeEditor.get()
  if (!(active instanceof AcpSessionEditorInput)) return undefined
  return accessor.get(IAcpChatWidgetService).widgetForSession(active.sessionId)
}

// Target widget for a *chat context-menu* command. When the menu arg names a
// session, only that session's widget is acceptable — the last-focused fallback
// would let e.g. "Focus Parent Card" in one split move another chat's cursor.
// Commands invoked without a sessionId (keybinding, command palette) fall back
// to the ordinary resolution.
export function resolveSessionWidget(
  accessor: ServicesAccessor,
  sessionId: string | undefined,
  arg?: unknown,
): AcpChatWidget | undefined {
  if (sessionId === undefined) return resolveNavWidget(accessor, arg)
  return accessor.get(IAcpChatWidgetService).widgetForSession(sessionId)
}

/** Extract the session id from an AcpSessionEditorInput resource: `universe:/acp/session/<id>`. */
export function sessionIdFromResource(resource: unknown): string | undefined {
  const path =
    typeof resource === 'object' && resource !== null
      ? (resource as { path?: unknown }).path
      : undefined
  if (typeof path !== 'string') return undefined
  const m = /^\/acp\/session\/(.+)$/.exec(path)
  return m ? m[1] : undefined
}

/**
 * The session id a *context-menu* host passed in its args, if any. Menu hosts
 * always name the session they were raised on; the command palette invokes the
 * command bare. Several decisions key off that difference (which session to
 * target, and whether the DOM selection belongs to this command at all), so the
 * test lives here rather than being re-spelled at each call site.
 */
export function menuSessionArg(arg: { sessionId?: unknown } | undefined): string | undefined {
  return typeof arg?.sessionId === 'string' && arg.sessionId.length > 0 ? arg.sessionId : undefined
}

/**
 * Text selected in the window hosting this chat, preferring the card-Vim
 * snapshot. The snapshot joins logical lines with a single `\n`, while
 * Chromium's `Selection.toString()` inserts `\n\n` between block elements —
 * reading the snapshot first keeps quoted paragraphs stable. Opening
 * `AcpChatContextMenu` moves focus and Chromium may drop the DOM Selection
 * entirely, so the DOM read is only the fallback for plain (non-Vim) drag
 * selections.
 */
export function readChatSelectionText(widget: AcpChatWidget | undefined): string {
  const snapshot = widget?.getCardVimSelectedText() ?? ''
  if (snapshot.trim().length > 0) return snapshot
  return currentWorkbenchDocumentOrUndefined()?.defaultView?.getSelection()?.toString() ?? ''
}

/** Every non-blank line prefixed with `>`; blank lines stay a bare `>` so the
 *  quote renders as one block. */
export function formatMarkdownBlockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.trim().length === 0 ? '>' : `> ${line}`))
    .join('\n')
}

/**
 * Resolve the session a command should operate on:
 *  1. explicit `{ sessionId }` arg (session list / chat context menu),
 *  2. the `{ resource }` arg from the editor tab context menu,
 *  3. the active AcpSessionEditorInput (editor focused),
 *  4. the active session (command palette / keybinding).
 */
export function resolveSessionTargetId(
  arg: { sessionId?: unknown; resource?: unknown } | undefined,
  editor: IEditorService,
  sessions: IAcpSessionService,
): string | undefined {
  const fromMenu = menuSessionArg(arg)
  if (fromMenu !== undefined) return fromMenu
  const fromResource = sessionIdFromResource(arg?.resource)
  if (fromResource !== undefined) return fromResource
  const active = editor.activeEditor.get()
  if (active instanceof AcpSessionEditorInput) return active.sessionId
  return sessions.activeSession.get()?.id
}
