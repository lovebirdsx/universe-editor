/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Optional source write-back bridge for collapsible Mermaid subgraphs. The
 *  preview host supplies a handler; it returns true only when the toggle was
 *  applied to a writable open source. False (no source, read-only, unmapped
 *  fence, or already at the requested view) makes MermaidBlock keep/update a
 *  local preview override so the diagram still reflects the click.
 *--------------------------------------------------------------------------------------------*/

import { createContext } from 'react'
import type { MermaidSubgraphView } from '@universe-editor/mermaid-runtime'

export interface MermaidSubgraphSourceToggleRequest {
  /** 0-based source line of the opening fence. */
  readonly line: number
  readonly code: string
  readonly id: string
  readonly view: MermaidSubgraphView
}

/** Returns true when the toggle edit was applied to the source model. */
export type MermaidSubgraphSourceToggleHandler = (
  request: MermaidSubgraphSourceToggleRequest,
) => boolean

export const MermaidSubgraphSourceToggleContext = createContext<
  MermaidSubgraphSourceToggleHandler | undefined
>(undefined)
