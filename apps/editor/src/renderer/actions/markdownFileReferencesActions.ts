/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  "Find File References" for markdown: list every link across the workspace that
 *  points at a given .md file, shown in Monaco's references peek.
 *
 *  The locations come from the markdown plugin (its language service has the
 *  cross-file link index); the peek is hosted here in the renderer. We resolve
 *  the target file (explorer right-click arg, or the active editor), open it so a
 *  code editor exists to anchor the peek, then invoke Monaco's `showReferences`.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IEditorResolverService,
  IProgressService,
  MenuId,
  ProgressLocation,
  URI,
  localize,
  localize2,
  type ServicesAccessor,
} from '@universe-editor/platform'
import type { Location } from 'vscode-languageserver-types'
import { IExtensionHostClientService } from '../services/extensions/ExtensionHostClientService.js'
import { invocationOpenTarget } from '../services/editor/openTarget.js'
import { openTargetServicesFrom, openUriEditor } from '../services/editor/openWithTarget.js'
import { MonacoLoader } from '../workbench/editor/monaco/MonacoLoader.js'
import { locationToMonaco } from '../services/languageFeatures/typescript/lspMonacoConvert.js'

const MARKDOWN_FILE_REFERENCES_COMMAND = 'markdown.getFileReferences'
const CATEGORY = localize2('command.category.markdown', 'Markdown')

/** The explorer context menu passes `{ resource, target, … }` as the first arg. */
interface ExplorerMenuArg {
  readonly resource?: URI
}

function resolveTarget(arg: unknown): URI | undefined {
  const fromMenu = (arg as ExplorerMenuArg | undefined)?.resource
  if (!fromMenu) return undefined
  return URI.isUri(fromMenu) ? fromMenu : (URI.revive(fromMenu) ?? undefined)
}

function isMarkdown(uri: URI): boolean {
  return /\.(md|markdown)$/i.test(uri.path)
}

export class FindMarkdownFileReferencesAction extends Action2 {
  static readonly ID = 'markdown.findFileReferences'
  constructor() {
    super({
      id: FindMarkdownFileReferencesAction.ID,
      icon: 'go-to-file',
      title: localize2('action.markdown.findFileReferences', 'Find File References'),
      category: CATEGORY,
      menu: [
        {
          id: MenuId.ExplorerContext,
          group: '4_search',
          when: 'resourceExtname == .md || resourceExtname == .markdown',
        },
      ],
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTarget(arg)
    if (!target || !isMarkdown(target)) return

    const client = accessor.get(IExtensionHostClientService)
    const resolver = accessor.get(IEditorResolverService)
    const progressService = accessor.get(IProgressService)
    const openTarget = invocationOpenTarget()
    const targetServices =
      openTarget === 'default' ? undefined : { ...openTargetServicesFrom(accessor), resolver }
    const fileName = target.path.slice(target.path.lastIndexOf('/') + 1)
    const locations = await progressService.withProgress(
      {
        location: ProgressLocation.Window,
        title: localize('markdown.findingReferences', 'Finding references to {0}…', {
          0: fileName,
        }),
        delay: 150,
      },
      async () => {
        await client.activateByEvent('onLanguage:markdown')
        return (await client.executeContributedCommand(MARKDOWN_FILE_REFERENCES_COMMAND, [
          target.toString(),
        ])) as Location[] | undefined
      },
    )
    if (!locations || locations.length === 0) return

    // Open the target so a code editor anchors the peek (VSCode opens it too).
    const openDefault = (): Promise<unknown> => resolver.openEditor(target, { pinned: true })
    let openedViaTarget = false
    if (targetServices) {
      openedViaTarget = await openUriEditor(targetServices, openTarget, target, openDefault, {
        pinned: true,
      })
    } else {
      await openDefault()
    }
    // The auxiliary window is a different renderer/Monaco; the peek cannot
    // follow the editor there. Side opens stay in this window and still show it.
    if (openTarget === 'newWindow' && openedViaTarget) return

    const monacoNs = MonacoLoader.get()
    const commandService = await MonacoLoader.getCommandService()
    await commandService.executeCommand(
      'editor.action.showReferences',
      monacoNs.Uri.parse(target.toString()),
      { lineNumber: 1, column: 1 },
      locations.map((l) => locationToMonaco(l, monacoNs)),
    )
  }
}
