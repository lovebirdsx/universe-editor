/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  MermaidBlock — renders a ```mermaid fenced block as an SVG diagram via the
 *  lazy-loaded `mermaid` package. Tracks the active workbench colour theme so
 *  diagrams follow dark/light, and falls back to the raw code (via CodeBlock)
 *  when the diagram source has a syntax error. mermaid runs its SVG output
 *  through DOMPurify (securityLevel 'strict'), so dangerouslySetInnerHTML is safe.
 *  The interactive viewport lives in MermaidDiagram, which only mounts once the
 *  SVG is ready (so its zoom state unmounts with a streaming/failed block).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { IThemeService, isDark as isDarkScheme } from '@universe-editor/platform'
import { MermaidLoader } from '@universe-editor/mermaid-runtime'
import { CodeBlock } from '../agents/CodeBlock.js'
import { useService } from '../useService.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import { useMarkdownStreaming } from './markdownStreamingContext.js'

function useIsDarkTheme(): boolean {
  const themeService = useService(IThemeService)
  const [dark, setDark] = useState(() => isDarkScheme(themeService.getColorTheme().type))
  useEffect(() => {
    const sub = themeService.onDidColorThemeChange((theme) => {
      setDark(isDarkScheme(theme.type))
    })
    return () => sub.dispose()
  }, [themeService])
  return dark
}

export function MermaidBlock({ code }: { readonly code: string }) {
  const isDark = useIsDarkTheme()
  const streaming = useMarkdownStreaming()
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    // Parsing and laying out a diagram per frame is the most expensive thing a
    // growing fence can do; the tail stays a code block until the message seals.
    if (streaming) {
      setSvg(null)
      return
    }
    let cancelled = false
    setFailed(false)
    void MermaidLoader.render(code, isDark ? 'dark' : 'default')
      .then((rendered) => {
        if (!cancelled) setSvg(rendered)
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(null)
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [code, isDark, streaming])

  if (streaming || failed || svg === null) {
    return <CodeBlock code={code} lang="mermaid" />
  }
  return <MermaidDiagram svg={svg} />
}
