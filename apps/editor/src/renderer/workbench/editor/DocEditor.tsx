/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  DocEditor — renders a built-in guide document (DocEditorInput) as formatted
 *  markdown. Content is bundled at build time (see docRegistry). Relative `.md`
 *  links open as another DocEditorInput via DocLinkContext.
 *
 *  Shares the markdown preview's vimium-style keyboard navigation (link hints /
 *  scroll / find / help) via useMarkdownReaderNav — the doc center is just
 *  another markdown reading surface.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useContext, useMemo, useRef } from 'react'
import {
  IEditorGroupsService,
  IEditorInput,
  IEditorService,
  IInstantiationService,
  IUriIdentityService,
  localize,
} from '@universe-editor/platform'
import { DocEditorInput } from '../../services/editor/DocEditorInput.js'
import { getDocTitle, isDocId, resolveDoc } from '../../services/editor/docRegistry.js'
import { openDocInGroup, openDocWithTarget } from '../../services/editor/openDoc.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { getCurrentLocale } from '../../../shared/i18n/availableLocales.js'
import { useService } from '../useService.js'
import { DocLinkContext, MarkdownView } from '../markdown/MarkdownView.js'
import type { LinkDetails } from '../linkDetails/types.js'
import { EditorGroupContext } from './EditorGroupContext.js'
import { useMarkdownReaderNav } from './useMarkdownReaderNav.js'
import { MarkdownReaderOverlays } from './MarkdownReaderOverlays.js'
import { MarkdownPreviewHelp } from './MarkdownPreviewHelp.js'
import styles from './MarkdownPreviewEditor.module.css'
import './markdownFindHighlight.css'

/** Resolve a relative `.md` href against a base docId directory. */
function resolveRelativePath(base: string, relative: string): string {
  const parts = base ? base.split('/') : []
  for (const segment of relative.split('/')) {
    if (segment === '..') {
      if (parts.length > 0) parts.pop()
    } else if (segment !== '.') {
      parts.push(segment)
    }
  }
  return parts.join('/')
}

/** Matches SafeLink's relative doc-link interception exactly. */
function isRelativeDocLinkHref(href: string): boolean {
  return /^\.\.?\//.test(href) && /\.md(#[^#]*)?$/.test(href)
}

/** Parse a relative .md href into a target docId and optional anchor. */
function resolveDocLink(
  href: string,
  currentDocId: string,
): { targetDocId: string; anchor?: string } {
  const hashIdx = href.lastIndexOf('#')
  const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href
  const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : undefined
  const docPath = pathPart.endsWith('.md') ? pathPart.slice(0, -3) : pathPart
  const dir = currentDocId.split('/').slice(0, -1).join('/')
  return {
    targetDocId: resolveRelativePath(dir, docPath),
    ...(anchor !== undefined ? { anchor } : {}),
  }
}

export function DocEditor({ input }: { input: IEditorInput }) {
  const docInput = input as DocEditorInput
  const docId = docInput.docId
  const category = docInput.category
  const resolved = resolveDoc(docId, category)
  const content =
    resolved?.content ??
    localize('doc.notFound', '# Document not found\n\nDocument "{docId}" does not exist.', {
      docId,
    })
  const isFallback = resolved !== undefined && resolved.locale !== getCurrentLocale()

  const editorService = useService(IEditorService)
  const groupsService = useService(IEditorGroupsService)
  const inst = useService(IInstantiationService)
  const uriIdentity = useService(IUriIdentityService)
  const aux = useService(IAuxiliaryEditorWindowService)
  const targets = useMemo(
    () => ({ groups: groupsService, inst, uriIdentity, aux }),
    [groupsService, inst, uriIdentity, aux],
  )
  const group = useContext(EditorGroupContext)
  const rootRef = useRef<HTMLDivElement>(null)
  const activeGroup = groupsService.activeGroup
  const isActiveEditor = activeGroup === group && activeGroup.activeEditor === input

  const { find, linkHints, helpVisible, closeHelp } = useMarkdownReaderNav({
    rootRef,
    registryUri: docInput.resource,
    contentSignature: content,
    isActiveEditor,
  })

  const openDocLink = useCallback(
    (href: string, opts?: { target?: OpenTarget }) => {
      const { targetDocId, anchor } = resolveDocLink(href, docId)
      if (!isDocId(targetDocId, category)) return
      const createTarget = (): DocEditorInput => new DocEditorInput(targetDocId, category, anchor)
      const openDefault = (targetDoc: DocEditorInput): void => {
        // Default: navigate in place — the new doc takes the current tab's slot
        // and the old one closes, so a single tab walks the trail and H/L (or
        // Alt+←/→) steps through history (mirrors the markdown preview).
        // `group` is null only if this editor isn't mounted in a group
        // (shouldn't happen for a click), so fall back to a plain open.
        if (group && input instanceof DocEditorInput && targetDoc.id !== input.id) {
          openDocInGroup(group, targetDoc, false)
          return
        }
        void editorService.openEditor(targetDoc, { activate: true, pinned: true })
      }
      const openTarget = opts?.target ?? 'default'
      const target = createTarget()
      if (openTarget === 'default') {
        openDefault(target)
        return
      }
      void openDocWithTarget(targets, target, openTarget, group ?? undefined).then((result) => {
        if (result.handled) return
        openDefault(target.isDisposed ? createTarget() : target)
      })
    },
    [docId, category, editorService, group, input, targets],
  )

  const describeLink = useCallback(
    (href: string): LinkDetails | undefined => {
      if (!isRelativeDocLinkHref(href)) return undefined
      const { targetDocId, anchor } = resolveDocLink(href, docId)
      const location =
        anchor === undefined
          ? localize('linkDetails.docCenter', 'Docs Center')
          : localize('linkDetails.docAnchor', 'Docs Center · #{0}', { 0: anchor })
      if (!isDocId(targetDocId, category)) {
        return {
          kind: 'doc',
          title: targetDocId || href,
          location,
          status: {
            severity: 'warning',
            text: localize('linkDetails.docMissing', 'This document does not exist'),
          },
        }
      }
      return {
        kind: 'doc',
        title: getDocTitle(targetDocId, category),
        location,
      }
    },
    [docId, category],
  )

  return (
    <DocLinkContext.Provider value={openDocLink}>
      <div ref={rootRef} className={styles['previewRoot']} data-testid="doc-editor" tabIndex={0}>
        <MarkdownReaderOverlays find={find} linkHints={linkHints} rootRef={rootRef} />
        {isFallback && (
          <div className={styles['fallbackNotice']} data-testid="doc-fallback-notice">
            {localize(
              'doc.localeFallback',
              'This page is not yet available in your display language. Showing the 中文 version.',
            )}
          </div>
        )}
        <MarkdownView
          text={content}
          className={styles['previewBody'] ?? ''}
          previewLinks={true}
          symbolLinks
          commitLinks
          describeLink={describeLink}
          {...(docInput.initialAnchor !== undefined
            ? { initialAnchor: docInput.initialAnchor }
            : {})}
        />
        {helpVisible && <MarkdownPreviewHelp onClose={closeHelp} />}
      </div>
    </DocLinkContext.Provider>
  )
}
