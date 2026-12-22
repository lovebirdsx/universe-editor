/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Bridges Monaco's "open a resource other than the current model" hook (fired by
 *  Go to Definition / References peek "open" when the target is in another file)
 *  to the workbench editor service. Without this, cross-file F12 silently does
 *  nothing in a standalone Monaco editor.
 *
 *  We register directly on ICodeEditorService rather than via the higher-level
 *  `monaco.editor.registerEditorOpener`, because that wrapper always reports the
 *  *source* editor as the opened one. The references peek (ReferencesController)
 *  compares the returned editor against the source to decide its next move:
 *  same editor → keep the peek open and just re-preview; different editor → close
 *  the peek and follow the user to the target file. Reporting the source for a
 *  cross-file jump therefore wedges the peek open ("press Enter, content shows,
 *  but never jumps"). Returning the *real* target editor restores VSCode parity.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  DisposableStore,
  ICommandService,
  IEditorGroupsService,
  IEditorResolverService,
  IFileService,
  IHistoryService,
  IInstantiationService,
  IUriIdentityService,
  IWindowsService,
  URI,
  type IEditorGroup,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import {
  MonacoLoader,
  type ICodeEditorOpenInput,
  type monaco,
} from '../workbench/editor/monaco/MonacoLoader.js'
import { CancelledCodeEditorOpen } from '../workbench/editor/monaco/monacoErrorRouting.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import {
  findExistingFileEditor,
  toRevealRange,
  waitForFileEditor,
} from '../services/editor/revealEditorPosition.js'
import { isImageResource } from '../services/editor/imageFileTypes.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../services/windows/auxiliaryEditorWindowService.js'
import { parseGitGraphCommitTarget } from '../services/gitGraph/commitHashReference.js'
import {
  openExistingInputWithTarget,
  openUriWithTarget,
  type OpenTargetServices,
} from '../services/editor/openWithTarget.js'
import type { OpenTarget } from '../services/editor/openTarget.js'
import { getMountedEditorGroupId } from '../workbench/editor/monaco/editorKeybindingContext.js'
import {
  captureDiffJumpSource,
  toHistorySelection,
} from '../services/history/diffNavigationHistory.js'

interface OpenedFile {
  editor: FileEditorInput
  group: IEditorGroup
}

interface TargetOpenOutcome {
  readonly handled: boolean
  readonly opened?: OpenedFile
}

export class EditorOpenerContribution extends Disposable implements IWorkbenchContribution {
  constructor(
    @IEditorGroupsService private readonly _groupsService: IEditorGroupsService,
    @IInstantiationService private readonly _instantiation: IInstantiationService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IFileService private readonly _fileService: IFileService,
    @IWindowsService private readonly _windowsService: IWindowsService,
    @IEditorResolverService private readonly _editorResolver: IEditorResolverService,
    @IWindowFocusService private readonly _windowFocus: IWindowFocusService,
    @IAuxiliaryEditorWindowService private readonly _aux: IAuxiliaryEditorWindowService,
    @IHistoryService private readonly _history: IHistoryService,
    @ICommandService private readonly _commands: ICommandService,
  ) {
    super()
    void MonacoLoader.registerCodeEditorOpenHandler((input, source, sideBySide) =>
      this._open(input, source, sideBySide),
    ).then((disposable) => {
      if (this._store.isDisposed) disposable.dispose()
      else this._register(disposable)
    })
  }

  private async _open(
    input: ICodeEditorOpenInput,
    source: monaco.editor.ICodeEditor | null,
    sideBySide = false,
  ): Promise<monaco.editor.ICodeEditor | null> {
    const resource = input.resource
    const explicitTarget = input.options?.openTarget
    const openTarget: OpenTarget = explicitTarget ?? (sideBySide ? 'side' : 'default')
    // Same-model navigation: let monaco's default handler move the cursor inside
    // the source editor (and report it as the opened editor, so a same-file
    // reference keeps the peek open as VSCode does). An explicit destination does
    // want another editor view, even for the same file.
    if (openTarget === 'default' && source?.getModel()?.uri.toString() === resource.toString()) {
      return null
    }

    const selection = input.options?.selection
    const jump = selection && captureDiffJumpSource(source)
    const origin = jump?.origin
    const cancelOpen = (): null => {
      // A null handler result runs the standalone fallback against the source's
      // current model, which can already have switched to the destination.
      if (jump) throw new CancelledCodeEditorOpen()
      return null
    }
    const sourceGroup =
      (origin?.groupId !== undefined && this._groupsService.getGroup(origin.groupId)) ||
      this._sourceGroupOf(source) ||
      this._groupsService.activeGroup

    const target = URI.parse(resource.toString())
    const commitHash = parseGitGraphCommitTarget(target)
    if (commitHash !== undefined) {
      await this._commands.executeCommand('_workbench.openGitGraph', commitHash)
      return null
    }
    // A directory link target (e.g. a markdown `[dir](D:/foo)`) can't be shown as
    // an editor — open it in a new window. Text mode can't observe Alt through
    // monaco, so we always use a new window here (parity with a dropped folder).
    const directory = await this._isDirectory(target)
    if (
      jump &&
      (this._store.isDisposed ||
        this._groupsService.activeGroup !== sourceGroup ||
        !jump.isCurrent(sourceGroup))
    )
      return cancelOpen()
    if (directory) {
      await this._windowsService.openWindow(target)
      return null
    }

    // An image link target (a markdown `[pic](./a.png)` documentLink) must route
    // through the editor resolver so it opens in the image preview — opening it as
    // a text FileEditorInput would show the binary as garbled text. There is no
    // text cursor to place, so report no monaco editor.
    if (isImageResource(target)) {
      if (openTarget === 'default') void this._editorResolver.openEditor(target, { pinned: true })
      else await this._openAtTarget(target, openTarget, sourceGroup)
      return null
    }

    const open = async (): Promise<TargetOpenOutcome> => {
      if (openTarget !== 'default') return this._openAtTarget(target, openTarget, sourceGroup)
      return { handled: true, opened: this._revealExistingOrOpen(target) }
    }
    let outcome = await (origin ? this._history.openJumpTarget(target, open) : open())
    if (!outcome.opened) {
      if (origin) return cancelOpen()
      if (outcome.handled) return null
      outcome = { handled: true, opened: this._revealExistingOrOpen(target) }
    }
    const opened = outcome.opened
    if (!opened) return null
    // Owned wait: a target opened into a group that never mounts must not keep
    // the registry/input subscriptions alive past this contribution's lifetime.
    const editor = origin
      ? await this._waitForJumpTarget(opened)
      : await waitForFileEditor(opened.editor, this._store, opened.group.id)
    if (!editor) return cancelOpen()
    if (
      origin &&
      (this._store.isDisposed ||
        this._groupsService.activeGroup !== opened.group ||
        opened.group.activeEditor !== opened.editor ||
        FileEditorRegistry.get(opened.editor, opened.group.id) !== editor ||
        !editor.getModel() ||
        editor.getModel() !== opened.editor.peekModel())
    )
      return cancelOpen()

    applySelection(editor, selection)
    editor.focus()
    if (origin && selection) {
      const revealed = editor.getSelection() ?? editor.getPosition()
      if (!revealed) return editor
      this._history.recordJump(origin, {
        resource: opened.editor.resource,
        editorId: opened.editor.id,
        groupId: opened.group.id,
        typeId: opened.editor.typeId,
        selection: toHistorySelection(revealed),
      })
    }
    return editor
  }

  private async _waitForJumpTarget({ group, editor }: OpenedFile) {
    if (this._store.isDisposed) return undefined
    const request = this._register(new DisposableStore())
    const cancelIfInactive = () => {
      if (this._groupsService.activeGroup !== group || group.activeEditor !== editor) {
        request.dispose()
      }
    }
    try {
      request.add(group.onDidActiveEditorChange(cancelIfInactive))
      request.add(this._groupsService.onDidActiveGroupChange(cancelIfInactive))
      request.add(
        this._groupsService.onDidRemoveGroup((removed) => {
          if (removed === group) request.dispose()
        }),
      )
      cancelIfInactive()
      return await waitForFileEditor(editor, request, group.id)
    } finally {
      this._store.delete(request)
    }
  }

  /** Opens through the shared target helpers; a locked side group can route the
   *  actual mount to another group. Reuses an existing input as a copy when needed. */
  private async _openAtTarget(
    uri: URI,
    target: OpenTarget,
    sourceGroup: IEditorGroup,
  ): Promise<TargetOpenOutcome> {
    const services: OpenTargetServices = {
      groups: this._groupsService,
      aux: this._aux,
      inst: this._instantiation,
      uriIdentity: this._uriIdentity,
      resolver: this._editorResolver,
    }
    const existing = findExistingFileEditor(this._groupsService, this._uriIdentity, uri)
    const result = existing
      ? await openExistingInputWithTarget(services, existing.editor, existing.group, target, {
          pinned: true,
          sourceGroup,
        })
      : await openUriWithTarget(services, uri, target, { pinned: true, sourceGroup })
    if (!result.handled) return { handled: false }
    return result.editor instanceof FileEditorInput && result.group
      ? { handled: true, opened: { group: result.group, editor: result.editor } }
      : { handled: true }
  }

  private _sourceGroupOf(editor: monaco.editor.ICodeEditor | null): IEditorGroup | undefined {
    if (!editor) return undefined
    const groupId = getMountedEditorGroupId(editor)
    return groupId === undefined ? undefined : this._groupsService.getGroup(groupId)
  }

  private async _isDirectory(uri: URI): Promise<boolean> {
    try {
      return (await this._fileService.stat(uri)).isDirectory
    } catch {
      return false
    }
  }

  /** Activate the file if it's already open in some group; otherwise open it. */
  private _revealExistingOrOpen(uri: URI): OpenedFile {
    const existing = findExistingFileEditor(this._groupsService, this._uriIdentity, uri)
    if (existing) {
      existing.group.setActive(existing.editor)
      this._groupsService.activateGroup(existing.group)
      this._windowFocus.focusGroup(existing.group)
      return existing
    }
    const input = this._instantiation.createInstance(FileEditorInput, uri)
    const target = this._groupsService.activeGroupForOpen
    target.openEditor(input, { activate: true, pinned: true })
    if (target !== this._groupsService.openTargetGroup) this._groupsService.activateGroup(target)
    this._windowFocus.focusGroup(target)
    return { editor: input, group: target }
  }
}

function applySelection(
  editor: monaco.editor.IStandaloneCodeEditor,
  selection: monaco.IRange | monaco.IPosition | undefined,
): void {
  if (!selection) return
  if ('startLineNumber' in selection) {
    const range = toRevealRange(selection)
    editor.setSelection(range)
    editor.revealRangeInCenterIfOutsideViewport(range)
  } else {
    editor.setPosition(selection)
    editor.revealPositionInCenterIfOutsideViewport(selection)
  }
}
