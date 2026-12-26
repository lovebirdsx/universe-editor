/**
 * SCM wire contract shared by the three processes. The extension host owns the
 * authoritative model (created via the `scm` API); it pushes it to the renderer's
 * built-in SCM view over `mainThreadScm`, and the renderer reports user edits to
 * the commit box back over `extHostScm`.
 *
 * Source controls and groups are keyed by host-allocated, globally-unique
 * handles so updates and disposals address a single object. Resource `Uri`s are
 * serialized as filesystem-path strings; `Command`s as `{command,title,args}`.
 */

/** Serialized `Command` reference. */
export interface ICommandDto {
  command: string
  title: string
  tooltip?: string
  disabled?: boolean
  icon?: string
  arguments?: unknown[]
}

export interface ISourceControlResourceDecorationsDto {
  strikeThrough?: boolean
  faded?: boolean
  tooltip?: string
  color?: string
  iconPath?: string
}

export interface ISourceControlResourceStateDto {
  resourceUri: string
  contextValue?: string
  command?: ICommandDto
  decorations?: ISourceControlResourceDecorationsDto
  /** `resourceUri` names something other than a host file — see
   *  `SourceControlResourceState.noHostFile` in `@universe-editor/extension-api`. */
  noHostFile?: boolean
}

/** Serialized `SourceControlBaseline` — see `@universe-editor/extension-api`. */
export interface ISourceControlBaselineDto {
  hash: string
  shortHash: string
  subject: string
}

/** Mutable provider-level features pushed on change. */
export interface ISourceControlFeaturesDto {
  count?: number
  commitTemplate?: string
  /**
   * The commit the provider's HEAD currently points to. `null` means the
   * provider reports no HEAD (empty repo / never set). Consumers can use it to
   * tell whether any file's HEAD content could have changed: `git show
   * HEAD:<path>` is fully determined by `(HEAD commit, path)`, so when this
   * value is unchanged a provider's cached HEAD content is still valid.
   * Always sent (even `null`) so a transition back to "no HEAD" clears it.
   */
  headRevision?: string | null
  /**
   * Active baseline commit, or `null` when the provider compares against HEAD.
   * Always sent (even `null`) so clearing a baseline reaches the renderer.
   */
  baseline?: ISourceControlBaselineDto | null
  acceptInputCommand?: ICommandDto | null
  /** Commit-bar actions (primary first); drives the split commit button. */
  acceptInputActions?: ICommandDto[]
}

/** Mutable group-level features pushed on change. */
export interface ISourceControlGroupFeaturesDto {
  label?: string
  hideWhenEmpty?: boolean
  /**
   * The group row's hover text. `null` means "clear it" — a distinct value
   * rather than an omitted key, because keys whose value is `undefined` are
   * dropped by the wire's JSON encoding.
   */
  tooltip?: string | null
}

/**
 * One change to the provider's supplementary decorations (server-side condition
 * of a file: behind / held by someone else). The extension side sets whole sets;
 * the host diffs them so a steady state sends nothing.
 *
 * `description: null` means "remove this file's decoration" — a distinct value
 * rather than an omitted key, because ProxyChannel strips trailing `undefined`
 * and a middle `undefined` becomes `null` in JSON anyway.
 */
export interface ISupplementaryDecorationDeltaDto {
  resourceUri: string
  description: string | null
  tooltip?: string
}

/**
 * Renderer ← host: the SCM model feeding the built-in view. The host's
 * ChannelClient calls these on the renderer's ChannelServer.
 */
export interface IMainThreadScm {
  $registerSourceControl(handle: number, id: string, label: string, rootUri?: string): Promise<void>
  $updateSourceControl(handle: number, features: ISourceControlFeaturesDto): Promise<void>
  $unregisterSourceControl(handle: number): Promise<void>
  $registerGroup(
    sourceControlHandle: number,
    groupHandle: number,
    id: string,
    label: string,
    parentId?: string,
  ): Promise<void>
  $updateGroup(groupHandle: number, features: ISourceControlGroupFeaturesDto): Promise<void>
  $updateGroupResourceStates(
    groupHandle: number,
    resources: ISourceControlResourceStateDto[],
  ): Promise<void>
  $unregisterGroup(groupHandle: number): Promise<void>
  /** Apply supplementary-decoration changes; never called with an empty delta. */
  $updateSupplementaryDecorations(
    sourceControlHandle: number,
    deltas: ISupplementaryDecorationDeltaDto[],
  ): Promise<void>
  $setInputBoxValue(sourceControlHandle: number, value: string): Promise<void>
  $setInputBoxPlaceholder(sourceControlHandle: number, placeholder: string): Promise<void>
}

/**
 * Host ← renderer: user interactions in the SCM view. The renderer's
 * ChannelClient calls these on the host's ChannelServer.
 */
export interface IExtHostScm {
  /** The user edited the commit box; update the host's `inputBox.value`. */
  $onInputBoxValueChange(sourceControlHandle: number, value: string): Promise<void>
}
