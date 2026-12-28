/*---------------------------------------------------------------------------------------------
 *  Presentation lifecycle for one Mermaid block. A display artifact is owned by
 *  the block until the DOM showing it has been replaced or removed, so an idle
 *  artifact with render-scoped ids is never handed to two live blocks. Cache hits
 *  are taken in a layout effect, letting React replace the source block before
 *  the browser paints; misses keep any current diagram visible until the new
 *  render arrives.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  MermaidLoader,
  parseMermaidSubgraphs,
  type MermaidTheme,
} from '@universe-editor/mermaid-runtime'
import {
  MermaidRenderCache,
  mermaidRenderKey,
  type MermaidRenderArtifact,
  type MermaidRenderLease,
  type MermaidRenderLeaseHold,
  type MermaidRenderPool,
} from './mermaidRenderCache.js'

export type MermaidSourceRenderer = (source: string, theme: MermaidTheme) => Promise<string>

export interface MermaidPresentationOptions {
  readonly pool?: MermaidRenderPool
  readonly render?: MermaidSourceRenderer
}

export interface MermaidPresentationState {
  readonly artifact: MermaidRenderArtifact | null
  readonly failed: boolean
}

function renderWithLoader(source: string, theme: MermaidTheme): Promise<string> {
  return MermaidLoader.render(source, theme)
}

function createArtifact(source: string, theme: MermaidTheme, svg: string): MermaidRenderArtifact {
  return {
    key: mermaidRenderKey(source, theme),
    source,
    theme,
    svg,
    subgraphs: parseMermaidSubgraphs(source),
  }
}

export function useMermaidPresentation(
  source: string,
  theme: MermaidTheme,
  streaming: boolean,
  options?: MermaidPresentationOptions,
): MermaidPresentationState {
  const poolRef = useRef(options?.pool ?? MermaidRenderCache)
  const renderRef = useRef(options?.render ?? renderWithLoader)
  const key = mermaidRenderKey(source, theme)
  const desiredRef = useRef({ key, source, theme, streaming })
  desiredRef.current = { key, source, theme, streaming }

  const [artifact, setArtifact] = useState<MermaidRenderArtifact | null>(null)
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const artifactRef = useRef(artifact)
  artifactRef.current = artifact

  const ownedRef = useRef(new Map<MermaidRenderArtifact, MermaidRenderLease>())
  const displayedRef = useRef<MermaidRenderArtifact | null>(null)
  const suspendedRef = useRef<Map<MermaidRenderArtifact, MermaidRenderLeaseHold> | null>(null)
  const requestRef = useRef(0)

  const holdLease = useCallback((lease: MermaidRenderLease) => {
    ownedRef.current.set(lease.artifact, lease)
  }, [])

  const releaseOwned = useCallback((target: MermaidRenderArtifact) => {
    const lease = ownedRef.current.get(target)
    if (lease === undefined) return
    ownedRef.current.delete(target)
    lease.release()
  }, [])

  // The previous diagram may stay mounted while its replacement renders. Its
  // lease ends only after the commit that removed it from the DOM.
  useLayoutEffect(() => {
    const previous = displayedRef.current
    if (previous === artifact) return
    displayedRef.current = artifact
    if (previous !== null) releaseOwned(previous)
  }, [artifact, releaseOwned])

  // Deleted fibers run layout cleanups before a replacement mounts in the same
  // commit, so suspend hands the artifact over synchronously instead of waiting
  // for passive cleanup; it only reaches the idle pool after this commit.
  useLayoutEffect(() => {
    return () => {
      const suspended = new Map<MermaidRenderArtifact, MermaidRenderLeaseHold>()
      for (const lease of ownedRef.current.values()) {
        suspended.set(lease.artifact, lease.suspend())
      }
      ownedRef.current.clear()
      displayedRef.current = null
      suspendedRef.current = suspended
    }
  }, [])

  useLayoutEffect(() => {
    const suspended = suspendedRef.current
    if (suspended !== null) {
      suspendedRef.current = null
      if (!desiredRef.current.streaming) {
        for (const hold of suspended.values()) {
          const lease = hold.resume()
          if (lease !== undefined) holdLease(lease)
        }
      }
    }
    const request = ++requestRef.current
    if (streaming) {
      setFailedKey(null)
      setArtifact(null)
      return
    }

    setFailedKey(null)
    const current = artifactRef.current
    if (current !== null && current.key === key && ownedRef.current.has(current)) return
    // A layout effect may be replayed (StrictMode) before its state update
    // commits; the lease already held for this key is still the right display.
    for (const lease of ownedRef.current.values()) {
      if (lease.artifact.key !== key) continue
      setArtifact(lease.artifact)
      return
    }

    const cached = poolRef.current.acquireIdle(key)
    if (cached !== undefined) {
      holdLease(cached)
      setArtifact(cached.artifact)
      return
    }

    const isCurrent = (): boolean =>
      requestRef.current === request &&
      !desiredRef.current.streaming &&
      desiredRef.current.key === key

    const startSource = source
    const startTheme = theme
    void (async () => {
      try {
        const svg = await renderRef.current(startSource, startTheme)
        const rendered = createArtifact(startSource, startTheme, svg)
        if (!isCurrent()) {
          poolRef.current.adopt(rendered).release()
          return
        }
        const lease = poolRef.current.adopt(rendered)
        holdLease(lease)
        setArtifact(rendered)
      } catch {
        if (!isCurrent()) return
        setFailedKey(key)
        setArtifact(null)
      }
    })()

    return () => {
      if (requestRef.current === request) requestRef.current += 1
    }
  }, [key, source, theme, streaming, holdLease])

  return { artifact, failed: failedKey === key }
}
