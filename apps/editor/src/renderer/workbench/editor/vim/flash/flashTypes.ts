/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Flash session shapes shared by the pure target collector, the overlay and the
 *  controller. Nothing here touches the DOM or Monaco instances; `FlashEditorSource`
 *  is the small slice of `VimEditor` the collector reads.
 *--------------------------------------------------------------------------------------------*/

import type {
  VimFindMotion,
  VimOperator,
  VimPosition,
  VimRange,
  VimSearchDirection,
  VimTextModel,
} from '../vimTypes.js'

export type FlashMode = 'jump' | 'remote' | 'find' | 'search' | 'word'
export type FlashStage = 'pattern' | 'label'

export interface FlashEditorSource {
  getModel(): VimTextModel | null
  getVisibleRanges(): readonly VimRange[]
}

/** A visible match; `landingColumn` is where the cursor should end up. */
export interface FlashSpan {
  readonly editorIndex: number
  /** 1-based line. */
  readonly line: number
  /** 1-based column of the matched text. */
  readonly column: number
  /** Match length in UTF-16 code units. */
  readonly length: number
  /** 1-based column the cursor lands on after picking. */
  readonly landingColumn: number
}

export interface FlashTarget extends FlashSpan {
  readonly label: string
}

export type FlashCollectKind =
  | {
      readonly type: 'search'
      readonly pattern: string
      readonly caseSensitive: boolean
      readonly wholeWord: boolean
    }
  | {
      readonly type: 'find'
      readonly motion: VimFindMotion
      readonly char: string
    }

export interface FlashCollectOptions {
  /** Source editor must be index 0. Cross-split is ignored beyond it when false. */
  readonly editors: readonly FlashEditorSource[]
  readonly origin: VimPosition
  readonly crossSplit: boolean
  readonly maxTargets: number
  readonly labelChars: string
  readonly kind: FlashCollectKind
  /** A span that must not be collected (the word under the cursor for `*` / `#`). */
  readonly excludeOrigin?:
    | { readonly line: number; readonly column: number; readonly length: number }
    | undefined
}

export interface FlashConfig {
  readonly enabled: boolean
  readonly findEnabled: boolean
  /** Jump to the first match while find labels are shown, and pass non-label keys on to Vim. */
  readonly findJumpToFirst: boolean
  readonly searchEnabled: boolean
  readonly crossSplit: boolean
  readonly labelChars: string
  readonly maxTargets: number
}

export interface FlashSessionSpec {
  readonly mode: FlashMode
  readonly origin: VimPosition
  readonly count: number
  readonly operator?: VimOperator
  readonly register?: string | null
  readonly find?: {
    readonly motion: VimFindMotion
    readonly char: string
  }
  readonly search?: {
    readonly pattern: string
    readonly caseSensitive: boolean
    readonly wholeWord: boolean
    readonly direction: VimSearchDirection
    /** `*` / `#`: the word under the cursor, which must not be offered as a label. */
    readonly exclude?: { readonly line: number; readonly column: number; readonly length: number }
  }
  readonly visual?: boolean
}
