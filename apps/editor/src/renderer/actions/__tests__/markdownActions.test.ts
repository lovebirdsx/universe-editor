/*---------------------------------------------------------------------------------------------
 *  Tests for markdown preview title-bar actions, focused on the link-navigated
 *  case: a preview opened from a clicked link (constructed from a URI, with no
 *  held source FileEditorInput). "Open Source" must still work — it has to open
 *  the source file, not silently do nothing.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  ContextKeyService,
  Emitter,
  GroupDirection,
  IContextKeyService,
  IEditorGroupsService,
  IFileService,
  IInstantiationService,
  InstantiationService,
  KeybindingsRegistry,
  ServiceCollection,
  IUriIdentityService,
  URI,
  UriIdentityService,
  registerAction2,
  runWithInvocationModifiers,
  type IDisposable,
  type IFileService as IFileServiceType,
} from '@universe-editor/platform'
import {
  MarkdownPreviewFindAction,
  MarkdownPreviewHelpAction,
  MarkdownPreviewLinkHintsAction,
  MarkdownPreviewLinkHintsToNewWindowAction,
  MarkdownPreviewLinkHintsToSideAction,
  OpenMarkdownPreviewAction,
  OpenMarkdownPreviewToSideAction,
  OpenMarkdownSourceAction,
} from '../markdownActions.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { EditorViewStateCache } from '../../services/editor/EditorViewStateCache.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { ExtensionEditorInput } from '../../services/editor/ExtensionEditorInput.js'
import { MarkdownPreviewInput } from '../../services/editor/MarkdownPreviewInput.js'
import { ReleaseNotesInput } from '../../services/editor/ReleaseNotesInput.js'
import { MarkdownPreviewViewStateCache } from '../../services/editor/MarkdownPreviewViewStateCache.js'
import { MonacoModelRegistry } from '../../workbench/editor/monaco/MonacoModelRegistry.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { FakeWindowFocusService } from '../../services/windows/testing/fakeWindowFocusService.js'
import {
  MarkdownPreviewRegistry,
  type IMarkdownPreviewController,
} from '../../services/editor/MarkdownPreviewRegistry.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'

function makeFakeFileService(): IFileServiceType {
  return {
    _serviceBrand: undefined,
    async readFile() {
      return new Uint8Array()
    },
    async readFileHead() {
      return new Uint8Array()
    },
    async readFileText() {
      return ''
    },
    async writeFile() {},
    async exists() {
      return true
    },
    async stat() {
      throw new Error('not used')
    },
    async list() {
      return []
    },
    async createDirectory() {},
    async delete() {},
    async rename() {},
    async copy() {},
    async listRecursive() {
      return []
    },
  }
}

function setup() {
  FileEditorRegistry._resetForTests()
  const groups = new EditorGroupsService()
  const services = new ServiceCollection()
  services.set(IEditorGroupsService, groups)
  services.set(IFileService, makeFakeFileService())
  services.set(IContextKeyService, new ContextKeyService())
  services.set(IWindowFocusService, new FakeWindowFocusService())
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst)
  return { groups, inst }
}

async function runCommand(
  inst: InstantiationService,
  ctor: new () => unknown,
  disposables: IDisposable[],
  arg?: unknown,
): Promise<void> {
  disposables.push(registerAction2(ctor as never))
  const id = (ctor as unknown as { ID: string }).ID
  const cmd = CommandsRegistry.getCommand(id)
  if (!cmd) throw new Error(`command not registered: ${id}`)
  await inst.invokeFunction(async (accessor) => {
    await cmd.handler(accessor, arg)
  })
}

describe('OpenMarkdownSourceAction — link-navigated preview', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    FileEditorRegistry._resetForTests()
  })

  it('opens the source file in place of a URI-constructed preview (no held source)', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')

    // Link-navigated preview: built from a URI, so it holds NO source input.
    const preview = new MarkdownPreviewInput(sourceUri)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })
    expect(groups.activeGroup.editors).toHaveLength(1)
    expect(preview.sourceInput).toBeUndefined()

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    // The preview tab is replaced by the source file editor.
    expect(groups.activeGroup.editors).toHaveLength(1)
    const active = groups.activeGroup.activeEditor
    expect(active).toBeInstanceOf(FileEditorInput)
    expect(active?.resource?.toString()).toBe(sourceUri.toString())
  })

  it('activates an already-open source tab instead of opening a duplicate', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')

    const source = inst.createInstance(FileEditorInput, sourceUri)
    groups.activeGroup.openEditor(source, { activate: true, pinned: true })
    const preview = new MarkdownPreviewInput(sourceUri)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })
    expect(groups.activeGroup.editors).toHaveLength(2)

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    // Existing source tab is activated; no third tab is created.
    expect(groups.activeGroup.activeEditor).toBe(source)
  })
})

// Clicking a preview block passes the block's source line in the command arg;
// the action must land the source cursor there instead of using the preview's
// top-visible line (or leaving the source untouched in side-by-side mode).
describe('OpenMarkdownSourceAction — explicit line from preview click', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    FileEditorRegistry._resetForTests()
    EditorViewStateCache._resetForTests()
  })

  it('stashes the clicked line as a reveal request in toggle mode', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const groupId = groups.activeGroup.id

    const source = inst.createInstance(FileEditorInput, sourceUri)
    const preview = new MarkdownPreviewInput(source)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })

    await runCommand(inst, OpenMarkdownSourceAction, disposables, { line: 12 })

    expect(groups.activeGroup.activeEditor).toBe(source)
    expect(EditorViewStateCache.takeRevealLine(groupId, sourceUri.toString())).toBe(12)
    expect(EditorViewStateCache.loadCursor(groupId, sourceUri.toString())).toEqual({
      lineNumber: 12,
      column: 1,
    })
  })

  it('reveals and focuses the clicked line in a mounted side-by-side source editor', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const source = inst.createInstance(FileEditorInput, sourceUri)
    const sourceGroup = groups.activeGroup
    sourceGroup.openEditor(source, { activate: true, pinned: true })

    const preview = new MarkdownPreviewInput(sourceUri)
    const previewGroup = groups.addGroup(sourceGroup, GroupDirection.Right)
    previewGroup.openEditor(preview, { activate: true, pinned: true })
    groups.activateGroup(previewGroup)

    const setSelection = vi.fn()
    const reveal = vi.fn()
    const focus = vi.fn()
    FileEditorRegistry.register(
      source,
      {
        setSelection,
        revealRangeInCenterIfOutsideViewport: reveal,
        focus,
      } as never,
      sourceGroup.id,
    )

    await runCommand(inst, OpenMarkdownSourceAction, disposables, {
      groupId: previewGroup.id,
      editorId: preview.id,
      resource: preview.resource.toJSON(),
      line: 9,
    })

    expect(groups.activeGroup).toBe(sourceGroup)
    expect(setSelection).toHaveBeenCalledWith({
      startLineNumber: 9,
      startColumn: 1,
      endLineNumber: 9,
      endColumn: 1,
    })
    expect(reveal).toHaveBeenCalledWith({
      startLineNumber: 9,
      startColumn: 1,
      endLineNumber: 9,
      endColumn: 1,
    })
    expect(focus).toHaveBeenCalled()
  })
})

// Regression: after scrolling a preview (Ctrl+Shift+V toggle mode), switching
// back to the source must land the source editor at the same place. In toggle
// mode the source editor is detached, so its own preview↔source scroll sync
// never runs; OpenMarkdownSourceAction must instead carry the preview's
// top-visible source line back as a one-shot reveal request the remounted
// FileEditor consumes.
describe('OpenMarkdownSourceAction — carries preview scroll back to the source', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewRegistry._resetForTests()
    FileEditorRegistry._resetForTests()
    EditorViewStateCache._resetForTests()
  })

  function makeScrolledController(topLine: number, atBottom = false): IMarkdownPreviewController {
    const onDidScroll = new Emitter<void>()
    return {
      scrollToLine: () => {},
      scrollToAnchor: () => {},
      getTopVisibleLine: () => topLine,
      isScrolledToBottom: () => atBottom,
      focus: () => {},
      onDidScroll: onDidScroll.event,
      openFind: () => {},
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      showLinkHints: () => {},
      hideLinkHints: () => {},
      toggleHelp: () => {},
    }
  }

  it('stashes the preview top line as a reveal request when toggling back (held source)', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const groupId = groups.activeGroup.id

    // Toggle mode: the preview holds the source FileEditorInput.
    const source = inst.createInstance(FileEditorInput, sourceUri)
    const preview = new MarkdownPreviewInput(source)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })
    // The user scrolled the preview down to source line 42.
    MarkdownPreviewRegistry.register(sourceUri, makeScrolledController(42))

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    // Source is back in place, and a reveal request for line 42 was stashed for
    // the FileEditor to consume on mount (the fix for the lost scroll position).
    expect(groups.activeGroup.activeEditor).toBe(source)
    expect(EditorViewStateCache.takeRevealLine(groupId, sourceUri.toString())).toBe(42)
  })

  it('stashes the reveal request when re-opening the source in place (no held source)', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const groupId = groups.activeGroup.id

    // Link-navigated preview: no held source input.
    const preview = new MarkdownPreviewInput(sourceUri)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })
    MarkdownPreviewRegistry.register(sourceUri, makeScrolledController(17))

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    const active = groups.activeGroup.activeEditor
    expect(active).toBeInstanceOf(FileEditorInput)
    expect(EditorViewStateCache.takeRevealLine(groupId, sourceUri.toString())).toBe(17)
  })

  it('reveals the LAST source line when the preview was scrolled to the bottom', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const groupId = groups.activeGroup.id

    // Stub the shared model's line count (5 lines) without a live Monaco runtime.
    const peekSpy = vi
      .spyOn(MonacoModelRegistry, 'peek')
      .mockReturnValue({ getLineCount: () => 5 } as never)

    const source = inst.createInstance(FileEditorInput, sourceUri)
    const preview = new MarkdownPreviewInput(source)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })
    // Preview at the very bottom: top-visible line (2) must be ignored in favour
    // of the source's last line (5), so the source lands flush at its end.
    MarkdownPreviewRegistry.register(sourceUri, makeScrolledController(2, /* atBottom */ true))

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    expect(EditorViewStateCache.takeRevealLine(groupId, sourceUri.toString())).toBe(5)
    peekSpy.mockRestore()
  })
})

// Entering the preview must align it to the source file's *viewport top* line, so
// it opens where the user is looking rather than at the preview's own saved
// scroll. Crucially it must NOT use the cursor line: mouse-wheel scrolling leaves
// the cursor behind, so aligning to the cursor snaps the preview back to the
// cursor's (stale) position — the very bug this covers. OpenMarkdownPreviewAction
// stashes a one-shot reveal-line the preview consumes.
describe('OpenMarkdownPreviewAction — aligns the preview to the source viewport top', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewViewStateCache._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  it('stashes the source top-visible line (not the cursor) as the preview reveal request', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')

    const source = inst.createInstance(FileEditorInput, sourceUri)
    groups.activeGroup.openEditor(source, { activate: true, pinned: true })
    // Register a fake Monaco editor scrolled to the bottom (viewport top = line 90)
    // while the cursor is left behind on line 1 — exactly what mouse-wheel scrolling
    // produces. The preview must follow the viewport, not the cursor.
    const fakeEditor = {
      getVisibleRanges: () => [{ startLineNumber: 90 }],
      getPosition: () => ({ lineNumber: 1, column: 1 }),
    } as never
    FileEditorRegistry.register(source, fakeEditor, groups.activeGroup.id)

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    // The preview replaced the source tab and a reveal-to-line-90 request is queued.
    expect(groups.activeGroup.activeEditor).toBeInstanceOf(MarkdownPreviewInput)
    expect(MarkdownPreviewViewStateCache.peekRevealLine(sourceUri.toString())).toBe(90)
  })

  it('falls back to the cursor line when no visible range is available yet', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')

    const source = inst.createInstance(FileEditorInput, sourceUri)
    groups.activeGroup.openEditor(source, { activate: true, pinned: true })
    const fakeEditor = {
      getVisibleRanges: () => [],
      getPosition: () => ({ lineNumber: 63, column: 1 }),
    } as never
    FileEditorRegistry.register(source, fakeEditor, groups.activeGroup.id)

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    expect(groups.activeGroup.activeEditor).toBeInstanceOf(MarkdownPreviewInput)
    expect(MarkdownPreviewViewStateCache.peekRevealLine(sourceUri.toString())).toBe(63)
  })
})

// Previews of different files coexist as separate tabs (a.md's preview is not
// retargeted at b.md), the toggle preview inherits the source tab's pin state
// (slot in → slot, pinned in → pinned, dirty forces pinned), and toggling back
// re-opens the source with the preview's own pin state.
describe('OpenMarkdownPreviewAction — preview tab lifecycle', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewViewStateCache._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  it("adds a preview tab for another file's source without disposing the first preview", async () => {
    const { groups, inst } = setup()
    const group = groups.activeGroup
    const uriA = URI.file('/repo/a.md')
    const uriB = URI.file('/repo/b.md')

    // [a preview][a source][b source], as produced by: preview a.md, open a.md,
    // then focus b.md.
    const previewA = new MarkdownPreviewInput(uriA)
    group.openEditor(previewA, { activate: true, pinned: true })
    const sourceA = inst.createInstance(FileEditorInput, uriA)
    group.openEditor(sourceA, { activate: true, pinned: true })
    const sourceB = inst.createInstance(FileEditorInput, uriB)
    group.openEditor(sourceB, { activate: true, pinned: true })

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    // b.md's preview joined a.md's; b.md's source tab was folded into it
    // (toggle mode) and a.md's tabs are untouched.
    expect(group.editors).toHaveLength(3)
    const active = group.activeEditor
    expect(active).toBeInstanceOf(MarkdownPreviewInput)
    expect((active as MarkdownPreviewInput).sourceUri.toString()).toBe(uriB.toString())
    expect(group.editors[0]).toBe(previewA)
    expect(group.editors[1]).toBe(sourceA)
    expect(group.editors[2]).toBe(active)
    expect(previewA.isDisposed).toBe(false)
    expect(sourceA.isDisposed).toBe(false)
    expect(sourceB.isDisposed).toBe(false)
    expect((active as MarkdownPreviewInput).sourceInput).toBe(sourceB)
  })

  it('toggles a preview-slot source into a preview that takes the slot', async () => {
    const { groups, inst } = setup()
    const group = groups.activeGroup
    const uri = URI.file('/repo/a.md')

    const source = inst.createInstance(FileEditorInput, uri)
    group.openEditor(source, { activate: true, pinned: false })

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    const active = group.activeEditor
    expect(active).toBeInstanceOf(MarkdownPreviewInput)
    expect(group.editors).toHaveLength(1)
    expect(group.isPinned(active!)).toBe(false)
    expect(group.previewEditor).toBe(active)
    expect(source.isDisposed).toBe(false)
    expect((active as MarkdownPreviewInput).sourceInput).toBe(source)
  })

  it('Open Source on a slot preview puts the source back in the slot (round trip)', async () => {
    const { groups, inst } = setup()
    const group = groups.activeGroup
    const uri = URI.file('/repo/a.md')

    const source = inst.createInstance(FileEditorInput, uri)
    group.openEditor(source, { activate: true, pinned: false })
    await runCommand(inst, OpenMarkdownPreviewAction, disposables)
    const preview = group.activeEditor as MarkdownPreviewInput
    expect(group.isPinned(preview)).toBe(false)

    await runCommand(inst, OpenMarkdownSourceAction, disposables)

    // The preview-slot preview was replaced in place by its source, which
    // inherits the slot.
    expect(group.activeEditor).toBe(source)
    expect(group.editors).toHaveLength(1)
    expect(group.isPinned(source)).toBe(false)
    expect(group.previewEditor).toBe(source)
    expect(preview.isDisposed).toBe(true)
  })

  it('forces the preview pinned when the source is dirty, even from the slot', async () => {
    const { groups, inst } = setup()
    const group = groups.activeGroup
    const uri = URI.file('/repo/a.md')

    const source = inst.createInstance(FileEditorInput, uri)
    source.isDirty = true
    group.openEditor(source, { activate: true, pinned: false })

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    const active = group.activeEditor
    expect(active).toBeInstanceOf(MarkdownPreviewInput)
    expect(group.isPinned(active!)).toBe(true)
    expect((active as MarkdownPreviewInput).sourceInput).toBe(source)
    expect(source.isDisposed).toBe(false)
  })

  it("activates this file's existing preview without detaching its source", async () => {
    const { groups, inst } = setup()
    const group = groups.activeGroup
    const uri = URI.file('/repo/a.md')

    const preview = new MarkdownPreviewInput(uri)
    group.openEditor(preview, { activate: true, pinned: true })
    const source = inst.createInstance(FileEditorInput, uri)
    group.openEditor(source, { activate: true, pinned: true })

    await runCommand(inst, OpenMarkdownPreviewAction, disposables)

    // Nothing to toggle: the preview is simply brought forward.
    expect(group.editors).toHaveLength(2)
    expect(group.activeEditor).toBe(preview)
    expect(group.contains(source)).toBe(true)
    expect(source.isDisposed).toBe(false)
  })
})

// The beside variant (Ctrl+K Ctrl+V) lands in the group to the right of the
// source and leaves the source tab alone. It shares ensureSideGroup with every
// other beside-open, so this doubles as the guard on that refactor.
describe('OpenMarkdownPreviewToSideAction', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewViewStateCache._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  it('opens the preview in a new group to the right, keeping the source tab', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const source = inst.createInstance(FileEditorInput, sourceUri)
    const sourceGroup = groups.activeGroup
    sourceGroup.openEditor(source, { activate: true, pinned: true })

    await runCommand(inst, OpenMarkdownPreviewToSideAction, disposables)

    expect(groups.count).toBe(2)
    const side = groups.getGroups()[1]!
    expect(side.editors).toHaveLength(1)
    expect(side.editors[0]!).toBeInstanceOf(MarkdownPreviewInput)
    expect(groups.activeGroup).toBe(side)
    // The preview does not steal the source tab — it is a second tab beside it.
    expect(sourceGroup.editors).toEqual([source])
  })

  it('reuses an existing right neighbour instead of splitting again', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')
    const sourceGroup = groups.activeGroup
    sourceGroup.openEditor(inst.createInstance(FileEditorInput, sourceUri), {
      activate: true,
      pinned: true,
    })
    const side = groups.addGroup(sourceGroup, GroupDirection.Right)
    groups.activateGroup(sourceGroup)

    await runCommand(inst, OpenMarkdownPreviewToSideAction, disposables)

    expect(groups.count).toBe(2)
    expect(side.editors).toHaveLength(1)
    expect(side.activeEditor).toBeInstanceOf(MarkdownPreviewInput)
  })
})

describe('Markdown preview commands honour the invocation modifiers', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewViewStateCache._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  function setupWithWindows() {
    FileEditorRegistry._resetForTests()
    const groups = new EditorGroupsService()
    const openInNewWindow = vi.fn(async (editor: unknown) => ({
      ok: true,
      editor,
      window: { part: { activeGroup: groups.activeGroup } },
    }))
    const services = new ServiceCollection(
      [IEditorGroupsService, groups],
      [IFileService, makeFakeFileService()],
      [IContextKeyService, new ContextKeyService()],
      [IWindowFocusService, new FakeWindowFocusService()],
      [IUriIdentityService, new UriIdentityService('linux')],
      [IAuxiliaryEditorWindowService, { openEditorInNewWindow: openInNewWindow } as never],
    )
    const withWindows = new InstantiationService(services)
    services.set(IInstantiationService, withWindows)
    const source = withWindows.createInstance(FileEditorInput, URI.file('/repo/doc.md'))
    groups.activeGroup.openEditor(source, { activate: true, pinned: true })
    return { groups, inst: withWindows, source, openInNewWindow }
  }

  it('Ctrl on Open Preview splits instead of replacing the source tab', async () => {
    const { groups, inst, source } = setupWithWindows()
    const sourceGroup = groups.activeGroup

    await runWithInvocationModifiers({ ctrlKey: true }, () =>
      runCommand(inst, OpenMarkdownPreviewAction, disposables),
    )

    expect(groups.count).toBe(2)
    expect(sourceGroup.editors).toEqual([source])
    expect(groups.activeGroup.activeEditor).toBeInstanceOf(MarkdownPreviewInput)
  })

  it('Alt on Open Preview to the Side opens the preview in a new window', async () => {
    const { groups, inst, source, openInNewWindow } = setupWithWindows()

    await runWithInvocationModifiers({ altKey: true }, () =>
      runCommand(inst, OpenMarkdownPreviewToSideAction, disposables),
    )

    expect(groups.count).toBe(1)
    expect(groups.activeGroup.editors).toEqual([source])
    expect(openInNewWindow).toHaveBeenCalledOnce()
    expect(openInNewWindow.mock.calls[0]?.[0]).toBeInstanceOf(MarkdownPreviewInput)
  })

  it('Ctrl with the preview already open beside the source focuses it, leaving no empty group', async () => {
    const { groups, inst, source } = setupWithWindows()
    const sourceGroup = groups.activeGroup
    const preview = new MarkdownPreviewInput(source.resource)
    sourceGroup.openEditor(preview, { activate: false, pinned: true })
    sourceGroup.setActive(source)

    await runWithInvocationModifiers({ ctrlKey: true }, () =>
      runCommand(inst, OpenMarkdownPreviewAction, disposables),
    )

    expect(groups.count).toBe(1)
    expect(sourceGroup.editors).toEqual([source, preview])
    expect(sourceGroup.activeEditor).toBe(preview)
  })
})

// Regression: clicking the preview's title-bar buttons (Find / Help) moves focus
// off the preview container, which fires `focusout` → clearActive(), so
// MarkdownPreviewRegistry.getActive() is undefined by the time the command runs.
// The command must still reach the controller of the *active* preview (resolved
// via the editor group), or the buttons silently do nothing while the keyboard
// shortcut — which keeps focus inside the preview — works.
describe('Markdown preview commands fall back to the active preview when focus left it', () => {
  const disposables: IDisposable[] = []

  function makeController(): {
    controller: IMarkdownPreviewController
    calls: { openFind: number; toggleHelp: number; showLinkHints: OpenTarget[] }
  } {
    const calls = { openFind: 0, toggleHelp: 0, showLinkHints: [] as OpenTarget[] }
    const onDidScroll = new Emitter<void>()
    const controller: IMarkdownPreviewController = {
      scrollToLine: () => {},
      scrollToAnchor: () => {},
      getTopVisibleLine: () => 1,
      isScrolledToBottom: () => false,
      focus: () => {},
      onDidScroll: onDidScroll.event,
      openFind: () => {
        calls.openFind += 1
      },
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      showLinkHints: (target) => {
        calls.showLinkHints.push(target)
      },
      hideLinkHints: () => {},
      toggleHelp: () => {
        calls.toggleHelp += 1
      },
    }
    return { controller, calls }
  }

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewRegistry._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  it('Find / Help / LinkHints reach the active preview without a live getActive()', async () => {
    const { groups, inst } = setup()
    const sourceUri = URI.file('/repo/doc.md')

    const preview = new MarkdownPreviewInput(sourceUri)
    groups.activeGroup.openEditor(preview, { activate: true, pinned: true })

    const { controller, calls } = makeController()
    // Registered (the preview is mounted) but NOT active — mirrors the state right
    // after a title-bar button steals focus and clearActive() runs.
    MarkdownPreviewRegistry.register(sourceUri, controller)
    expect(MarkdownPreviewRegistry.getActive()).toBeUndefined()

    await runCommand(inst, MarkdownPreviewFindAction, disposables)
    await runCommand(inst, MarkdownPreviewHelpAction, disposables)
    await runCommand(inst, MarkdownPreviewLinkHintsAction, disposables)

    expect(calls.openFind).toBe(1)
    expect(calls.toggleHelp).toBe(1)
    expect(calls.showLinkHints).toHaveLength(1)
  })

  it('binds f / Shift+F / Alt+F to the three link-hint targets', () => {
    disposables.push(registerAction2(MarkdownPreviewLinkHintsAction))
    disposables.push(registerAction2(MarkdownPreviewLinkHintsToSideAction))
    disposables.push(registerAction2(MarkdownPreviewLinkHintsToNewWindowAction))
    const ctx = new ContextKeyService()
    ctx.createKey('markdownLinkHintsAvailable', true)
    ctx.createKey('markdownPreviewFindVisible', false)
    ctx.createKey('markdownPreviewLinkHintsVisible', false)
    ctx.createKey('acpChatFindVisible', false)

    expect(KeybindingsRegistry.resolveKeybinding('f', ctx)).toBe(MarkdownPreviewLinkHintsAction.ID)
    expect(KeybindingsRegistry.resolveKeybinding('shift+f', ctx)).toBe(
      MarkdownPreviewLinkHintsToSideAction.ID,
    )
    expect(KeybindingsRegistry.resolveKeybinding('alt+f', ctx)).toBe(
      MarkdownPreviewLinkHintsToNewWindowAction.ID,
    )
  })

  it('registers `?` as the Keyboard Shortcuts keybinding when the preview is focused', () => {
    disposables.push(registerAction2(MarkdownPreviewHelpAction))
    const ctx = new ContextKeyService()
    // Not gated yet — preview not focused, so neither form must resolve.
    expect(KeybindingsRegistry.resolveKeybinding('?', ctx)).toBeUndefined()
    expect(KeybindingsRegistry.resolveKeybinding('shift+?', ctx)).toBeUndefined()

    ctx.createKey('markdownPreviewFocused', true)
    ctx.createKey('markdownPreviewFindVisible', false)
    ctx.createKey('markdownPreviewLinkHintsVisible', false)
    // Both the bare `?` (synthetic / Playwright) and `shift+?` (real Chromium)
    // forms resolve to the help action.
    expect(KeybindingsRegistry.resolveKeybinding('?', ctx)).toBe(MarkdownPreviewHelpAction.ID)
    expect(KeybindingsRegistry.resolveKeybinding('shift+?', ctx)).toBe(MarkdownPreviewHelpAction.ID)
  })
})

// Editor-title buttons pass `{ groupId }`. In a split they must act on the
// group whose title bar was clicked, not whichever group is workbench-active —
// otherwise toggling preview/source or opening find silently hits another tab.
describe('Markdown reader commands resolve release notes and extension README inputs', () => {
  const disposables: IDisposable[] = []

  function makeController(): {
    controller: IMarkdownPreviewController
    calls: { openFind: number; toggleHelp: number }
  } {
    const calls = { openFind: 0, toggleHelp: 0 }
    const controller: IMarkdownPreviewController = {
      scrollToLine: () => {},
      scrollToAnchor: () => {},
      getTopVisibleLine: () => 1,
      isScrolledToBottom: () => false,
      focus: () => {},
      onDidScroll: new Emitter<void>().event,
      openFind: () => {
        calls.openFind += 1
      },
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      showLinkHints: () => {},
      hideLinkHints: () => {},
      toggleHelp: () => {
        calls.toggleHelp += 1
      },
    }
    return { controller, calls }
  }

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewRegistry._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  it('Find / Help reach a mounted release-notes reader through the active editor', async () => {
    const { groups, inst } = setup()
    const input = new ReleaseNotesInput([], '更新说明', 'all')
    groups.activeGroup.openEditor(input, { activate: true, pinned: true })
    const { controller, calls } = makeController()
    // Registered but not `getActive()`: mirrors a title-bar click moving focus out.
    MarkdownPreviewRegistry.register(input.resource, controller)

    await runCommand(inst, MarkdownPreviewFindAction, disposables)
    await runCommand(inst, MarkdownPreviewHelpAction, disposables)

    expect(calls.openFind).toBe(1)
    expect(calls.toggleHelp).toBe(1)
  })

  it('Find / Help reach a mounted extension README through the active editor', async () => {
    const { groups, inst } = setup()
    const input = new ExtensionEditorInput('universe-editor/markdown')
    groups.activeGroup.openEditor(input, { activate: true, pinned: true })
    const { controller, calls } = makeController()
    MarkdownPreviewRegistry.register(input.resource, controller)

    await runCommand(inst, MarkdownPreviewFindAction, disposables)
    await runCommand(inst, MarkdownPreviewHelpAction, disposables)

    expect(calls.openFind).toBe(1)
    expect(calls.toggleHelp).toBe(1)
  })
})

// Editor-title buttons pass `{ groupId }`. In a split they must act on the
// group whose title bar was clicked, not whichever group is workbench-active —
// otherwise toggling preview/source or opening find silently hits another tab.
describe('Markdown title actions follow the { groupId } of a non-active group', () => {
  const disposables: IDisposable[] = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    MarkdownPreviewRegistry._resetForTests()
    FileEditorRegistry._resetForTests()
  })

  function twoGroups() {
    const { groups, inst } = setup()
    const g1 = groups.activeGroup
    const sourceA = inst.createInstance(FileEditorInput, URI.file('/repo/a.md'))
    g1.openEditor(sourceA, { activate: true, pinned: true })
    const g2 = groups.addGroup(g1, GroupDirection.Right)
    const sourceB = inst.createInstance(FileEditorInput, URI.file('/repo/b.md'))
    g2.openEditor(sourceB, { activate: true, pinned: true })
    groups.activateGroup(g2)
    return { groups, inst, g1, g2, sourceA, sourceB }
  }

  it('Open Preview toggles the source tab in the named group', async () => {
    const { inst, g1, g2, sourceB } = twoGroups()

    await runCommand(inst, OpenMarkdownPreviewAction, disposables, { groupId: g1.id })

    expect(g1.activeEditor).toBeInstanceOf(MarkdownPreviewInput)
    expect((g1.activeEditor as MarkdownPreviewInput).sourceUri.toString()).toBe(
      URI.file('/repo/a.md').toString(),
    )
    expect(g2.activeEditor).toBe(sourceB)
    expect(g2.editors).toEqual([sourceB])
  })

  it('Open Source toggles the preview in the named group', async () => {
    const { inst, g1, g2, sourceB } = twoGroups()
    const uriA = URI.file('/repo/a.md')
    const preview = new MarkdownPreviewInput(uriA)
    g1.openEditor(preview, { activate: true, pinned: true })

    await runCommand(inst, OpenMarkdownSourceAction, disposables, { groupId: g1.id })

    expect(g1.activeEditor).toBeInstanceOf(FileEditorInput)
    expect(g1.activeEditor?.resource?.toString()).toBe(uriA.toString())
    expect(g2.activeEditor).toBe(sourceB)
  })

  it('Find opens on the named group preview even when another group is active', async () => {
    const { groups, inst, g1, g2 } = twoGroups()
    const uriA = URI.file('/repo/a.md')
    g1.openEditor(new MarkdownPreviewInput(uriA), { activate: true, pinned: true })
    groups.activateGroup(g2)

    let openFind = 0
    MarkdownPreviewRegistry.register(uriA, {
      scrollToLine: () => {},
      scrollToAnchor: () => {},
      getTopVisibleLine: () => 1,
      isScrolledToBottom: () => false,
      focus: () => {},
      onDidScroll: new Emitter<void>().event,
      openFind: () => {
        openFind += 1
      },
      closeFind: () => {},
      findNext: () => {},
      findPrev: () => {},
      showLinkHints: () => {},
      hideLinkHints: () => {},
      toggleHelp: () => {},
    })

    await runCommand(inst, MarkdownPreviewFindAction, disposables, { groupId: g1.id })

    expect(openFind).toBe(1)
  })
})
