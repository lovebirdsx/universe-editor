import {
  ICommandService,
  INotificationService,
  Severity,
  localize,
  type URI,
} from '@universe-editor/platform'
import { useCallback } from 'react'
import { useOptionalService } from '../useService.js'
import { reportUnresolvedMarkdownLink, useMarkdownLinkResolver } from './useMarkdownFileLink.js'

const REVEAL_IN_OS_EXPLORER_COMMAND = 'workbench.files.action.revealInOsExplorer'

export type MarkdownRevealFileLinkHandler = (rawPath: string) => void

/**
 * Resolve a rendered file link and reveal it in the OS file manager. Relative
 * paths reuse the click handler's resolution chain (source dir → workspace root
 * → MRU → suffix search); the existing reveal command owns remote fallbacks.
 */
export function useMarkdownRevealFileLink(baseUri: URI | undefined): MarkdownRevealFileLinkHandler {
  const resolve = useMarkdownLinkResolver(baseUri)
  const commandService = useOptionalService(ICommandService)
  const notificationService = useOptionalService(INotificationService)

  return useCallback(
    (rawPath: string): void => {
      void resolve(rawPath).then((resolution) => {
        if (resolution.kind === 'open') {
          if (commandService) {
            void commandService
              .executeCommand(REVEAL_IN_OS_EXPLORER_COMMAND, resolution.uri)
              .catch(() => {})
          }
          return
        }
        if (resolution.kind === 'pick') {
          notificationService?.notify({
            severity: Severity.Warning,
            message: localize(
              'markdown.linkRevealAmbiguous',
              'Multiple files match this link; cannot determine which folder to open.',
            ),
          })
          return
        }
        reportUnresolvedMarkdownLink(notificationService, resolution, rawPath)
      })
    },
    [resolve, commandService, notificationService],
  )
}
