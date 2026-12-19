/*---------------------------------------------------------------------------------------------
 *  Marks collapsible subgraph targets after the Mermaid SVG is committed. Must
 *  run as a layout effect declared after `useMermaidDocLinks` so the SVG entry
 *  pass has already replaced `innerHTML`.
 *--------------------------------------------------------------------------------------------*/

import { useLayoutEffect, type RefObject } from 'react'
import type { MermaidSubgraphInfo } from '@universe-editor/mermaid-runtime'
import { markMermaidSubgraphToggles } from './mermaidSubgraphDom.js'

export function useMermaidSubgraphToggles(
  contentRef: RefObject<HTMLElement | null>,
  svg: string,
  subgraphs: readonly MermaidSubgraphInfo[],
): void {
  useLayoutEffect(() => {
    const root = contentRef.current
    if (root !== null) markMermaidSubgraphToggles(root, subgraphs)
  }, [contentRef, svg, subgraphs])
}
