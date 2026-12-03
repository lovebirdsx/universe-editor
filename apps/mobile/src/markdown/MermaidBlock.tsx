import { memo, useEffect, useState } from 'react'
import { MermaidLoader } from '@universe-editor/mermaid-runtime'
import { useResolvedTheme } from '../useResolvedTheme.js'
import { CodeFenceBlock } from './CodeFenceBlock.js'
import { MermaidDiagram } from './MermaidDiagram.js'
import { useMarkdownStreaming } from './markdownStreamingContext.js'

/**
 * Renders a ```mermaid fence as an SVG via the lazy-loaded mermaid runtime.
 * While the message is still streaming (only the growing tail node is gated by
 * MarkdownView) or when the diagram source is invalid, it falls back to the raw
 * code so the user still sees the diagram text. mermaid runs its SVG output
 * through DOMPurify (securityLevel 'strict'), so dangerouslySetInnerHTML is safe.
 */
export const MermaidBlock = memo(function MermaidBlock({ code }: { readonly code: string }) {
  const theme = useResolvedTheme()
  const streaming = useMarkdownStreaming()
  const [svg, setSvg] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    // Parsing and laying out a diagram per frame is the most expensive thing a
    // growing fence can do; the tail stays a code block until the message seals.
    if (streaming) {
      setSvg(null)
      return
    }
    let cancelled = false
    setFailed(false)
    void MermaidLoader.render(code, theme === 'dark' ? 'dark' : 'default')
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
  }, [attempt, code, streaming, theme])

  // The lazy chunk may fail to load while the phone is briefly offline; the
  // shared loader drops its cached promise so coming back online can retry.
  useEffect(() => {
    if (!failed) return
    const retry = (): void => setAttempt((value) => value + 1)
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [failed])

  if (streaming || failed || svg === null) {
    return <CodeFenceBlock code={code} lang="mermaid" />
  }
  return <MermaidDiagram svg={svg} />
})
