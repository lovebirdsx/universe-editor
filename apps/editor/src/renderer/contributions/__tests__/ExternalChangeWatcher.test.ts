/*---------------------------------------------------------------------------------------------
 *  Tests for ExternalChangeWatcher contribution — verifies that watcher events
 *  reach matching FileEditorInputs and that mismatches / non-file inputs are
 *  ignored.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  Emitter,
  type EditorInput,
  type IDialogService,
  type IDisposable,
  type IEditorGroup,
  type IEditorGroupModelChangeEvent,
  type IEditorGroupsService as IEditorGroupsServiceType,
  type IFileChangeEvent,
  type IFileService as IFileServiceType,
  type IFileWatcherService as IFileWatcherServiceType,
  type ILoggerService as ILoggerServiceType,
  type INotificationService as INotificationServiceType,
  type IUserDataFileChange,
  type IUserDataFilesService,
  LogLevel,
  NullLogger,
  URI,
  UriIdentityService,
  type UriComponents,
  type UserDataFile,
} from '@universe-editor/platform'
import type { IOutOfWorkspaceWatchService } from '../../services/files/outOfWorkspaceWatchService.js'
import { MAX_EXTERNAL_RELOAD_BYTES } from '../../services/files/externalReload.js'

// Stub the model registry so a test can inject a live editor buffer for a URI.
// Default: no live model (peek → undefined), so diff refresh reads disk as before.
const liveModels = new Map<
  string,
  { getValue: () => string; setValue?: (v: string) => void; isDisposed: () => boolean }
>()
const markCleanCalls: unknown[] = []
vi.mock('../../workbench/editor/monaco/MonacoModelRegistry.js', () => ({
  MonacoModelRegistry: {
    peek: (uri: { toString: () => string }) => liveModels.get(uri.toString()),
    onDidMarkModelClean: () => ({ dispose() {} }),
    markModelClean(model: unknown) {
      markCleanCalls.push(model)
    },
  },
}))

import { ExternalChangeWatcher } from '../ExternalChangeWatcher.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { UntitledEditorInput } from '../../services/editor/UntitledEditorInput.js'
import { MarkdownPreviewInput } from '../../services/editor/MarkdownPreviewInput.js'
import {
  _resetRenameIntentsForTests,
  beginRenameIntent,
} from '../../services/explorer/renameIntent.js'

const fileServiceStub = {} as IFileServiceType

class FakeWatcher implements IFileWatcherServiceType {
  declare readonly _serviceBrand: undefined
  private readonly _emitter = new Emitter<readonly IFileChangeEvent[]>()
  readonly onDidChangeFiles = this._emitter.event
  readonly onDidRestart = new Emitter<void>().event
  readonly outOfWorkspaceCalls: UriComponents[][] = []
  async watch(_folder: UriComponents): Promise<void> {}
  async setExcludes(): Promise<void> {}
  async unwatch(): Promise<void> {}
  async watchOutOfWorkspace(uris: readonly UriComponents[]): Promise<void> {
    this.outOfWorkspaceCalls.push([...uris])
  }
  async addOutOfWorkspaceFolder(): Promise<void> {}
  async removeOutOfWorkspaceFolder(): Promise<void> {}
  async clearOutOfWorkspaceFolders(): Promise<void> {}
  fire(events: readonly IFileChangeEvent[]): void {
    this._emitter.fire(events)
  }
}

/** Routes the aggregating watch service back to FakeWatcher for assertions. */
function makeOutOfWorkspaceWatch(watcher: FakeWatcher): IOutOfWorkspaceWatchService {
  return {
    _serviceBrand: undefined,
    watch(uris: readonly URI[]): IDisposable {
      void watcher.watchOutOfWorkspace(uris as unknown as UriComponents[])
      return { dispose() {} }
    },
  } as IOutOfWorkspaceWatchService
}

/**
 * Fake user-data service. `uris` maps a UserDataFile to its backing URI so the
 * watcher can resolve change events to an open editor's resource.
 */
class FakeUserData implements IUserDataFilesService {
  declare readonly _serviceBrand: undefined
  private readonly _emitter = new Emitter<IUserDataFileChange>()
  readonly onDidChangeFile = this._emitter.event
  private readonly _uris = new Map<UserDataFile, URI>()
  constructor(uris?: Iterable<[UserDataFile, URI]>) {
    for (const [f, u] of uris ?? []) this._uris.set(f, u)
  }
  async read(): Promise<string> {
    return ''
  }
  async write(): Promise<void> {}
  async setValue(): Promise<boolean> {
    return true
  }
  async getFileUri(file: UserDataFile): Promise<URI | null> {
    return this._uris.get(file) ?? null
  }
  fire(file: UserDataFile, source: 'self' | 'external' = 'external'): void {
    this._emitter.fire({ file, source })
  }
}

function makeGroups(editors: EditorInput[]): IEditorGroupsServiceType & {
  closed: EditorInput[]
  group: IEditorGroup
  openEditor(editor: EditorInput): void
  closeEditorInGroup(editor: EditorInput): void
} {
  const closed: EditorInput[] = []
  const modelEmitter = new Emitter<IEditorGroupModelChangeEvent>()
  const addGroupEmitter = new Emitter<IEditorGroup>()
  const removeGroupEmitter = new Emitter<IEditorGroup>()
  const group = {
    id: 1,
    editors,
    onDidChangeModel: modelEmitter.event,
    closeEditor(editor: EditorInput) {
      closed.push(editor)
      const index = editors.indexOf(editor)
      if (index >= 0) editors.splice(index, 1)
      return true
    },
  } as unknown as IEditorGroup
  return {
    groups: [group],
    closed,
    group,
    onDidAddGroup: addGroupEmitter.event,
    onDidRemoveGroup: removeGroupEmitter.event,
    openEditor(editor: EditorInput) {
      editors.push(editor)
      modelEmitter.fire({ kind: 'open', editor })
    },
    closeEditorInGroup(editor: EditorInput) {
      const index = editors.indexOf(editor)
      if (index >= 0) editors.splice(index, 1)
      modelEmitter.fire({ kind: 'close', editor })
    },
  } as unknown as IEditorGroupsServiceType & {
    closed: EditorInput[]
    group: IEditorGroup
    openEditor(editor: EditorInput): void
    closeEditorInGroup(editor: EditorInput): void
  }
}

function makeDialog(): IDialogService {
  return {
    _serviceBrand: undefined,
    async confirm() {
      return { confirmed: false }
    },
    async prompt() {
      return null
    },
    async showMessageBox() {
      return { response: 0 }
    },
  } as unknown as IDialogService
}

function makeLoggerService(): ILoggerServiceType {
  return {
    _serviceBrand: undefined,
    createLogger: () => new NullLogger(),
    setLevel: () => {},
    getLevel: () => LogLevel.Info,
  }
}

function makeNotifications(): INotificationServiceType & { messages: string[] } {
  const messages: string[] = []
  const fake = {
    _serviceBrand: undefined,
    messages,
    notify(opts: { message: string }) {
      messages.push(opts.message)
      return {
        id: 'n',
        dispose() {},
        progress: { report() {}, done() {} },
        updateMessage() {},
        updateSeverity() {},
      }
    },
  }
  return fake as unknown as INotificationServiceType & { messages: string[] }
}

// Real identity service on a case-sensitive platform so the existing `/ws/...`
// test URIs compare exactly. A dedicated test below exercises win32 drive-letter
// folding, which is the bug this service fixed in the watcher.
function makeUriIdentity(platform: 'linux' | 'win32' = 'linux'): UriIdentityService {
  return new UriIdentityService(platform)
}

/**
 * Fake file service. `existing` lists URIs whose `stat` succeeds (file present);
 * any other path throws (file gone). `contents` backs `readFileText`, `size` is what
 * every `stat` reports — the reload ceiling is decided on it, the read count is what
 * proves a path stayed off disk.
 */
function makeFileService(opts?: {
  existing?: Iterable<URI>
  contents?: Iterable<[URI, string]>
  size?: number
}): IFileServiceType & { reads: number } {
  const existing = new Set<string>()
  for (const u of opts?.existing ?? []) existing.add(u.toString())
  const contents = new Map<string, string>()
  for (const [u, text] of opts?.contents ?? []) contents.set(u.toString(), text)
  const fake = {
    _serviceBrand: undefined,
    reads: 0,
    async stat(resource: URI) {
      if (!existing.has(resource.toString())) throw new Error('ENOENT')
      return { resource, isFile: true, isDirectory: false, size: opts?.size ?? 0, mtime: 1 }
    },
    async readFileText(resource: URI) {
      fake.reads++
      return contents.get(resource.toString()) ?? ''
    },
  }
  return fake as unknown as IFileServiceType & { reads: number }
}

function makeFileInput(
  uri: URI,
  check?: (force: boolean) => Promise<string>,
): FileEditorInput & { checks: number[]; forces: boolean[] } {
  const checks: number[] = []
  const forces: boolean[] = []
  const fake = Object.create(FileEditorInput.prototype) as FileEditorInput & {
    checks: number[]
    forces: boolean[]
  }
  Object.defineProperty(fake, 'resource', { get: () => uri })
  Object.defineProperty(fake, 'typeId', { get: () => 'file' })
  Object.defineProperty(fake, 'onDidChangeDirty', { value: () => ({ dispose: () => {} }) })
  fake.checks = checks
  fake.forces = forces
  ;(
    fake as { checkExternalChange: (d: IDialogService, force?: boolean) => Promise<string> }
  ).checkExternalChange = async (_dialog: IDialogService, force = false) => {
    checks.push(Date.now())
    forces.push(force)
    return check ? await check(force) : 'unchanged'
  }
  return fake
}

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0))
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: (() => void) | undefined
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve: () => resolve?.() }
}

function makeWatcher(
  watcher: FakeWatcher,
  groups: IEditorGroupsServiceType,
  files: IFileServiceType,
  userData?: IUserDataFilesService,
): { contribution: ExternalChangeWatcher } {
  const contribution = new ExternalChangeWatcher(
    watcher,
    makeOutOfWorkspaceWatch(watcher),
    groups,
    makeDialog(),
    files,
    makeLoggerService(),
    userData ?? new FakeUserData(),
    makeUriIdentity(),
    makeNotifications(),
  )
  return { contribution }
}

describe('ExternalChangeWatcher', () => {
  it('invokes checkExternalChange on matching FileEditorInputs only', async () => {
    const uriA = URI.file('/ws/a.txt')
    const uriB = URI.file('/ws/b.txt')
    const inputA = makeFileInput(uriA) as FileEditorInput & { checks: number[] }
    const inputB = makeFileInput(uriB) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([inputA, inputB])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uriA }])
    await flush()
    expect(inputA.checks).toHaveLength(1)
    expect(inputB.checks).toHaveLength(0)
  })

  // Regression (OOM): watching a huge, high-churn tree (e.g. a game engine
  // folder that constantly creates/deletes temp files) fires thousands of
  // change events per batch. The watcher must NOT issue a cross-process `stat`
  // for every deleted event — only for those that could affect an open editor.
  // Before the fix each deleted event cost one `_exists` stat, so a churning
  // engine dir piled up unbounded pending IPC + stacked _handle calls → the
  // renderer OOMed (observed: reason=oom in main.log with a 25k-line stat storm
  // in fileSystem.log).
  it('does not stat unrelated deleted events (no matching editor open)', async () => {
    const openUri = URI.file('/ws/open.txt')
    const input = makeFileInput(openUri)
    const groups = makeGroups([input])
    const watcher = new FakeWatcher()
    let statCalls = 0
    const fileService = {
      _serviceBrand: undefined,
      async stat(_resource: URI) {
        statCalls++
        throw new Error('ENOENT')
      },
      async readFileText() {
        return ''
      },
    } as unknown as IFileServiceType
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      fileService,
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    // 1000 temp files under an unrelated tree, each churning delete.
    const events: IFileChangeEvent[] = Array.from({ length: 1000 }, (_, i) => ({
      type: 'deleted',
      resource: URI.file(`/engine/tmp/t${i}.tmp`),
    }))
    watcher.fire(events)
    await flush()
    expect(statCalls).toBe(0)
    expect(groups.closed).toEqual([])
  })

  // Guard the flip side: a deleted event that IS at/under an open editor still
  // gets confirmed against disk (the atomic-rewrite → reload path relies on it).
  it('still stats a deleted event that matches an open editor', async () => {
    const openUri = URI.file('/ws/open.txt')
    const input = makeFileInput(openUri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([input])
    const watcher = new FakeWatcher()
    let statCalls = 0
    const fileService = {
      _serviceBrand: undefined,
      async stat(resource: URI) {
        statCalls++
        // Survives → treated as a content change (git checkout rewrite).
        return { resource, isFile: true, isDirectory: false, size: 0, mtime: 1 }
      },
      async readFileText() {
        return ''
      },
    } as unknown as IFileServiceType
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      fileService,
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([
      { type: 'deleted', resource: URI.file('/engine/tmp/x.tmp') },
      { type: 'deleted', resource: openUri },
    ])
    await flush()
    // Only the matching event is confirmed against disk, not the unrelated one.
    expect(statCalls).toBe(1)
    expect(input.checks).toHaveLength(1)
  })

  it('ignores untitled inputs and unrelated URIs', async () => {
    const uriFile = URI.file('/ws/file.txt')
    const fileInput = makeFileInput(uriFile) as FileEditorInput & { checks: number[] }
    const untitled = new UntitledEditorInput()
    const groups = makeGroups([fileInput, untitled])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: URI.file('/ws/other.txt') }])
    await flush()
    expect(fileInput.checks).toHaveLength(0)
  })

  it('closes matching FileEditorInputs when a file is deleted', async () => {
    const uri = URI.file('/ws/a.txt')
    const fileInput = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([fileInput])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'deleted', resource: uri }])
    await flush()
    expect(groups.closed).toEqual([fileInput])
    expect(fileInput.checks).toHaveLength(0)
  })

  it('does not close a tab whose deletion belongs to an in-flight rename', async () => {
    const uri = URI.file('/ws/a.txt')
    const fileInput = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([fileInput])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    const intent = beginRenameIntent(uri)
    try {
      watcher.fire([{ type: 'deleted', resource: uri }])
      await flush()
      expect(groups.closed).toEqual([])
    } finally {
      intent.dispose()
      _resetRenameIntentsForTests()
    }

    // Once the rename window is over, a genuine deletion closes as before.
    watcher.fire([{ type: 'deleted', resource: uri }])
    await flush()
    expect(groups.closed).toEqual([fileInput])
  })

  it('skips closing when any matching deletion belongs to the rename intent', async () => {
    const uri = URI.file('/ws/a.txt')
    const fileInput = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([fileInput])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    const intent = beginRenameIntent(uri)
    try {
      // The parent directory is reported first; it also "contains" the file.
      // Matching only the first candidate would miss the rename intent.
      watcher.fire([
        { type: 'deleted', resource: URI.file('/ws') },
        { type: 'deleted', resource: uri },
      ])
      await flush()
      expect(groups.closed).toEqual([])
    } finally {
      intent.dispose()
      _resetRenameIntentsForTests()
    }
  })

  it('reloads instead of closing when a "deleted" event hits a file still on disk', async () => {
    // `git checkout` rewrites the file, which the watcher may report as deleted.
    const uri = URI.file('/ws/a.txt')
    const fileInput = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([fileInput])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'deleted', resource: uri }])
    await flush()
    expect(groups.closed).toEqual([])
    expect(fileInput.checks).toHaveLength(1)
  })

  it('closes descendant file tabs when a directory is deleted', async () => {
    const inside = URI.file('/ws/folder/a.txt')
    const outside = URI.file('/ws/other.txt')
    const inputInside = makeFileInput(inside) as FileEditorInput & { checks: number[] }
    const inputOutside = makeFileInput(outside) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([inputInside, inputOutside])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'deleted', resource: URI.file('/ws/folder') }])
    await flush()
    expect(groups.closed).toEqual([inputInside])
    expect(groups.group.editors).toEqual([inputOutside])
  })

  it('refreshes the working-tree side of an open diff editor on change', async () => {
    const uri = URI.file('/ws/a.txt')
    const diff = new DiffEditorInput(
      uri,
      'head',
      'old-working',
      undefined,
      undefined,
      true,
      fileServiceStub,
    )
    const groups = makeGroups([diff])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri], contents: [[uri, 'head']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uri }])
    await flush()
    // Discard reverts working tree to HEAD → modified side now equals original.
    expect(diff.modifiedContent).toBe('head')
    expect(diff.originalContent).toBe('head')
  })

  it('reconciles a clean editable diff from disk and marks its shared model clean', async () => {
    const uri = URI.file('/ws/a.txt')
    const diff = new DiffEditorInput(
      uri,
      'head',
      'old-working',
      undefined,
      undefined,
      true,
      fileServiceStub,
    )
    const groups = makeGroups([diff])
    let modelValue = 'old-working'
    const model = {
      getValue: () => modelValue,
      setValue: (v: string) => {
        modelValue = v
      },
      isDisposed: () => false,
    }
    liveModels.set(uri.toString(), model)
    markCleanCalls.length = 0
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri], contents: [[uri, 'head']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uri }])
    await flush()
    // Clean buffer reconciles to disk via a minimal edit and is marked clean.
    expect(modelValue).toBe('head')
    expect(diff.modifiedContent).toBe('head')
    expect(markCleanCalls).toContain(model)
    liveModels.delete(uri.toString())
  })

  it('pushes the live editor buffer (not stale disk) into an open diff', async () => {
    // The file is open with unsaved edits (live model = 'live-edit') AND diffed.
    // A stale/late fs event must not overwrite the diff's modified side from disk
    // — the live buffer, mirrored by DiffLiveContentSyncContribution, is truth.
    const uri = URI.file('/ws/a.txt')
    const diff = new DiffEditorInput(
      uri,
      'head',
      'live-edit',
      undefined,
      undefined,
      true,
      fileServiceStub,
    )
    diff.setDirty(true)
    const groups = makeGroups([diff])
    liveModels.set(uri.toString(), { getValue: () => 'live-edit', isDisposed: () => false })
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri], contents: [[uri, 'disk-stale']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uri }])
    await flush()
    expect(diff.modifiedContent).toBe('live-edit')
    liveModels.delete(uri.toString())
  })

  // Regression (git graph): a snapshot diff (commit-to-commit) is a frozen
  // comparison — a working-tree change must NOT rewrite its right side, or the
  // commit diff silently morphs into "latest file vs parent commit".
  it('does not refresh a snapshot diff (liveModified=false) on change', async () => {
    const uri = URI.file('/ws/a.txt')
    const diff = new DiffEditorInput(
      uri,
      'parent-blob',
      'commit-blob',
      undefined,
      undefined,
      false,
      fileServiceStub,
    )
    const groups = makeGroups([diff])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri], contents: [[uri, 'disk-new']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uri }])
    await flush()
    expect(diff.modifiedContent).toBe('commit-blob')
    expect(diff.originalContent).toBe('parent-blob')
  })

  // Regression (OOM): the three reconcile paths below read a whole file with no stat
  // and no mtime short-circuit, and each is re-entered once per watcher batch as long
  // as the file keeps changing. A file being rewritten every second therefore cost a
  // whole-file read plus its multi-MB wire frame every second, which is how the
  // renderer heap died. All three now share the same ceiling as checkExternalChange.
  describe('reload ceiling', () => {
    const huge = MAX_EXTERNAL_RELOAD_BYTES + 1

    function watchWith(
      groups: ReturnType<typeof makeGroups>,
      files: IFileServiceType & { reads: number },
      notifications?: INotificationServiceType,
    ): FakeWatcher {
      const watcher = new FakeWatcher()
      new ExternalChangeWatcher(
        watcher,
        makeOutOfWorkspaceWatch(watcher),
        groups,
        makeDialog(),
        files,
        makeLoggerService(),
        new FakeUserData(),
        makeUriIdentity(),
        notifications ?? makeNotifications(),
      )
      return watcher
    }

    it('does not read a link-reached preview source over the ceiling', async () => {
      const sourceUri = URI.file('/ws/big.md')
      liveModels.set(sourceUri.toString(), {
        getValue: () => '# old',
        setValue: () => {},
        isDisposed: () => false,
      })
      const preview = new MarkdownPreviewInput(sourceUri)
      const files = makeFileService({
        existing: [sourceUri],
        contents: [[sourceUri, '# new']],
        size: huge,
      })
      const watcher = watchWith(makeGroups([preview]), files)

      watcher.fire([{ type: 'modified', resource: sourceUri }])
      await flush()
      expect(files.reads).toBe(0)
      liveModels.delete(sourceUri.toString())
    })

    it('does not read a live diff over the ceiling', async () => {
      const uri = URI.file('/ws/big.txt')
      const diff = new DiffEditorInput(
        uri,
        'head',
        'old-working',
        undefined,
        undefined,
        true,
        fileServiceStub,
      )
      const files = makeFileService({
        existing: [uri],
        contents: [[uri, 'disk-new']],
        size: huge,
      })
      const watcher = watchWith(makeGroups([diff]), files)

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(files.reads).toBe(0)
      expect(diff.modifiedContent).toBe('old-working')
    })

    it('does not read a cross-file live diff over the ceiling', async () => {
      const uri = URI.file('/ws/big-a.txt')
      const other = URI.file('/ws/big-b.txt')
      const diff = new DiffEditorInput(uri, 'head', 'work', other, undefined, true, fileServiceStub)
      const files = makeFileService({
        existing: [uri],
        contents: [[uri, 'disk-new']],
        size: huge,
      })
      const watcher = watchWith(makeGroups([diff]), files)

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(files.reads).toBe(0)
      expect(diff.modifiedContent).toBe('work')
    })

    it('tells the user once that a file is too large to keep reloading', async () => {
      const uri = URI.file('/ws/big.txt')
      const diff = new DiffEditorInput(
        uri,
        'head',
        'old-working',
        undefined,
        undefined,
        true,
        fileServiceStub,
      )
      const files = makeFileService({ existing: [uri], contents: [[uri, 'disk-new']], size: huge })
      const notifications = makeNotifications()
      const watcher = watchWith(makeGroups([diff]), files, notifications)

      // Twice: the second batch finds the same file, and a toast per batch would be
      // one toast per second for as long as the file keeps being written.
      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()

      expect(notifications.messages).toHaveLength(1)
      expect(notifications.messages[0]).toContain('big.txt')
    })

    it('does not notify for a file under the ceiling', async () => {
      const uri = URI.file('/ws/small.txt')
      const diff = new DiffEditorInput(
        uri,
        'head',
        'old-working',
        undefined,
        undefined,
        true,
        fileServiceStub,
      )
      const files = makeFileService({ existing: [uri], contents: [[uri, 'disk-new']] })
      const notifications = makeNotifications()
      const watcher = watchWith(makeGroups([diff]), files, notifications)

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(files.reads).toBe(1)
      expect(notifications.messages).toHaveLength(0)
    })
  })

  it('reloads an open editor when its user-data file changes', async () => {
    // aiSettings.json lives outside the workspace, so only the userData service
    // reports its change — the parcel watcher never sees it.
    const aiSettings = 'aiSettings' as UserDataFile
    const uri = URI.file('/config/aiSettings.json')
    const other = URI.file('/config/settings.json')
    const input = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const otherInput = makeFileInput(other) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([input, otherInput])
    const userData = new FakeUserData([[aiSettings, uri]])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri] }),
      makeLoggerService(),
      userData,
      makeUriIdentity(),
      makeNotifications(),
    )

    userData.fire(aiSettings)
    await flush()
    expect(input.checks).toHaveLength(1)
    expect(otherInput.checks).toHaveLength(0)
  })

  it('refreshes on self-writes too (settings written by the app)', async () => {
    const settings = 'settings' as UserDataFile
    const uri = URI.file('/config/settings.json')
    const input = makeFileInput(uri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([input])
    const userData = new FakeUserData([[settings, uri]])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [uri] }),
      makeLoggerService(),
      userData,
      makeUriIdentity(),
      makeNotifications(),
    )

    userData.fire(settings, 'self')
    await flush()
    expect(input.checks).toHaveLength(1)
  })

  it('initializes watchOutOfWorkspace with URIs of all open FileEditorInputs', async () => {
    const uri = URI.file('/ws/a.txt')
    const input = makeFileInput(uri)
    const groups = makeGroups([input])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    await flush()
    expect(watcher.outOfWorkspaceCalls.length).toBeGreaterThan(0)
    const lastCall = watcher.outOfWorkspaceCalls.at(-1)!
    const uriStrings = lastCall.map((u) =>
      URI.revive(u as Parameters<typeof URI.revive>[0])?.toString(),
    )
    expect(uriStrings).toContain(uri.toString())
  })

  it('updates watchOutOfWorkspace when an editor is opened', async () => {
    const groups = makeGroups([])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    const uri = URI.file('/ws/new.txt')
    const input = makeFileInput(uri)
    groups.openEditor(input)
    await flush()

    const lastCall = watcher.outOfWorkspaceCalls.at(-1)!
    const uriStrings = lastCall.map((u) =>
      URI.revive(u as Parameters<typeof URI.revive>[0])?.toString(),
    )
    expect(uriStrings).toContain(uri.toString())
  })

  it('updates watchOutOfWorkspace when an editor is closed', async () => {
    const uri = URI.file('/ws/a.txt')
    const input = makeFileInput(uri)
    const groups = makeGroups([input])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    groups.closeEditorInGroup(input)
    await flush()

    const lastCall = watcher.outOfWorkspaceCalls.at(-1)!
    const uriStrings = lastCall.map((u) =>
      URI.revive(u as Parameters<typeof URI.revive>[0])?.toString(),
    )
    expect(uriStrings).not.toContain(uri.toString())
  })

  // Regression: on win32 the parcel watcher reports a lower-cased drive letter
  // (file:///c:/…) while the open editor's URI keeps the upper-cased one
  // (file:///C:/…). A raw `.toString()` compare misses the match; the identity
  // service folds the drive so the editor still reloads.
  it('matches a FileEditorInput despite a win32 drive-letter case mismatch', async () => {
    const editorUri = URI.file('C:/ws/a.txt')
    const eventUri = URI.file('c:/ws/a.txt')
    const input = makeFileInput(editorUri) as FileEditorInput & { checks: number[] }
    const groups = makeGroups([input])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity('win32'),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: eventUri }])
    await flush()
    expect(input.checks).toHaveLength(1)
  })

  // A link-reached preview (no source FileEditorInput) renders a model it
  // acquired itself; nothing else pulls external disk edits in. The watcher must
  // reconcile that model directly so its onDidChangeContent fires and the preview
  // re-renders. Drive-letter folding also applies here.
  it('reconciles a link-reached preview model from disk on external change', async () => {
    const sourceUri = URI.file('C:/ws/note.md')
    const eventUri = URI.file('c:/ws/note.md')
    let modelValue = '# old'
    liveModels.set(sourceUri.toString(), {
      getValue: () => modelValue,
      setValue: (v: string) => {
        modelValue = v
      },
      isDisposed: () => false,
    })
    const preview = new MarkdownPreviewInput(sourceUri)
    const groups = makeGroups([preview])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [sourceUri], contents: [[sourceUri, '# new']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity('win32'),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: eventUri }])
    await flush()
    expect(modelValue).toBe('# new')
    liveModels.delete(sourceUri.toString())
  })

  // A toggle-mode preview holds the detached source FileEditorInput (its model is
  // shared with the preview). The watcher must delegate to that source's
  // dirty-aware checkExternalChange rather than blindly overwrite the model.
  it('delegates a toggle-mode preview to its held source input', async () => {
    const sourceUri = URI.file('/ws/note.md')
    const source = makeFileInput(sourceUri) as FileEditorInput & { checks: number[] }
    const preview = new MarkdownPreviewInput(source)
    const groups = makeGroups([preview])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService({ existing: [sourceUri], contents: [[sourceUri, '# new']] }),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: sourceUri }])
    await flush()
    expect(source.checks).toHaveLength(1)
  })

  // Regression (flaky e2e pageerror "Model is disposed!"): the fs event handler
  // is fire-and-forget, so `await readFileText` opens a window in which the user
  // can close the tab and release the shared buffer. The model reference peeked
  // before the await must be re-checked after it — touching a disposed model
  // throws, and in the renderer that surfaces as an uncaught error.
  it('does not touch a diff model disposed during the disk read', async () => {
    const uri = URI.file('/ws/a.txt')
    const diff = new DiffEditorInput(
      uri,
      'head',
      'old-working',
      undefined,
      undefined,
      true,
      fileServiceStub,
    )
    const groups = makeGroups([diff])
    let disposed = false
    let touchesAfterDispose = 0
    const model = {
      getValue: () => {
        // Mirrors monaco: reading a disposed model throws BugIndicatingError.
        if (disposed) {
          touchesAfterDispose++
          throw new Error('Model is disposed!')
        }
        return 'old-working'
      },
      setValue: () => {
        if (disposed) touchesAfterDispose++
      },
      isDisposed: () => disposed,
    }
    liveModels.set(uri.toString(), model)
    markCleanCalls.length = 0
    const watcher = new FakeWatcher()
    const fileService = {
      _serviceBrand: undefined,
      async stat(resource: URI) {
        return { resource, isFile: true, isDirectory: false, size: 0, mtime: 1 }
      },
      async readFileText() {
        // The tab closes while the read is in flight.
        disposed = true
        return 'head'
      },
    } as unknown as IFileServiceType
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      fileService,
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: uri }])
    await flush()
    expect(touchesAfterDispose).toBe(0)
    expect(markCleanCalls).not.toContain(model)
    liveModels.delete(uri.toString())
  })

  it('does not touch a preview model disposed during the disk read', async () => {
    const sourceUri = URI.file('/ws/note.md')
    let disposed = false
    let touchesAfterDispose = 0
    liveModels.set(sourceUri.toString(), {
      getValue: () => {
        if (disposed) {
          touchesAfterDispose++
          throw new Error('Model is disposed!')
        }
        return '# old'
      },
      setValue: () => {
        if (disposed) touchesAfterDispose++
      },
      isDisposed: () => disposed,
    })
    const preview = new MarkdownPreviewInput(sourceUri)
    const groups = makeGroups([preview])
    const watcher = new FakeWatcher()
    const fileService = {
      _serviceBrand: undefined,
      async stat(resource: URI) {
        return { resource, isFile: true, isDirectory: false, size: 0, mtime: 1 }
      },
      async readFileText() {
        disposed = true
        return '# new'
      },
    } as unknown as IFileServiceType
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      fileService,
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    watcher.fire([{ type: 'modified', resource: sourceUri }])
    await flush()
    expect(touchesAfterDispose).toBe(0)
    liveModels.delete(sourceUri.toString())
  })

  // The preview's source must join the out-of-workspace watch set, or an
  // out-of-workspace pure preview never receives change events at all.
  it('watches a pure preview source out of workspace', async () => {
    const sourceUri = URI.file('/outside/note.md')
    const preview = new MarkdownPreviewInput(sourceUri)
    const groups = makeGroups([preview])
    const watcher = new FakeWatcher()
    new ExternalChangeWatcher(
      watcher,
      makeOutOfWorkspaceWatch(watcher),
      groups,
      makeDialog(),
      makeFileService(),
      makeLoggerService(),
      new FakeUserData(),
      makeUriIdentity(),
      makeNotifications(),
    )

    await flush()
    const lastCall = watcher.outOfWorkspaceCalls.at(-1)!
    const uriStrings = lastCall.map((u) =>
      URI.revive(u as Parameters<typeof URI.revive>[0])?.toString(),
    )
    expect(uriStrings).toContain(sourceUri.toString())
  })

  // 回归（OOM 的读侧）：每秒被重写的文件每秒都送来一批事件，而每趟对账要付一次整文件读盘及其
  // 传输帧。没有按资源的闸门时，慢读盘会让下一批再起一趟，10MB 日志的读盘就这样堆到堆耗尽。
  describe('per-resource single flight', () => {
    it('coalesces a burst of events for one file into one follow-up pass', async () => {
      const uri = URI.file('/ws/busy.txt')
      const gate = deferred()
      let passes = 0
      const input = makeFileInput(uri, async () => {
        passes++
        if (passes === 1) await gate.promise
        return 'unchanged'
      })
      const groups = makeGroups([input])
      const watcher = new FakeWatcher()
      makeWatcher(watcher, groups, makeFileService())

      for (let i = 0; i < 200; i++) watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      // One read in flight; the other 199 events are a flag, not 199 reads.
      expect(input.checks).toHaveLength(1)

      gate.resolve()
      await flush()
      // Exactly one follow-up, which reads the disk as it is now — the last
      // event is what the buffer ends up agreeing with.
      expect(input.checks).toHaveLength(2)
    })

    it('reconciles an unrelated file while another waits on its discard prompt', async () => {
      const uriA = URI.file('/ws/a.txt')
      const uriB = URI.file('/ws/b.txt')
      const never = new Promise<string>(() => {})
      const inputA = makeFileInput(uriA, () => never)
      const inputB = makeFileInput(uriB) as FileEditorInput & { checks: number[] }
      const groups = makeGroups([inputA, inputB])
      const watcher = new FakeWatcher()
      makeWatcher(watcher, groups, makeFileService())

      watcher.fire([
        { type: 'modified', resource: uriA },
        { type: 'modified', resource: uriB },
      ])
      await flush()
      // A's prompt can sit on screen for minutes; B must not be queued behind it.
      expect(inputA.checks).toHaveLength(1)
      expect(inputB.checks).toHaveLength(1)
    })

    it('merges a user-data force request into the pass already running', async () => {
      const settings = 'settings' as UserDataFile
      const uri = URI.file('/config/settings.json')
      const gate = deferred()
      let passes = 0
      const input = makeFileInput(uri, async () => {
        passes++
        if (passes === 1) await gate.promise
        return 'unchanged'
      })
      const groups = makeGroups([input])
      const userData = new FakeUserData([[settings, uri]])
      const watcher = new FakeWatcher()
      makeWatcher(watcher, groups, makeFileService({ existing: [uri] }), userData)

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(input.forces).toEqual([false])

      userData.fire(settings)
      await flush()
      expect(input.checks).toHaveLength(1)

      gate.resolve()
      await flush()
      // The queued pass inherited the force, so the self-write still reconciles
      // against content rather than the mtime it left unchanged.
      expect(input.forces).toEqual([false, true])
    })

    it('does not let a failed pass swallow the next event', async () => {
      const uri = URI.file('/ws/flaky.txt')
      let passes = 0
      const input = makeFileInput(uri, async () => {
        passes++
        if (passes === 1) throw new Error('disk unreadable')
        return 'unchanged'
      })
      const groups = makeGroups([input])
      const watcher = new FakeWatcher()
      makeWatcher(watcher, groups, makeFileService())

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(input.checks).toHaveLength(1)

      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      expect(input.checks).toHaveLength(2)
    })

    it('does not notify for a size check that finishes after disposal', async () => {
      const uri = URI.file('/ws/large.log')
      const gate = deferred()
      const input = makeFileInput(uri, async () => {
        await gate.promise
        return 'too-large'
      })
      const watcher = new FakeWatcher()
      const notifications = makeNotifications()
      const contribution = new ExternalChangeWatcher(
        watcher,
        makeOutOfWorkspaceWatch(watcher),
        makeGroups([input]),
        makeDialog(),
        makeFileService(),
        makeLoggerService(),
        new FakeUserData(),
        makeUriIdentity(),
        notifications,
      )
      watcher.fire([{ type: 'modified', resource: uri }])
      await flush()
      contribution.dispose()
      gate.resolve()
      await flush()
      expect(notifications.messages).toEqual([])
    })

    it('stops applying disk content once it has been disposed', async () => {
      const sourceUri = URI.file('/ws/note.md')
      let modelValue = '# old'
      liveModels.set(sourceUri.toString(), {
        getValue: () => modelValue,
        setValue: (v: string) => {
          modelValue = v
        },
        isDisposed: () => false,
      })
      const preview = new MarkdownPreviewInput(sourceUri)
      const groups = makeGroups([preview])
      const gate = deferred()
      const files = {
        _serviceBrand: undefined,
        async stat(resource: URI) {
          return { resource, isFile: true, isDirectory: false, size: 0, mtime: 1 }
        },
        async readFileText() {
          await gate.promise
          return '# new'
        },
      } as unknown as IFileServiceType
      const watcher = new FakeWatcher()
      const { contribution } = makeWatcher(watcher, groups, files)

      watcher.fire([{ type: 'modified', resource: sourceUri }])
      await flush()
      contribution.dispose()
      gate.resolve()
      await flush()
      expect(modelValue).toBe('# old')
      liveModels.delete(sourceUri.toString())
    })
  })
})
