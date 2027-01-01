/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Mermaid loader — lazy-loads the `mermaid` package on demand so it stays in a
 *  separate chunk and never weighs on the initial bundle. Shared by the editor
 *  renderer and the phone PWA; loading is only triggered when a rendered markdown
 *  document actually contains a ```mermaid block.
 *--------------------------------------------------------------------------------------------*/

import type { Mermaid } from 'mermaid'
import { injectMermaidLabelIsolation } from './mermaidLabelIsolation.js'
import { prepareMermaidSource } from './mermaidSource.js'

export type MermaidTheme = 'dark' | 'default'

export interface MermaidModule {
  readonly default: Mermaid
}

export type MermaidImporter = () => Promise<MermaidModule>

export interface MermaidLoaderApi {
  /** Loads and initializes mermaid; a failed import is retried on the next call. */
  ensureInitialized(): Promise<void>
  /** Renders `code` to an SVG string. Throws on a mermaid syntax error. */
  render(code: string, theme: MermaidTheme): Promise<string>
}

export function createMermaidLoader(importMermaid: MermaidImporter): MermaidLoaderApi {
  let instance: Mermaid | undefined
  let loading: Promise<Mermaid> | undefined

  function load(): Promise<Mermaid> {
    if (instance !== undefined) return Promise.resolve(instance)
    if (loading === undefined) {
      const attempt = importMermaid().then((mod) => {
        const mermaid = mod.default
        // securityLevel 'strict' is the default; it encodes tags in labels and
        // disables click interactions, and mermaid runs its SVG output through
        // DOMPurify — safe for untrusted diagram text.
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
        instance = mermaid
        return mermaid
      })
      // A transient import failure (phone briefly offline, chunk fetch error)
      // must not poison the singleton: drop it so the next render retries.
      attempt.catch(() => {
        if (loading === attempt) loading = undefined
      })
      loading = attempt
    }
    return loading
  }

  // mermaid.render() creates temporary measurement nodes keyed by the render id and
  // calls removeExistingElements on entry — so two renders sharing an id (e.g. React
  // StrictMode's double-invoke, or several diagrams rendering at once) delete each
  // other's measurement nodes mid-flight and produce empty diagrams (pie is the most
  // sensitive, as it leans on getBBox text measurement). Guard both: a per-call
  // unique id so ids never collide, and a serial queue so renders never overlap.
  let renderSeq = 0
  let queue: Promise<unknown> = Promise.resolve()

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task)
    // Keep the chain alive regardless of individual outcomes.
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return {
    async ensureInitialized(): Promise<void> {
      await load()
    },
    async render(code: string, theme: MermaidTheme): Promise<string> {
      return enqueue(async () => {
        const mermaid = await load()
        // mermaid config is global; re-applying the theme before each render keeps
        // every diagram in sync with the active colour theme.
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme })
        const id = `mermaid-render-${renderSeq++}`
        const { svg } = await mermaid.render(id, prepareMermaidSource(code))
        return injectMermaidLabelIsolation(svg)
      })
    },
  }
}

export const MermaidLoader: MermaidLoaderApi = createMermaidLoader(() => import('mermaid'))
