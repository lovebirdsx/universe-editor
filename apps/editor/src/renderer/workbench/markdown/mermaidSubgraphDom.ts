/*---------------------------------------------------------------------------------------------
 *  DOM markers for collapsible Mermaid subgraphs. Mermaid renders a collapsed
 *  subgraph as a node (`<renderId>-<subgraphId>`) whose rect carries
 *  `.collapsed-group`, and an expanded subgraph as a `<renderId>-<subgraphId>`
 *  cluster with a `.cluster-label` title. Mark those hosts after each SVG
 *  commit so clicks, keyboard and link hints can drive the toggle.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import type { MermaidSubgraphInfo } from '@universe-editor/mermaid-runtime'
import { isElementLike } from '@universe-editor/workbench-ui'

export const MERMAID_SUBGRAPH_TOGGLE_ATTR = 'data-mermaid-subgraph-toggle'
export const MERMAID_SUBGRAPH_VIEW_ATTR = 'data-mermaid-subgraph-view'
export const MERMAID_SUBGRAPH_TOGGLE_SELECTOR = `[${MERMAID_SUBGRAPH_TOGGLE_ATTR}]`

const COLLAPSED_GROUP_CLASS = 'collapsed-group'
const CLUSTER_LABEL_CLASS = 'cluster-label'

export function resolveMermaidSubgraphToggleTarget(target: EventTarget | null): Element | null {
  return isElementLike(target) ? target.closest(MERMAID_SUBGRAPH_TOGGLE_SELECTOR) : null
}

export function markMermaidSubgraphToggles(
  root: HTMLElement,
  subgraphs: readonly MermaidSubgraphInfo[],
): void {
  clearToggleAttributes(root)
  if (subgraphs.length === 0) return
  const svgRoot = root.querySelector('svg')
  if (svgRoot === null) return
  const diagramId = svgRoot.getAttribute('id') ?? ''
  const byId = new Map<string, Element>()
  for (const el of svgRoot.querySelectorAll('[id]')) {
    const domId = el.getAttribute('id')
    if (domId !== null && !byId.has(domId)) byId.set(domId, el)
  }
  for (const subgraph of subgraphs) {
    if (!subgraph.addressable) continue
    const host = findSubgraphHost(byId, diagramId, subgraph.id)
    if (host === undefined) continue
    const target = selectToggleTarget(host, subgraph.view)
    if (target === null) continue
    applyToggleAttributes(target, subgraph)
  }
}

function clearToggleAttributes(root: HTMLElement): void {
  for (const el of root.querySelectorAll(MERMAID_SUBGRAPH_TOGGLE_SELECTOR)) {
    el.removeAttribute(MERMAID_SUBGRAPH_TOGGLE_ATTR)
    el.removeAttribute(MERMAID_SUBGRAPH_VIEW_ATTR)
    el.removeAttribute('role')
    el.removeAttribute('tabindex')
    el.removeAttribute('aria-expanded')
    el.removeAttribute('aria-label')
    el.removeAttribute('data-tooltip')
  }
}

function findSubgraphHost(
  byId: ReadonlyMap<string, Element>,
  diagramId: string,
  id: string,
): Element | undefined {
  if (diagramId.length > 0) {
    const exact = byId.get(`${diagramId}-${id}`)
    if (exact !== undefined) return exact
  }
  for (const [domId, el] of byId) {
    if (domId === id || domId.endsWith(`-${id}`)) return el
  }
  return undefined
}

function selectToggleTarget(host: Element, view: MermaidSubgraphInfo['view']): Element | null {
  if (view === 'collapsed') {
    return host.querySelector(`.${COLLAPSED_GROUP_CLASS}`) === null ? null : host
  }
  return host.querySelector(`.${CLUSTER_LABEL_CLASS}`)
}

function applyToggleAttributes(target: Element, subgraph: MermaidSubgraphInfo): void {
  const title = subgraph.title.length > 0 ? subgraph.title : subgraph.id
  const label =
    subgraph.view === 'collapsed'
      ? localize('markdown.mermaid.expandSubgraph', 'Expand subgraph {title}', { title })
      : localize('markdown.mermaid.collapseSubgraph', 'Collapse subgraph {title}', { title })
  target.setAttribute(MERMAID_SUBGRAPH_TOGGLE_ATTR, subgraph.id)
  target.setAttribute(MERMAID_SUBGRAPH_VIEW_ATTR, subgraph.view)
  target.setAttribute('role', 'button')
  target.setAttribute('tabindex', '0')
  target.setAttribute('aria-expanded', subgraph.view === 'collapsed' ? 'false' : 'true')
  target.setAttribute('aria-label', label)
  target.setAttribute('data-tooltip', label)
}
