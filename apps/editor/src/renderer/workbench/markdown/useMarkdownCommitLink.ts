/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  `useMarkdownCommitLink` — resolve/open a backticked commit hash clicked (or
 *  hovered) in a rendered markdown document.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useMemo } from 'react'
import {
  ICommandService,
  INotificationService,
  IUriIdentityService,
  type URI,
} from '@universe-editor/platform'
import { IScmService } from '../../services/extensions/ScmService.js'
import { parseCommitHashReference } from '../../services/gitGraph/commitHashReference.js'
import {
  openCommitInGitGraph,
  resolveCommitReference,
  type CommitResolution,
} from '../../services/gitGraph/resolveCommitReference.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import { useOptionalService } from '../useService.js'

export interface OpenMarkdownCommitOptions {
  readonly target?: OpenTarget
}

export interface MarkdownCommitLinkApi {
  readonly open: (text: string, opts?: OpenMarkdownCommitOptions) => void
  readonly resolve: (text: string) => Promise<CommitResolution>
}

export function useMarkdownCommitLink(sourceUri?: URI): MarkdownCommitLinkApi {
  const commands = useOptionalService(ICommandService)
  const scm = useOptionalService(IScmService)
  const uriIdentity = useOptionalService(IUriIdentityService)
  const notifications = useOptionalService(INotificationService)

  const resolve = useCallback(
    (text: string): Promise<CommitResolution> => {
      const ref = parseCommitHashReference(text)
      if (!ref) return Promise.resolve({ status: 'missing' })
      return resolveCommitReference({ commands, scm, uriIdentity }, sourceUri, ref)
    },
    [commands, scm, uriIdentity, sourceUri],
  )

  const open = useCallback(
    (text: string, opts?: OpenMarkdownCommitOptions): void => {
      const ref = parseCommitHashReference(text)
      if (!ref) return
      void openCommitInGitGraph(
        { commands, scm, uriIdentity, notifications },
        sourceUri,
        ref,
        opts?.target ?? 'default',
      ).catch(() => {
        // Navigation is best-effort; a failed click must not surface an
        // unhandled rejection from the gesture.
      })
    },
    [commands, scm, uriIdentity, notifications, sourceUri],
  )

  return useMemo(() => ({ open, resolve }), [open, resolve])
}
