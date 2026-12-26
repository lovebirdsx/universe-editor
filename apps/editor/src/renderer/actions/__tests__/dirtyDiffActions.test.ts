import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GroupDirection,
  ICommandService,
  IEditorGroupsService,
  InstantiationService,
  IUriIdentityService,
  IWorkspaceService,
  REMOTE_SCHEME,
  ServiceCollection,
  URI,
  UriIdentityService,
  runWithInvocationModifiers,
  type ICommandService as ICommandServiceType,
  type IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import { dirtyDiffCommandId } from '@universe-editor/extensions-common'
import {
  GoToNextChangeAction,
  GoToPreviousChangeAction,
  OpenChangesAction,
} from '../dirtyDiffActions.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { scmViewState } from '../../workbench/scm/scmViewState.js'
import {
  IScmDecorationsService,
  type IScmDecorationsService as IScmDecorationsServiceType,
} from '../../services/scm/ScmDecorationsService.js'
import {
  IScmService,
  type IScmService as IScmServiceType,
} from '../../services/extensions/ScmService.js'

const GET_HEAD = dirtyDiffCommandId('git', 'getHeadContent')
const GET_BASELINE = dirtyDiffCommandId('git', 'getBaselineContent')
const OPEN_CHANGE = dirtyDiffCommandId('git', 'openChange')
const BASELINE = { hash: 'b'.repeat(40), shortHash: 'bbbbbbb', subject: 'first commit' }

const scmDecorations = (hasChanges: boolean): IScmDecorationsServiceType => ({
  _serviceBrand: undefined,
  decorations: {
    get: () => ({ files: new Map(), folders: new Map() }),
    read: () => ({ files: new Map(), folders: new Map() }),
  } as never,
  getFile: () => (hasChanges ? { color: '#e2c08d', letter: 'M' } : undefined),
  getFolder: () => undefined,
  getSupplementary: () => undefined,
  hasChanges: () => hasChanges,
})

/** A minimal IScmService exposing one `git` provider rooted at `D:/repo`. */
const scmService = (): IScmServiceType =>
  ({
    _serviceBrand: undefined,
    sourceControls: {
      get: () => [{ id: 'git', rootUri: 'D:/repo', baseline: { get: () => undefined } }],
      read: () => [{ id: 'git', rootUri: 'D:/repo', baseline: { get: () => undefined } }],
    },
  }) as never

/** Same provider, but with an active baseline commit (per source-control model). */
const scmServiceWithBaseline = (
  baseline: typeof BASELINE | undefined = BASELINE,
): IScmServiceType => {
  const sc = { id: 'git', rootUri: 'D:/repo', baseline: { get: () => baseline } }
  return {
    _serviceBrand: undefined,
    sourceControls: { get: () => [sc], read: () => [sc] },
  } as never
}

/** Workspace stub; a `remote-ssh` folder makes the window a remote one. */
const workspaceOf = (folder: URI): IWorkspaceServiceType =>
  ({ current: { folder } }) as unknown as IWorkspaceServiceType

const localWorkspace = (): IWorkspaceServiceType => workspaceOf(URI.file('D:/repo'))

async function runActionWithServices(
  services: ServiceCollection,
  ...args: unknown[]
): Promise<void> {
  services.set(IUriIdentityService, new UriIdentityService('win32'))
  const instantiationService = new InstantiationService(services)
  try {
    await instantiationService.invokeFunction((accessor) =>
      new OpenChangesAction().run(accessor, ...args),
    )
  } finally {
    instantiationService.dispose()
  }
}

afterEach(() => {
  FileEditorRegistry._resetForTests()
  DiffEditorRegistry._resetForTests()
  scmViewState.setSelectedRepo(undefined)
})

describe('goToChange — diff editors', () => {
  function openDiff() {
    const groups = new EditorGroupsService()
    const instantiationService = new InstantiationService(
      new ServiceCollection([IEditorGroupsService, groups]),
    )
    const resource = URI.file('D:/repo/file.ts')
    const input = instantiationService.createInstance(
      DiffEditorInput,
      resource,
      'before',
      'after',
      undefined,
      resource,
      false,
    )
    groups.activeGroup.openEditor(input)
    const calls: string[] = []
    DiffEditorRegistry.register(
      input,
      { goToDiff: (target: string) => calls.push(target) } as never,
      groups.activeGroup.id,
    )
    return { instantiationService, calls }
  }

  it('navigates diff hunks for next / previous change', () => {
    const { instantiationService, calls } = openDiff()

    instantiationService.invokeFunction((accessor) => new GoToNextChangeAction().run(accessor))
    instantiationService.invokeFunction((accessor) => new GoToPreviousChangeAction().run(accessor))

    expect(calls).toEqual(['next', 'previous'])
  })
})

describe('OpenChangesAction', () => {
  it('registers the public command id with the shift+alt+y keybinding', () => {
    const action = new OpenChangesAction()
    expect(OpenChangesAction.ID).toBe('workbench.action.scm.openChanges')
    expect(action.desc).toMatchObject({
      id: 'workbench.action.scm.openChanges',
      keybinding: { primary: 'shift+alt+y', when: '!isInDiffEditor' },
      f1: true,
    })
  })

  it('opens a diff using the active Monaco model content', async () => {
    const groups = new EditorGroupsService()
    const input = new FileEditorInput(URI.file('D:/repo/file.ts'), {} as never)
    groups.activeGroup.openEditor(input)

    FileEditorRegistry.register(
      input,
      { getModel: () => ({ getValue: () => 'unsaved buffer\n' }) } as never,
      groups.activeGroup.id,
    )

    let payload: unknown
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_HEAD) return 'head content\n'
        if (id === '_workbench.openDiff') {
          payload = args[0]
          return undefined
        }
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, input.resource.fsPath)
    expect(payload).toMatchObject({
      original: 'head content\n',
      modified: 'unsaved buffer\n',
      originalUri: input.resource.toString(),
    })
  })

  it('does nothing when the file has no HEAD content and no SCM change', async () => {
    const groups = new EditorGroupsService()
    const input = new FileEditorInput(URI.file('D:/repo/clean.ts'), {} as never)
    groups.activeGroup.openEditor(input)

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string) =>
        id === GET_HEAD ? null : undefined,
      ) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(false)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    expect(commandService.executeCommand).toHaveBeenCalledTimes(1)
  })

  it('hands a changed file with no baseline back to the provider', async () => {
    // `getHeadContent` returns null both for "no baseline" and "fetching it
    // failed"; only the provider can tell those apart, so an empty left side
    // must not be invented here.
    const groups = new EditorGroupsService()
    const resource = URI.file('D:/repo/added.ts')
    const input = new FileEditorInput(resource, {} as never)
    groups.activeGroup.openEditor(input)

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, resource.fsPath)
    expect(commandService.executeCommand).toHaveBeenCalledWith(OPEN_CHANGE, resource.fsPath, {
      groupId: groups.activeGroup.id,
    })
    expect(commandService.executeCommand).not.toHaveBeenCalledWith(
      '_workbench.openDiff',
      expect.anything(),
    )
  })

  it('routes getHeadContent to the provider the SCM view has selected', async () => {
    const groups = new EditorGroupsService()
    const input = new FileEditorInput(URI.file('D:/repo/git/file.ts'), {} as never)
    groups.activeGroup.openEditor(input)

    const scm = {
      _serviceBrand: undefined,
      sourceControls: {
        get: () => [
          { id: 'perforce', rootUri: 'D:/repo', baseline: { get: () => undefined } },
          { id: 'git', rootUri: 'D:/repo/git', baseline: { get: () => undefined } },
        ],
        read: () => [
          { id: 'perforce', rootUri: 'D:/repo', baseline: { get: () => undefined } },
          { id: 'git', rootUri: 'D:/repo/git', baseline: { get: () => undefined } },
        ],
      },
    } as never

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    const services = () =>
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(false)],
        [IScmService, scm],
        [IWorkspaceService, localWorkspace()],
      )

    // No selection → longest prefix wins (the nested git repo).
    scmViewState.setSelectedRepo(undefined)
    await runActionWithServices(services())
    expect(commandService.executeCommand).toHaveBeenCalledWith(
      dirtyDiffCommandId('git', 'getHeadContent'),
      input.resource.fsPath,
    )

    // Outer p4 workspace selected → the selection wins over the prefix heuristic.
    scmViewState.setSelectedRepo('D:/repo')
    await runActionWithServices(services())
    expect(commandService.executeCommand).toHaveBeenCalledWith(
      dirtyDiffCommandId('perforce', 'getHeadContent'),
      input.resource.fsPath,
    )
  })

  it('never fetches HEAD for a client-local file opened in a remote window', async () => {
    // The remote git would read the client's path as one of its own, diffing
    // against an unrelated file that happens to share the path.
    const groups = new EditorGroupsService()
    const input = new FileEditorInput(URI.file('D:/repo/file.ts'), {} as never)
    groups.activeGroup.openEditor(input)

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(false)],
        [IScmService, scmService()],
        [
          IWorkspaceService,
          workspaceOf(
            URI.from({ scheme: REMOTE_SCHEME, authority: 'myhost', path: '/home/u/repo' }),
          ),
        ],
      ),
    )

    expect(commandService.executeCommand).not.toHaveBeenCalled()
  })

  it('delegates to the provider when the explorer target is not the active editor', async () => {
    const groups = new EditorGroupsService()
    groups.activeGroup.openEditor(new FileEditorInput(URI.file('D:/repo/other.ts'), {} as never))

    const resource = URI.file('D:/repo/a.ts')
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(false)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      { resource },
      { pinned: true },
    )

    expect(commandService.executeCommand).toHaveBeenCalledTimes(1)
    expect(commandService.executeCommand).toHaveBeenCalledWith(OPEN_CHANGE, resource.fsPath, {
      groupId: groups.activeGroup.id,
      pinned: true,
    })
    expect(commandService.executeCommand).not.toHaveBeenCalledWith(GET_HEAD, resource.fsPath)
  })

  it('opens a buffer-aware diff when the bare-URI target is the active editor', async () => {
    const groups = new EditorGroupsService()
    const resource = URI.file('D:/repo/file.ts')
    const input = new FileEditorInput(resource, {} as never)
    groups.activeGroup.openEditor(input)

    FileEditorRegistry.register(
      input,
      { getModel: () => ({ getValue: () => 'unsaved buffer\n' }) } as never,
      groups.activeGroup.id,
    )

    let payload: unknown
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_HEAD) return 'head content\n'
        if (id === '_workbench.openDiff') {
          payload = args[0]
          return undefined
        }
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      resource,
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, resource.fsPath)
    expect(payload).toMatchObject({
      original: 'head content\n',
      modified: 'unsaved buffer\n',
      originalUri: resource.toString(),
    })
  })

  it('opens a buffer-aware diff against the baseline commit when one is active', async () => {
    const groups = new EditorGroupsService()
    const resource = URI.file('D:/repo/file.ts')
    const input = new FileEditorInput(resource, {} as never)
    groups.activeGroup.openEditor(input)
    FileEditorRegistry.register(
      input,
      { getModel: () => ({ getValue: () => 'current buffer\n' }) } as never,
      groups.activeGroup.id,
    )

    let payload: Record<string, unknown> | undefined
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_BASELINE) return 'baseline content\n'
        if (id === '_workbench.openDiff') {
          payload = args[0] as Record<string, unknown>
          return undefined
        }
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmServiceWithBaseline()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_BASELINE, resource.fsPath)
    expect(commandService.executeCommand).not.toHaveBeenCalledWith(GET_HEAD, resource.fsPath)
    expect(payload).toMatchObject({
      title: 'file.ts (Relative to bbbbbbb)',
      original: 'baseline content\n',
      modified: 'current buffer\n',
    })
  })

  it('delegates to the provider when the baseline content is missing for a changed file', async () => {
    const groups = new EditorGroupsService()
    const resource = URI.file('D:/repo/added.ts')
    const input = new FileEditorInput(resource, {} as never)
    groups.activeGroup.openEditor(input)

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmServiceWithBaseline()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_BASELINE, resource.fsPath)
    expect(commandService.executeCommand).toHaveBeenCalledWith(OPEN_CHANGE, resource.fsPath, {
      groupId: groups.activeGroup.id,
    })
  })

  it('does nothing when no provider owns the target path', async () => {
    const groups = new EditorGroupsService()
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(false)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      URI.file('X:/elsewhere/a.ts'),
    )

    expect(commandService.executeCommand).not.toHaveBeenCalled()
  })

  it('does nothing for a stale explicit group id instead of retargeting the active editor', async () => {
    const groups = new EditorGroupsService()
    groups.activeGroup.openEditor(new FileEditorInput(URI.file('D:/repo/file.ts'), {} as never))

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      { groupId: 999 },
    )

    expect(commandService.executeCommand).not.toHaveBeenCalled()
  })

  it('uses the named group buffer for the editor-title action on a non-active group', async () => {
    const groups = new EditorGroupsService()
    const g1 = groups.activeGroup
    const resource = URI.file('D:/repo/file.ts')
    const input = new FileEditorInput(resource, {} as never)
    g1.openEditor(input)
    FileEditorRegistry.register(
      input,
      { getModel: () => ({ getValue: () => 'g1 buffer\n' }) } as never,
      g1.id,
    )
    const g2 = groups.addGroup(g1, GroupDirection.Right)
    const other = new FileEditorInput(URI.file('D:/repo/other.ts'), {} as never)
    g2.openEditor(other)
    groups.activateGroup(g2)

    let payload: unknown
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_HEAD) return 'head content\n'
        if (id === '_workbench.openDiff') {
          payload = args[0]
          return undefined
        }
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      { groupId: g1.id },
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, resource.fsPath)
    expect(commandService.executeCommand).not.toHaveBeenCalledWith(GET_HEAD, other.resource.fsPath)
    expect(payload).toMatchObject({
      original: 'head content\n',
      modified: 'g1 buffer\n',
      originalUri: resource.toString(),
    })
  })

  it('forwards the invocation target to the buffer-aware diff payload', async () => {
    const groups = new EditorGroupsService()
    const input = new FileEditorInput(URI.file('D:/repo/targeted.ts'), {} as never)
    groups.activeGroup.openEditor(input)
    FileEditorRegistry.register(
      input,
      { getModel: () => ({ getValue: () => 'buffer\n' }) } as never,
      groups.activeGroup.id,
    )

    let payload: unknown
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_HEAD) return 'head\n'
        if (id === '_workbench.openDiff') {
          payload = args[0]
        }
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }
    const services = new ServiceCollection(
      [IEditorGroupsService, groups],
      [ICommandService, commandService],
      [IScmDecorationsService, scmDecorations(true)],
      [IScmService, scmService()],
      [IWorkspaceService, localWorkspace()],
    )

    await runWithInvocationModifiers({ ctrlKey: true }, () => runActionWithServices(services))

    expect(payload).toMatchObject({ openTarget: 'side' })
  })

  it('forwards the invocation target when delegating to the provider', async () => {
    const groups = new EditorGroupsService()
    const target = URI.file('D:/repo/not-active.ts')
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => undefined) as ICommandServiceType['executeCommand'],
    }
    const services = new ServiceCollection(
      [IEditorGroupsService, groups],
      [ICommandService, commandService],
      [IScmDecorationsService, scmDecorations(true)],
      [IScmService, scmService()],
      [IWorkspaceService, localWorkspace()],
    )

    await runWithInvocationModifiers({ altKey: true }, () =>
      runActionWithServices(services, { resource: target }),
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(OPEN_CHANGE, target.fsPath, {
      groupId: groups.activeGroup.id,
      openTarget: 'newWindow',
    })
  })

  it('targets the focused group on a keybinding run even when opens follow another window', async () => {
    const groups = new EditorGroupsService()
    const mainInput = new FileEditorInput(URI.file('D:/repo/main.ts'), {} as never)
    groups.activeGroup.openEditor(mainInput)
    const aux = groups.createAuxiliaryPart({ activate: false })
    aux.activeGroup.openEditor(new FileEditorInput(URI.file('D:/repo/aux.ts'), {} as never))
    // Tab activation in the auxiliary window retargets opens; focus stays in main.
    groups.activateGroup(aux.activeGroup)
    expect(groups.activePart).toBe(groups.mainPart)
    expect(groups.openTargetGroup).toBe(aux.activeGroup)

    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async () => null) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
    )

    // The no-argument (keybinding / command palette) run must read the focused
    // group's editor, not the open target's.
    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, mainInput.resource.fsPath)
  })

  it('targets the focused group for a bare-URI peek invocation', async () => {
    const groups = new EditorGroupsService()
    const mainInput = new FileEditorInput(URI.file('D:/repo/main.ts'), {} as never)
    groups.activeGroup.openEditor(mainInput)
    const aux = groups.createAuxiliaryPart({ activate: false })
    aux.activeGroup.openEditor(new FileEditorInput(URI.file('D:/repo/aux.ts'), {} as never))
    // Opens follow the last-used auxiliary surface; the peek itself lives in the
    // focused (main) group, so its bare URI must resolve there.
    groups.activateGroup(aux.activeGroup)
    expect(groups.openTargetGroup).toBe(aux.activeGroup)

    let payload: unknown
    const commandService: ICommandServiceType = {
      _serviceBrand: undefined,
      executeCommand: vi.fn(async (id: string, ...args: unknown[]) => {
        if (id === GET_HEAD) return 'head\n'
        if (id === '_workbench.openDiff') payload = args[0]
        return undefined
      }) as ICommandServiceType['executeCommand'],
    }

    await runActionWithServices(
      new ServiceCollection(
        [IEditorGroupsService, groups],
        [ICommandService, commandService],
        [IScmDecorationsService, scmDecorations(true)],
        [IScmService, scmService()],
        [IWorkspaceService, localWorkspace()],
      ),
      mainInput.resource,
    )

    expect(commandService.executeCommand).toHaveBeenCalledWith(GET_HEAD, mainInput.resource.fsPath)
    expect(payload).toMatchObject({ groupId: groups.mainPart.activeGroup.id })
  })
})
