import type { RefObject } from 'react'
import { createContext, useContext, useEffect, useRef } from 'react'
import {
  IFileService,
  IUriIdentityService,
  IWorkspaceService,
  type URI,
} from '@universe-editor/platform'
import { useOptionalService } from '../useService.js'
import { useWorkspaceHome } from '../useWorkspaceHome.js'
import {
  describeMarkdownLink,
  resolveMarkdownLink,
  type MarkdownLinkDetailsContext,
} from './markdownLinkDetails.js'
import {
  notifyLinkDetailsContentChanged,
  registerLinkDetailsSurface,
} from '../linkDetails/linkDetailsRegistry.js'
import type { LinkDetails } from '../linkDetails/types.js'
import type { CommitResolution } from '../../services/gitGraph/resolveCommitReference.js'

export interface MarkdownLinkDetailsOptions {
  readonly text: string
  readonly baseUri: URI | undefined
  readonly hasLinkHandler: boolean
  readonly docLinks: boolean
  readonly streaming: boolean
  readonly describeLink: ((href: string) => LinkDetails | undefined) | undefined
  readonly resolveCommit?: ((text: string) => Promise<CommitResolution>) | undefined
}

type SurfaceContext = Omit<MarkdownLinkDetailsContext, 'root'>

const MarkdownLinkDetailsContext = createContext<SurfaceContext | undefined>(undefined)

/**
 * Registers a MarkdownView root as a reading surface and returns the shared
 * context its portals (for example the expanded Mermaid viewer) can reuse.
 */
export function useMarkdownLinkDetailsSurface(
  rootRef: RefObject<HTMLDivElement | null>,
  options: MarkdownLinkDetailsOptions,
): SurfaceContext {
  const fileService = useOptionalService(IFileService)
  const uriIdentity = useOptionalService(IUriIdentityService)
  const workspaceRoot = useOptionalService(IWorkspaceService)?.current?.folder
  const { home, resolveHome } = useWorkspaceHome(options.baseUri)

  const contextRef = useRef<SurfaceContext>({
    baseUri: options.baseUri,
    workspaceRoot,
    fileService,
    uriIdentity,
    home,
    resolveHome,
    hasLinkHandler: options.hasLinkHandler,
    docLinks: options.docLinks,
    streaming: options.streaming,
    describeLink: options.describeLink,
    resolveCommit: options.resolveCommit,
  })
  // Keep one stable identity so surfaces register once and read the latest
  // props through the mutated object (and the controller's activeSurface
  // never keeps a stale closure).
  Object.assign(contextRef.current, {
    baseUri: options.baseUri,
    workspaceRoot,
    fileService,
    uriIdentity,
    home,
    resolveHome,
    hasLinkHandler: options.hasLinkHandler,
    docLinks: options.docLinks,
    streaming: options.streaming,
    describeLink: options.describeLink,
    resolveCommit: options.resolveCommit,
  })

  useRegisterSurface(rootRef, contextRef.current)

  useEffect(() => {
    const root = rootRef.current
    if (root) notifyLinkDetailsContentChanged(root)
  }, [
    options.text,
    options.baseUri?.toString(),
    options.hasLinkHandler,
    options.docLinks,
    options.streaming,
    options.describeLink,
    options.resolveCommit,
    rootRef,
  ])

  return contextRef.current
}

/**
 * Registers a portal rendered inside a MarkdownView (an expanded Mermaid
 * viewer) with the reader's context so its links show the same detail card.
 */
export function useMarkdownLinkDetailsNestedSurface(
  rootRef: RefObject<HTMLDivElement | null>,
): void {
  const context = useContext(MarkdownLinkDetailsContext)
  useRegisterSurface(rootRef, context)
}

function useRegisterSurface(
  rootRef: RefObject<HTMLDivElement | null>,
  context: SurfaceContext | undefined,
): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root || !context) return
    const readContext = (): MarkdownLinkDetailsContext => ({ ...context, root })
    return registerLinkDetailsSurface(root, {
      root,
      describe: (anchor) => describeMarkdownLink(anchor, readContext()),
      resolve: (anchor, signal) => resolveMarkdownLink(anchor, readContext(), signal),
    })
  }, [rootRef, context])
}

/** Provider element for MarkdownView's reading surface context. */
export const MarkdownLinkDetailsProvider = MarkdownLinkDetailsContext.Provider
