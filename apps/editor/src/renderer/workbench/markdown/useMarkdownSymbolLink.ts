/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  `useMarkdownSymbolLink` — resolve a backticked symbol clicked in a rendered
 *  markdown document and navigate to its workspace definition.
 *
 *  One exact match jumps straight to the location; several matches open the
 *  workspace-symbol picker prefilled with the name so the user chooses; none
 *  reports a warning (the code span looks like a symbol but isn't indexed yet —
 *  e.g. its language extension has not activated).
 *--------------------------------------------------------------------------------------------*/

import { useCallback } from 'react'
import {
  IEditorGroupsService,
  IInstantiationService,
  INotificationService,
  IUriIdentityService,
  Severity,
  localize,
} from '@universe-editor/platform'
import { ILanguageFeaturesService } from '../../services/languageFeatures/LanguageFeaturesService.js'
import {
  parseSymbolReference,
  resolveSymbolReference,
  symbolEntryLocation,
} from '../../services/languageFeatures/symbolReference.js'
import { openSymbolLocation } from '../../services/editor/openSymbolLocation.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import { IQuickAccessController } from '../../services/quickInput/QuickAccessController.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { useOptionalService } from '../useService.js'

export interface OpenMarkdownSymbolOptions {
  readonly target?: OpenTarget
}

export type OpenMarkdownSymbol = (text: string, opts?: OpenMarkdownSymbolOptions) => void

export function useMarkdownSymbolLink(): OpenMarkdownSymbol {
  const languageFeatures = useOptionalService(ILanguageFeaturesService)
  const groups = useOptionalService(IEditorGroupsService)
  const instantiation = useOptionalService(IInstantiationService)
  const uriIdentity = useOptionalService(IUriIdentityService)
  const windowFocus = useOptionalService(IWindowFocusService)
  const auxWindows = useOptionalService(IAuxiliaryEditorWindowService)
  const quickAccess = useOptionalService(IQuickAccessController)
  const notificationService = useOptionalService(INotificationService)

  return useCallback(
    (text: string, opts?: OpenMarkdownSymbolOptions) => {
      if (!languageFeatures) return
      const target = opts?.target ?? 'default'
      void resolveSymbolReference(languageFeatures, text)
        .then(async (entries) => {
          if (entries.length === 1) {
            const entry = entries[0]!
            if (!groups || !instantiation || !uriIdentity || !windowFocus || !auxWindows) return
            await openSymbolLocation(
              { groups, instantiation, uriIdentity, windowFocus, auxWindows },
              symbolEntryLocation(entry),
              target,
            )
            return
          }
          if (entries.length > 1) {
            const reference = parseSymbolReference(text)
            // Prefill the full qualifier, not just the leaf: the picker filters by
            // container, so a bare `bar` would list unrelated same-named symbols.
            void quickAccess?.show(`#${reference?.full ?? text}`)
            return
          }
          notificationService?.notify({
            severity: Severity.Warning,
            message: localize('markdown.symbolNotFound', 'No symbol found: {name}', { name: text }),
          })
        })
        .catch(() => {
          // Resolution is best-effort; a failed click must not surface an
          // unhandled rejection from a navigation gesture.
        })
    },
    [
      languageFeatures,
      groups,
      instantiation,
      uriIdentity,
      windowFocus,
      auxWindows,
      quickAccess,
      notificationService,
    ],
  )
}
