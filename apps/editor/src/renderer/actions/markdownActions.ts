/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Markdown preview Action2 definitions.
 *
 *  OpenMarkdownPreviewAction (Ctrl+Shift+V):
 *    Replaces the active markdown source tab with the preview tab (VSCode style —
 *    no extra tab is created). The source FileEditorInput is detached (not
 *    disposed) and held inside the preview so its Monaco model stays alive.
 *    The preview inherits the source tab's pin state (a preview-slot source
 *    yields a preview in the slot), and a preview of the same file already open
 *    in another group of the same window is focused instead of duplicated — see
 *    openPreviewInGroup. Previews in other editor windows are left alone.
 *
 *  OpenMarkdownSourceAction:
 *    Appears in the preview tab's title bar. Replaces the preview tab back with
 *    the original source tab (toggle back), re-opening it with the preview's
 *    own pin state. The held FileEditorInput is re-added to the group before
 *    the preview is closed, so dirty content is preserved.
 *
 *  OpenMarkdownPreviewToSideAction (Ctrl+K Ctrl+V):
 *    Opens preview in the right group alongside the source (unchanged).
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IEditorGroupsService,
  IInstantiationService,
  MenuId,
  localize2,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { DocEditorInput } from '../services/editor/DocEditorInput.js'
import { ExtensionEditorInput } from '../services/editor/ExtensionEditorInput.js'
import { ReleaseNotesInput } from '../services/editor/ReleaseNotesInput.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { EditorViewStateCache } from '../services/editor/EditorViewStateCache.js'
import { MarkdownPreviewInput } from '../services/editor/MarkdownPreviewInput.js'
import { MarkdownPreviewRegistry } from '../services/editor/MarkdownPreviewRegistry.js'
import { MarkdownPreviewViewStateCache } from '../services/editor/MarkdownPreviewViewStateCache.js'
import { openPreviewToSide, togglePreviewInGroup } from '../services/editor/openPreviewInGroup.js'
import { applyEditorSelection } from '../services/editor/revealEditorPosition.js'
import { invocationOpenTarget } from '../services/editor/openTarget.js'
import { openSingletonEditor, openTargetServicesFrom } from '../services/editor/openWithTarget.js'
import { MARKDOWN_SHOW_SOURCE_COMMAND } from '../services/editor/markdownCommands.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'
import { MonacoModelRegistry } from '../workbench/editor/monaco/MonacoModelRegistry.js'
import type { IMarkdownPreviewController } from '../services/editor/MarkdownPreviewRegistry.js'
import { hasTabActionTarget, resolveTargetEditor } from './editorActionHelpers.js'

const MARKDOWN_PRECONDITION = 'activeEditorLanguageId == markdown'
// Command precondition gates *executability* against the globally-active editor,
// so it reads the root `activeEditorTypeId` key.
const MARKDOWN_PREVIEW_PRECONDITION = `activeEditorTypeId == '${MarkdownPreviewInput.TYPE_ID}'`
// EditorTitle menu `when` is evaluated per group against the group-scoped
// `activeEditorType` key (set by useEditorGroupScopedContextKey). Using the root
// `activeEditorTypeId` here would hide the preview's title buttons whenever
// another group became active — they must follow the group, not global focus.
const MARKDOWN_PREVIEW_MENU_WHEN = `activeEditorType == '${MarkdownPreviewInput.TYPE_ID}'`
// The find / help buttons work on any markdown *reading* surface that shares
// useMarkdownReaderNav: the file preview, the built-in doc center and release
// notes. Extension detail README also registers a reader surface, but its title
// bar cannot tell README from Contributions with a group-scoped editor type, so
// its Find/Help stay keyboard / command-palette only. (Open Source is
// preview-only; docs have no backing file, so it keeps MARKDOWN_PREVIEW_MENU_WHEN.)
const MARKDOWN_READER_MENU_WHEN = `activeEditorType == '${MarkdownPreviewInput.TYPE_ID}' || activeEditorType == '${DocEditorInput.TYPE_ID}' || activeEditorType == '${ReleaseNotesInput.TYPE_ID}'`

function requestedSourceLine(arg: unknown): number | undefined {
  if (typeof arg !== 'object' || arg === null || !('line' in arg)) return undefined
  const line = (arg as { line?: unknown }).line
  if (typeof line !== 'number' || !Number.isFinite(line)) return undefined
  const normalized = Math.floor(line)
  return normalized >= 1 ? normalized : undefined
}

function revealSourceLine(editor: Parameters<typeof applyEditorSelection>[0], line: number): void {
  applyEditorSelection(editor, { startLineNumber: line, startColumn: 1 })
}

function openPreview(accessor: ServicesAccessor, toSide: boolean, arg?: unknown): void {
  const groups = accessor.get(IEditorGroupsService)
  const windowFocus = accessor.get(IWindowFocusService)
  // A Ctrl/Alt gesture overrides the command's own placement (Alt+click on
  // "Open Preview to the Side" opens a window; Ctrl on "Open Preview" splits).
  const gesture = invocationOpenTarget()
  const placement = gesture !== 'default' ? gesture : toSide ? 'side' : 'default'
  const targets = openTargetServicesFrom(accessor)
  const target = resolveTargetEditor(accessor, arg)
  if (!target) return
  const source = target.group
  const active = target.editor
  if (!(active instanceof FileEditorInput)) return

  // Open the preview aligned to the source editor's *viewport top*, so it lands
  // where the user is looking rather than at the preview's own (possibly stale)
  // saved scroll. Using the top visible line — not the cursor — matters because
  // mouse-wheel scrolling leaves the cursor behind: aligning to the cursor would
  // snap the preview back to the cursor's line (e.g. the top of the file after
  // scrolling to the bottom with the wheel). Falls back to the cursor line only
  // when the visible range isn't available yet. Symmetric with OpenMarkdownSource,
  // which carries the preview's top-visible line back to the source. Stash a
  // one-shot reveal request the MarkdownPreviewEditor consumes on mount (it maps
  // the source line to a pixel offset as the content lays out).
  const editor = FileEditorRegistry.get(active, source.id)
  const revealLine =
    editor?.getVisibleRanges()[0]?.startLineNumber ?? editor?.getPosition()?.lineNumber
  if (revealLine !== undefined) {
    MarkdownPreviewViewStateCache.saveRevealLine(active.resource.toString(), revealLine)
  }

  const openToSide = (): void =>
    openPreviewToSide(
      groups,
      source,
      active,
      new MarkdownPreviewInput(active.resource),
      windowFocus,
    )
  // Ctrl+Shift+V: replace the source tab with the preview tab in the same group.
  const toggle = (): void =>
    togglePreviewInGroup(groups, source, new MarkdownPreviewInput(active), active, windowFocus)

  if (placement === 'newWindow') {
    // An already-open preview is moved into the new window, never duplicated.
    void openSingletonEditor(
      targets,
      'newWindow',
      () => new MarkdownPreviewInput(active.resource),
      toSide ? openToSide : toggle,
    )
  } else if (placement === 'side') {
    openToSide()
  } else {
    toggle()
  }
}

export class OpenMarkdownPreviewAction extends Action2 {
  static readonly ID = 'workbench.action.markdown.openPreview'
  constructor() {
    super({
      id: OpenMarkdownPreviewAction.ID,
      title: localize2('action.markdown.openPreview.title', 'Open Preview'),
      category: localize2('command.category.markdown', 'Markdown'),
      icon: 'open-preview',
      keybinding: { primary: 'ctrl+shift+v' },
      precondition: MARKDOWN_PRECONDITION,
      menu: [{ id: MenuId.EditorTitle, group: 'navigation', when: MARKDOWN_PRECONDITION }],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    openPreview(accessor, false, arg)
  }
}

export class OpenMarkdownPreviewToSideAction extends Action2 {
  static readonly ID = 'workbench.action.markdown.openPreviewToSide'
  constructor() {
    super({
      id: OpenMarkdownPreviewToSideAction.ID,
      title: localize2('action.markdown.openPreviewToSide.title', 'Open Preview to the Side'),
      category: localize2('command.category.markdown', 'Markdown'),
      icon: 'open-preview-side',
      keybinding: { primary: ['ctrl+k', 'ctrl+v'] },
      precondition: MARKDOWN_PRECONDITION,
      menu: [{ id: MenuId.EditorTitle, group: 'navigation', when: MARKDOWN_PRECONDITION }],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    openPreview(accessor, true, arg)
  }
}

export class OpenMarkdownSourceAction extends Action2 {
  static readonly ID = MARKDOWN_SHOW_SOURCE_COMMAND
  constructor() {
    super({
      id: OpenMarkdownSourceAction.ID,
      title: localize2('action.markdown.showSource.title', 'Open Source'),
      category: localize2('command.category.markdown', 'Markdown'),
      icon: 'go-to-file',
      // No `precondition`: it would AND the root `activeEditorTypeId` onto the
      // menu `when`, hiding the button whenever another group is active. Gate the
      // shared `ctrl+shift+v` (vs Open Preview's) on the keybinding `when`
      // instead, where the global active editor is the right scope.
      keybinding: { primary: 'ctrl+shift+v', when: MARKDOWN_PREVIEW_PRECONDITION },
      menu: [{ id: MenuId.EditorTitle, group: 'navigation', when: MARKDOWN_PREVIEW_MENU_WHEN }],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    const groups = accessor.get(IEditorGroupsService)
    const windowFocus = accessor.get(IWindowFocusService)
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const group = target.group
    const active = target.editor
    if (!(active instanceof MarkdownPreviewInput)) return

    const previewIndex = group.indexOf(active)
    const pinned = group.isPinned(active)
    const sourceUri = active.sourceUri
    const explicitLine = requestedSourceLine(arg)
    // The source line to bring to the top of the (re)mounted source editor, to
    // carry the preview's scroll position back. In toggle mode the source editor
    // was detached, so its own scroll sync never ran and its saved scroll is
    // stale — stash a one-shot reveal request the FileEditor consumes on mount.
    // Only meaningful for the branches that remount the source.
    const controller = MarkdownPreviewRegistry.get(sourceUri, group.id)
    // The preview renders denser than the source, so at the very bottom the
    // top-visible line still maps above the source's end — reveal the LAST line so
    // the FileEditor clamps it flush at the viewport bottom (matches VSCode).
    const revealLine =
      explicitLine ??
      (controller?.isScrolledToBottom()
        ? (MonacoModelRegistry.peek(sourceUri)?.getLineCount() ?? controller.getTopVisibleLine())
        : controller?.getTopVisibleLine())
    const stashRevealInGroup = (groupId: number | undefined): void => {
      if (groupId === undefined || revealLine === undefined) return
      EditorViewStateCache.saveRevealLine(groupId, sourceUri.toString(), revealLine)
      if (explicitLine !== undefined) {
        EditorViewStateCache.saveCursor(groupId, sourceUri.toString(), {
          lineNumber: revealLine,
          column: 1,
        })
      }
    }
    const sourceInput = active.releaseSource()

    if (sourceInput) {
      // Toggle mode: re-attach the held FileEditorInput at the preview's position,
      // then close the preview. When the preview sat in the slot, this open hits
      // the previewReplace branch and replaces it in place (the close below is a
      // no-op); the preview's dispose() no longer touches the source since
      // releaseSource() cleared _sourceInput.
      stashRevealInGroup(group.id)
      group.openEditor(sourceInput, { activate: true, pinned, index: previewIndex })
      group.closeEditor(active)
      if (group !== groups.openTargetGroup) {
        groups.activateGroup(group)
        windowFocus.focusGroup(group)
      }
      return
    }

    // Side-by-side mode, or a preview opened from a link (no held source):
    // activate an already-open source tab if there is one, else open the source
    // file in place of the preview tab (matching the toggle-back UX). Prefer the
    // clicked group so a same-file tab in another split is not stolen.
    const sourceInGroup = group.editors.find((e) => e.resource?.toString() === sourceUri.toString())
    if (sourceInGroup) {
      if (explicitLine !== undefined) {
        const mounted =
          group.id !== undefined ? FileEditorRegistry.get(sourceInGroup, group.id) : undefined
        if (mounted) {
          group.setActive(sourceInGroup)
          if (group !== groups.openTargetGroup) {
            groups.activateGroup(group)
            windowFocus.focusGroup(group)
          }
          revealSourceLine(mounted, explicitLine)
          return
        }
        stashRevealInGroup(group.id)
      }
      // An already-mounted source (side-by-side) kept its scroll synced live; no
      // reveal request — activating the existing tab must not jump it.
      group.setActive(sourceInGroup)
      if (group !== groups.openTargetGroup) {
        groups.activateGroup(group)
        windowFocus.focusGroup(group)
      }
      return
    }
    // Search only the preview's editor part (other splits of the same window),
    // preferring a group whose active tab is the source; an auxiliary window has
    // its own part and must not steal focus.
    let foundElsewhere: { group: typeof group; editor: (typeof group.editors)[number] } | undefined
    for (const g of group.part?.groups ?? groups.getGroups()) {
      if (g === group) continue
      const found = g.editors.find((e) => e.resource?.toString() === sourceUri.toString())
      if (!found) continue
      if (g.activeEditor === found) {
        foundElsewhere = { group: g, editor: found }
        break
      }
      foundElsewhere ??= { group: g, editor: found }
    }
    if (foundElsewhere) {
      const { group: g, editor: found } = foundElsewhere
      if (explicitLine !== undefined) {
        const mounted = g.id !== undefined ? FileEditorRegistry.get(found, g.id) : undefined
        if (mounted) {
          groups.activateGroup(g)
          g.setActive(found)
          windowFocus.focusGroup(g)
          revealSourceLine(mounted, explicitLine)
          return
        }
        stashRevealInGroup(g.id)
      }
      groups.activateGroup(g)
      g.setActive(found)
      windowFocus.focusGroup(g)
      return
    }

    const inst = accessor.get(IInstantiationService)
    const source = inst.createInstance(FileEditorInput, sourceUri)
    stashRevealInGroup(group.id)
    group.openEditor(source, { activate: true, pinned, index: previewIndex })
    group.closeEditor(active)
    if (group !== groups.openTargetGroup) {
      groups.activateGroup(group)
      windowFocus.focusGroup(group)
    }
  }
}

// ---------------------------------------------------------------------------
// In-preview find (Ctrl+F / F3 / Shift+F3 / Escape). Routed to the focused
// preview via MarkdownPreviewRegistry.getActive(), gated by the
// `markdownPreviewFocused` / `markdownPreviewFindVisible` context keys the
// MarkdownPreviewEditor maintains (mirrors the chat find commands).
//
// `getActive()` tracks the preview holding *keyboard focus*. A keyboard shortcut
// keeps focus inside the preview, so it resolves directly. But clicking a
// title-bar button (Find / Help) moves focus onto the button, firing the
// preview's `focusout` → clearActive(), so by command time getActive() is empty.
// Fall back to the active editor group's preview so the buttons work too.
// ---------------------------------------------------------------------------

function previewControllerFor(
  editor: unknown,
  groupId?: number,
): IMarkdownPreviewController | undefined {
  if (editor instanceof MarkdownPreviewInput) {
    return MarkdownPreviewRegistry.get(editor.sourceUri, groupId)
  }
  if (editor instanceof DocEditorInput) {
    return MarkdownPreviewRegistry.get(editor.resource, groupId)
  }
  if (editor instanceof ReleaseNotesInput) {
    return MarkdownPreviewRegistry.get(editor.resource, groupId)
  }
  if (editor instanceof ExtensionEditorInput) {
    return MarkdownPreviewRegistry.get(editor.resource, groupId)
  }
  return undefined
}

function activePreviewController(
  accessor: ServicesAccessor,
  arg?: unknown,
): IMarkdownPreviewController | undefined {
  // A title-bar invocation carries the owning group. Resolve against that
  // editor only: falling back to `getActive()`/the active group could show the
  // find bar in a different group's preview when the button is clicked while
  // another group holds keyboard focus.
  if (hasTabActionTarget(arg)) {
    const target = resolveTargetEditor(accessor, arg)
    return target ? previewControllerFor(target.editor, target.group.id) : undefined
  }
  const active = MarkdownPreviewRegistry.getActive()
  if (active) return active
  const activeGroup = accessor.get(IEditorGroupsService).activeGroup
  return previewControllerFor(activeGroup.activeEditor, activeGroup.id)
}

const FIND_CATEGORY = localize2('command.category.markdown', 'Markdown')

export class MarkdownPreviewFindAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.find'
  constructor() {
    super({
      id: MarkdownPreviewFindAction.ID,
      title: localize2('action.markdownPreview.find.title', 'Find in Preview'),
      category: FIND_CATEGORY,
      icon: 'search',
      keybinding: { primary: 'ctrl+f', when: 'markdownPreviewFocused' },
      menu: [
        {
          id: MenuId.EditorTitle,
          group: 'navigation',
          when: MARKDOWN_READER_MENU_WHEN,
        },
      ],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.openFind()
  }
}

export class MarkdownPreviewFindNextAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.findNext'
  constructor() {
    super({
      id: MarkdownPreviewFindNextAction.ID,
      title: localize2('action.markdownPreview.findNext.title', 'Find Next'),
      category: FIND_CATEGORY,
      keybinding: { primary: 'f3', when: 'markdownPreviewFindVisible' },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.findNext()
  }
}

export class MarkdownPreviewFindPreviousAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.findPrevious'
  constructor() {
    super({
      id: MarkdownPreviewFindPreviousAction.ID,
      title: localize2('action.markdownPreview.findPrevious.title', 'Find Previous'),
      category: FIND_CATEGORY,
      keybinding: { primary: 'shift+f3', when: 'markdownPreviewFindVisible' },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.findPrev()
  }
}

export class MarkdownPreviewFindCloseAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.findClose'
  constructor() {
    super({
      id: MarkdownPreviewFindCloseAction.ID,
      title: localize2('action.markdownPreview.findClose.title', 'Close Find'),
      category: FIND_CATEGORY,
      keybinding: { primary: 'escape', when: 'markdownPreviewFindVisible' },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.closeFind()
  }
}

// ---------------------------------------------------------------------------
// In-preview link hints (vimium-style). `f` overlays a short label on every
// visible link; typing the label follows it in place. `Shift+F` follows it to
// the side (like Ctrl/Cmd+click) and `Alt+F` into a new auxiliary window (like
// Alt+click). Gated by `markdownLinkHintsAvailable`, which every markdown reader
// (preview, doc center, trigger report, release notes, AI chat, extension
// README) sets while focused, and suppressed while the find bar or hints are
// already up so letters aren't stolen.
// ---------------------------------------------------------------------------

const LINK_HINTS_WHEN =
  'markdownLinkHintsAvailable && !markdownPreviewFindVisible && !markdownPreviewLinkHintsVisible && !acpChatFindVisible'

// The `?` cheat sheet belongs to the reader surfaces only (preview / doc
// center / trigger report / release notes / extension README); chat has its own
// help affordances.
const READER_OVERLAY_WHEN =
  'markdownPreviewFocused && !markdownPreviewFindVisible && !markdownPreviewLinkHintsVisible'

export class MarkdownPreviewLinkHintsAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.linkHints'
  constructor() {
    super({
      id: MarkdownPreviewLinkHintsAction.ID,
      title: localize2('action.markdownPreview.linkHints.title', 'Show Link Hints'),
      category: FIND_CATEGORY,
      keybinding: { primary: 'f', when: LINK_HINTS_WHEN },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.showLinkHints('default')
  }
}

export class MarkdownPreviewLinkHintsToSideAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.linkHintsToSide'
  constructor() {
    super({
      id: MarkdownPreviewLinkHintsToSideAction.ID,
      title: localize2('action.markdownPreview.linkHintsToSide.title', 'Show Link Hints (to Side)'),
      category: FIND_CATEGORY,
      keybinding: { primary: 'shift+f', when: LINK_HINTS_WHEN },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.showLinkHints('side')
  }
}

export class MarkdownPreviewLinkHintsToNewWindowAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.linkHintsToNewWindow'
  constructor() {
    super({
      id: MarkdownPreviewLinkHintsToNewWindowAction.ID,
      title: localize2(
        'action.markdownPreview.linkHintsToNewWindow.title',
        'Show Link Hints (to New Window)',
      ),
      category: FIND_CATEGORY,
      keybinding: { primary: 'alt+f', when: LINK_HINTS_WHEN },
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.showLinkHints('newWindow')
  }
}

export class MarkdownPreviewHelpAction extends Action2 {
  static readonly ID = 'workbench.action.markdownPreview.help'
  constructor() {
    super({
      id: MarkdownPreviewHelpAction.ID,
      title: localize2('action.markdownPreview.help.title', 'Keyboard Shortcuts'),
      category: FIND_CATEGORY,
      icon: 'help',
      // `?` is physically shift+/. The global handler builds the key from
      // `e.key` (already the shifted '?'), but whether the shift modifier is
      // reported varies (real Chromium reports shift+?; Playwright's synthetic
      // press reports a bare ?). Register both so the binding fires either way.
      // The plain `?` is listed last so resolveShortcut (newest-first) shows a
      // clean "?" in the tooltip rather than "Shift+?". Gated like link hints so
      // it never steals the key while the find bar or hints own the keyboard.
      keybinding: [
        { primary: 'shift+?', when: READER_OVERLAY_WHEN },
        { primary: '?', when: READER_OVERLAY_WHEN },
      ],
      menu: [
        {
          id: MenuId.EditorTitle,
          group: 'navigation',
          when: MARKDOWN_READER_MENU_WHEN,
        },
      ],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    activePreviewController(accessor, arg)?.toggleHelp()
  }
}
