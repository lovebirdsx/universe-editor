export type LinkDetailKind =
  | 'web'
  | 'file'
  | 'heading'
  | 'symbol'
  | 'commit'
  | 'doc'
  | 'action'
  | 'other'

export interface LinkDetailStatus {
  readonly severity: 'warning' | 'info'
  readonly text: string
}

/**
 * What a link points at, in reading order. `title` names the target, `location`
 * says where it is, and `description` carries consumer-authored context.
 */
export interface LinkDetails {
  readonly kind: LinkDetailKind
  readonly title: string
  readonly location?: string
  readonly description?: string
  readonly status?: LinkDetailStatus
}

export interface LinkDetailsSurface {
  readonly root: HTMLElement
  /** Synchronous, cheap description. A card opens only when this succeeds. */
  readonly describe: (anchor: HTMLAnchorElement) => LinkDetails | undefined
  /** Optional local resolution (existence, heading). No network or navigation. */
  readonly resolve?: (
    anchor: HTMLAnchorElement,
    signal: AbortSignal,
  ) => Promise<LinkDetails | undefined>
}
