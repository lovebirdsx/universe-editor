/*---------------------------------------------------------------------------------------------
 *  Workbench document registry.
 *
 *  Editor groups can now render into auxiliary windows. DOM-derived helpers that
 *  live outside DI (`editorFocus`, focus reconcile, drag cleanup) still need to
 *  know which documents make up the workbench and which one is focused, so the
 *  window registry publishes that here as a tiny module-level view.
 *--------------------------------------------------------------------------------------------*/

import {
  Emitter,
  markAsSingleton,
  toDisposable,
  type Event,
  type IDisposable,
} from '@universe-editor/platform'

const documents = new Set<Document>()
let activeDocument: Document | undefined
const onDidAddDocumentEmitter = new Emitter<Document>()
const onDidRemoveDocumentEmitter = new Emitter<Document>()
const onDidChangeActiveDocumentEmitter = new Emitter<Document | undefined>()

/** Fires for every registered workbench document (main first, then aux). */
export const onDidAddWorkbenchDocument: Event<Document> = onDidAddDocumentEmitter.event
export const onDidRemoveWorkbenchDocument: Event<Document> = onDidRemoveDocumentEmitter.event
/**
 * Fires when the document that owns keyboard input changes (native window
 * focus, input delivered to another window, aux close falling back to main).
 * Focus-derived global state must re-derive from this, because switching OS
 * windows never delivers a `focusout` to the old document. Programmatic focus
 * in a background document is not an ownership change.
 */
export const onDidChangeActiveWorkbenchDocument: Event<Document | undefined> =
  onDidChangeActiveDocumentEmitter.event

function assignActiveDocument(next: Document | undefined): void {
  // Compare the *effective* active document: before the registry boots (and in
  // DOM-less tests) `currentWorkbenchDocumentOrUndefined()` falls back to the
  // global document, so re-assigning it must not fire a spurious change.
  const previous = currentWorkbenchDocumentOrUndefined()
  activeDocument = next
  const current = currentWorkbenchDocumentOrUndefined()
  if (previous !== current) onDidChangeActiveDocumentEmitter.fire(current)
}

export function registerWorkbenchDocument(doc: Document): IDisposable {
  const added = !documents.has(doc)
  documents.add(doc)
  if (documents.size === 1) assignActiveDocument(doc)
  if (added) onDidAddDocumentEmitter.fire(doc)
  // The registration outlives React unmount (windows close with the service),
  // so tell the leak tracker it is intentionally rooted at module scope.
  return markAsSingleton(
    toDisposable(() => {
      // 先注销再广播：监听方（焦点跟踪/派生键）要在一致的注册表状态下重算，
      // 否则会读到正在销毁的文档仍是 active。
      const wasActive = activeDocument === doc
      documents.delete(doc)
      if (wasActive) {
        const first = documents.values().next()
        assignActiveDocument(first.done ? undefined : first.value)
      }
      onDidRemoveDocumentEmitter.fire(doc)
    }),
  )
}

export function setActiveWorkbenchDocument(doc: Document): void {
  if (!documents.has(doc)) return
  assignActiveDocument(doc)
}

/**
 * Active workbench document, or the global one before the registry booted.
 * Returns `undefined` in a DOM-less (renderer-node test) environment.
 */
export function currentWorkbenchDocumentOrUndefined(): Document | undefined {
  return activeDocument ?? (typeof document === 'undefined' ? undefined : document)
}

/** Whether `doc` is the document that currently owns keyboard input. */
export function isWorkbenchDocumentActive(doc: Document | undefined): boolean {
  return doc === currentWorkbenchDocumentOrUndefined()
}

/**
 * Whether `el` is focused in the active workbench document. Background windows
 * keep their last `activeElement`, so element-level focus alone is stale after
 * an OS window switch.
 */
export function isElementFocusedInActiveDocument(el: Element | null | undefined): boolean {
  if (!el) return false
  const doc = el.ownerDocument
  if (!doc) return false
  return isWorkbenchDocumentActive(doc) && el.contains(doc.activeElement)
}

/** Focused workbench document, falling back to the main document. */
export function getActiveWorkbenchDocument(): Document {
  return currentWorkbenchDocumentOrUndefined() ?? document
}

export function getWorkbenchDocuments(): readonly Document[] {
  return [...documents]
}

/**
 * `doc` when it is still a live workbench document, otherwise the main document.
 * Used for UI routed by an origin captured earlier (notifications, progress):
 * a closed auxiliary window must not keep receiving it, and the active window is
 * not necessarily where it belongs.
 */
export function workbenchDocumentOrMain(doc: Document | undefined): Document | undefined {
  if (doc !== undefined && documents.has(doc)) return doc
  return typeof document === 'undefined' ? undefined : document
}

/** Find the workbench document that owns `node` (used for anchor-based overlays). */
export function getDocumentForNode(node: Node | null | undefined): Document {
  return node?.ownerDocument ?? getActiveWorkbenchDocument()
}
