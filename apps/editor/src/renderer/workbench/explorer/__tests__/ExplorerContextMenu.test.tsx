/*---------------------------------------------------------------------------------------------
 *  Tests for ExplorerContextMenu — Explorer context actions need a richer arg
 *  payload than the generic ContextMenu provides, so this wrapper normalizes
 *  the clicked resource into target/resource/parent/isDirectory.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import type { ReactElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  ContextKeyService,
  ICommandService,
  InstantiationService,
  MenuId,
  MenuRegistry,
  ServiceCollection,
  URI,
  observableValue,
  registerAction2,
  type IDisposable,
} from '@universe-editor/platform'
import { SendExplorerResourceToAgentChatAction } from '../../../actions/agentContextActions.js'
import type { ExplorerTreeService } from '../../../services/explorer/ExplorerTreeService.js'
import {
  IScmService,
  type IScmSourceControlModel,
} from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'
import { ExplorerContextMenu } from '../ExplorerContextMenu.js'

class FakeCommandService {
  readonly _serviceBrand = undefined
  readonly calls: Array<{ id: string; args: unknown[] }> = []

  async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ id, args })
    return undefined
  }
}

afterEach(() => cleanup())

/** Minimal IScmSourceControlModel: provider gating only reads id + rootUri. */
function scmModel(id: string, rootUri: string): IScmSourceControlModel {
  return {
    handle: 0,
    id,
    label: id,
    rootUri,
    inputValue: observableValue('v', ''),
    inputPlaceholder: observableValue('p', ''),
    count: observableValue<number | undefined>('c', undefined),
    headRevision: observableValue<string | undefined>('h', undefined),
    baseline: observableValue('b', undefined),
    acceptCommand: observableValue('ac', undefined),
    acceptActions: observableValue('aa', undefined),
    groups: observableValue('g', []),
    supplementary: observableValue('supp', new Map()),
  }
}

/** Render `node` inside a DI container exposing an IScmService with `controls`. */
function renderWithScm(
  controls: readonly IScmSourceControlModel[],
  node: ReactElement,
): ReturnType<typeof render> {
  const scmService = {
    _serviceBrand: undefined,
    sourceControls: observableValue('scm', controls),
  } as unknown as IScmService
  const services = new ServiceCollection()
  services.set(IScmService, scmService as never)
  const instantiation = new InstantiationService(services)
  return render(<ServicesContext.Provider value={instantiation}>{node}</ServicesContext.Provider>)
}

describe('ExplorerContextMenu', () => {
  it('clicking a menu item passes target/resource/parent args for a file target', () => {
    const cmdId = 'test.explorer.delete'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Delete',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Delete',
    })

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const target = URI.joinPath(root, 'src', 'main.ts')

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: target, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Delete'))

      expect(commandService.calls).toHaveLength(1)
      expect(commandService.calls[0]?.id).toBe(cmdId)
      const arg = commandService.calls[0]?.args[0] as
        | {
            target: { path: string }
            resource: { path: string }
            parent: { path: string }
            isDirectory: boolean
          }
        | undefined
      expect(arg?.target.path).toBe(target.toJSON().path)
      expect(arg?.resource.path).toBe(target.toJSON().path)
      expect(arg?.parent.path).toBe(URI.joinPath(root, 'src').toJSON().path)
      expect(arg?.isDirectory).toBe(false)

      // Without a tree there is no selection to query — the fallback is a
      // single-element selection array mirroring the primary target.
      const selection = commandService.calls[0]?.args[1] as
        | Array<{ resource: { path: string } }>
        | undefined
      expect(selection).toHaveLength(1)
      expect(selection?.[0]?.resource.path).toBe(target.toJSON().path)
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('filters menu items with scoped Explorer resource and clipboard context', () => {
    const cmdId = 'test.explorer.paste'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Paste',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Paste',
      when: 'fileCopied && explorerResourceIsFolder',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const file = URI.joinPath(root, 'main.ts')
      const folder = URI.joinPath(root, 'src')
      const tree = {
        hasClipboard: true,
        hasCutItems: false,
        isRoot: (resource: URI) => resource.toString() === root.toString(),
        getContextResourceOperations: (resource: URI) => [{ resource, isDirectory: false }],
      } as unknown as ExplorerTreeService

      const { unmount } = render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          tree={tree}
          onClose={() => {}}
        />,
      )
      expect(screen.queryByText('Paste')).toBeNull()
      unmount()

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: folder, isDirectory: true } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          tree={tree}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Paste')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('exposes resourceScheme so file-gated items (e.g. Perforce) show for file targets', () => {
    const cmdId = 'test.explorer.p4edit'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Open for Edit',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Open for Edit',
      when: 'resourceScheme == file && !explorerResourceIsFolder',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const file = URI.joinPath(root, 'main.ts')

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Open for Edit')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('seeds explorerResourceIsPreviewable from the row, not from the extension', () => {
    const cmdId = 'test.explorer.openPreview'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Open Preview',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Open Preview',
      when: 'explorerResourceIsPreviewable',
    })

    // Mirrors previewLanguageForResource (markdown / html flavors) plus the
    // directory guard the path-based predicate cannot see.
    const cases: ReadonlyArray<{ name: string; isDirectory: boolean; visible: boolean }> = [
      { name: 'README.md', isDirectory: false, visible: true },
      { name: 'notes.markdown', isDirectory: false, visible: true },
      { name: 'docs.mdx', isDirectory: false, visible: true },
      { name: 'index.html', isDirectory: false, visible: true },
      { name: 'legacy.htm', isDirectory: false, visible: true },
      { name: 'main.ts', isDirectory: false, visible: false },
      { name: 'src', isDirectory: true, visible: false },
      // A directory whose name carries a previewable extension: only the row
      // knows it is a directory, the path alone would call it previewable.
      { name: 'notes.md', isDirectory: true, visible: false },
    ]

    try {
      const root = URI.file('/ws')
      for (const { name, isDirectory, visible } of cases) {
        const contextKeyService = new ContextKeyService()
        const commandService = new FakeCommandService()
        const label = `${name} (isDirectory: ${isDirectory})`

        const { unmount } = render(
          <ExplorerContextMenu
            state={{ x: 0, y: 0, target: { resource: URI.joinPath(root, name), isDirectory } }}
            rootResource={root}
            commandService={commandService as unknown as ICommandService}
            contextKeyService={contextKeyService}
            onClose={() => {}}
          />,
        )

        const item = screen.queryByText('Open Preview')
        if (visible) expect(item, label).not.toBeNull()
        else expect(item, label).toBeNull()

        unmount()
        contextKeyService.dispose()
      }
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('gates provider-specific items on resourceScmProvider (shown when the file is owned)', () => {
    const cmdId = 'perforce.edit'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Open for Edit (Perforce)',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Open for Edit (Perforce)',
      when: 'resourceScmProvider =~ /\\|perforce\\|/ && !explorerResourceIsFolder',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const file = URI.joinPath(root, 'main.ts')

      // A perforce provider whose root contains the file → item visible.
      const owned = renderWithScm(
        [scmModel('perforce', root.fsPath)],
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Open for Edit (Perforce)')).toBeDefined()
      owned.unmount()

      // Only a git provider present → the file is not perforce-owned → hidden.
      renderWithScm(
        [scmModel('git', root.fsPath)],
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.queryByText('Open for Edit (Perforce)')).toBeNull()
    } finally {
      contextKeyService.dispose()
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('shows Perforce items for a file in a git repo nested inside a Perforce workspace', () => {
    const cmdId = 'perforce.edit'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Open for Edit (Perforce)',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Open for Edit (Perforce)',
      when: 'resourceScmProvider =~ /\\|perforce\\|/ && !explorerResourceIsFolder',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      // Perforce workspace at the top, a git repo nested below it — the file is
      // owned by both. The git root is the longer (more specific) prefix, which
      // must NOT hide the outer Perforce actions.
      const p4Root = URI.file('/depot/Client')
      const gitRoot = URI.joinPath(p4Root, 'Src', 'UniverseEditor')
      const file = URI.joinPath(gitRoot, 'main.ts')

      renderWithScm(
        [scmModel('perforce', p4Root.fsPath), scmModel('git', gitRoot.fsPath)],
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={p4Root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Open for Edit (Perforce)')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('passes the tree selection as the second arg so extension commands fan out over it', () => {
    const cmdId = 'test.explorer.delete'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Delete',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Delete',
    })

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const fileA = URI.joinPath(root, 'a.txt')
      const fileB = URI.joinPath(root, 'b.txt')
      const tree = {
        isRoot: () => false,
        hasClipboard: false,
        hasCutItems: false,
        getContextResourceOperations: () => [
          { resource: fileA, isDirectory: false },
          { resource: fileB, isDirectory: false },
        ],
      } as unknown as ExplorerTreeService

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: fileA, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          tree={tree}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Delete'))

      const selection = commandService.calls[0]?.args[1] as
        | Array<{ resource: { path: string }; isDirectory?: boolean }>
        | undefined
      expect(selection).toHaveLength(2)
      expect(selection?.[0]?.resource.path).toBe(fileA.toJSON().path)
      expect(selection?.[1]?.resource.path).toBe(fileB.toJSON().path)
      // File rows carry no isDirectory flag (the extension treats absence as false).
      expect(selection?.[0]?.isDirectory).toBeUndefined()
      expect(selection?.[1]?.isDirectory).toBeUndefined()
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('excludes the workspace root from the selection arg (the tree auto-selects it on focus)', () => {
    const cmdId = 'test.explorer.delete'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Delete',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Delete',
    })

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const file = URI.joinPath(root, 'a.txt')
      const tree = {
        hasClipboard: false,
        hasCutItems: false,
        isRoot: (resource: URI) => resource.toString() === root.toString(),
        getContextResourceOperations: () => [
          { resource: root, isDirectory: true },
          { resource: file, isDirectory: false },
        ],
      } as unknown as ExplorerTreeService

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: file, isDirectory: false } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          tree={tree}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Delete'))

      const selection = commandService.calls[0]?.args[1] as
        | Array<{ resource: { path: string } }>
        | undefined
      expect(selection).toHaveLength(1)
      expect(selection?.[0]?.resource.path).toBe(file.toJSON().path)
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('overrides the primary selection entry with the clicked row isDirectory flag', () => {
    const cmdId = 'test.explorer.delete'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Delete',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Delete',
    })

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')
      const target = URI.joinPath(root, 'src')
      const tree = {
        isRoot: () => false,
        hasClipboard: false,
        hasCutItems: false,
        // The tree says "file", but the clicked row was a compact-folder middle
        // segment whose directory-ness only the row itself knows.
        getContextResourceOperations: () => [{ resource: target, isDirectory: false }],
      } as unknown as ExplorerTreeService

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: { resource: target, isDirectory: true } }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          tree={tree}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Delete'))

      const selection = commandService.calls[0]?.args[1] as
        | Array<{ resource: { path: string }; isDirectory?: boolean }>
        | undefined
      expect(selection).toHaveLength(1)
      expect(selection?.[0]).toEqual({ resource: target, isDirectory: true })
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })

  it('omits the selection arg when the empty area was right-clicked', () => {
    const cmdId = 'test.explorer.delete'
    const cmdDisposable = CommandsRegistry.registerCommand(cmdId, () => {}, {
      description: 'Delete',
    })
    const menuDisposable = MenuRegistry.addMenuItem(MenuId.ExplorerContext, {
      command: cmdId,
      title: 'Delete',
    })

    try {
      const commandService = new FakeCommandService()
      const root = URI.file('/ws')

      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: null }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Delete'))

      expect(commandService.calls[0]?.args).toHaveLength(1)
    } finally {
      menuDisposable.dispose()
      cmdDisposable.dispose()
    }
  })
})

describe('ExplorerContextMenu — Send to Agent Chat', () => {
  let registered: IDisposable | undefined
  afterEach(() => {
    registered?.dispose()
    registered = undefined
  })

  it('offers the entry on file and folder rows, passing the clicked row plus selection', () => {
    registered = registerAction2(SendExplorerResourceToAgentChatAction)
    const commandService = new FakeCommandService()
    const root = URI.file('/ws')
    const file = URI.joinPath(root, 'a.txt')
    const folder = URI.joinPath(root, 'src')
    const contextKeyService = new ContextKeyService()
    const tree = {
      isRoot: () => false,
      hasClipboard: false,
      hasCutItems: false,
      getContextResourceOperations: () => [
        { resource: file },
        { resource: folder, isDirectory: true },
      ],
    } as unknown as ExplorerTreeService

    try {
      for (const target of [
        { resource: file, isDirectory: false },
        { resource: folder, isDirectory: true },
      ]) {
        const { unmount } = render(
          <ExplorerContextMenu
            state={{ x: 0, y: 0, target }}
            rootResource={root}
            commandService={commandService as unknown as ICommandService}
            contextKeyService={contextKeyService}
            tree={tree}
            onClose={() => {}}
          />,
        )
        fireEvent.click(screen.getByText('Send to Agent Chat'))
        unmount()
      }

      expect(commandService.calls.map((call) => call.id)).toEqual([
        SendExplorerResourceToAgentChatAction.ID,
        SendExplorerResourceToAgentChatAction.ID,
      ])
      const [primary, selection] = commandService.calls[0]?.args as [
        { target: URI; isDirectory: boolean },
        Array<{ resource: URI; isDirectory?: boolean }>,
      ]
      expect(primary.target.toString()).toBe(file.toString())
      expect(primary.isDirectory).toBe(false)
      expect(selection.map((entry) => entry.resource.toString())).toEqual([
        file.toString(),
        folder.toString(),
      ])
    } finally {
      contextKeyService.dispose()
    }
  })

  it('stays off the workspace root (the blank-area menu falls back to it)', () => {
    registered = registerAction2(SendExplorerResourceToAgentChatAction)
    const commandService = new FakeCommandService()
    const root = URI.file('/ws')
    const contextKeyService = new ContextKeyService()

    try {
      render(
        <ExplorerContextMenu
          state={{ x: 0, y: 0, target: null }}
          rootResource={root}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.queryByText('Send to Agent Chat')).toBeNull()
    } finally {
      contextKeyService.dispose()
    }
  })
})
