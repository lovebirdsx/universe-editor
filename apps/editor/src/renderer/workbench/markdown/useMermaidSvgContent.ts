/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Commits the rendered Mermaid SVG into the content element imperatively.
 *  `dangerouslySetInnerHTML` re-assigns `innerHTML` on every render (the
 *  `{ __html }` object identity always changes), which would wipe the anchors
 *  that the doc-link pass inserts into the DOM. Declare this hook before
 *  `useMermaidDocLinks` so the SVG lands before linkification runs.
 *--------------------------------------------------------------------------------------------*/

import { useLayoutEffect, type RefObject } from 'react'

export function useMermaidSvgContent(contentRef: RefObject<HTMLElement | null>, svg: string): void {
  useLayoutEffect(() => {
    const root = contentRef.current
    if (root !== null) root.innerHTML = svg
  }, [contentRef, svg])
}
