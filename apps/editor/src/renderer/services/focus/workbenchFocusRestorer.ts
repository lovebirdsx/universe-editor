import {
  IContextKeyService,
  IEditorGroupsService,
  ILayoutService,
  IStorageService,
  IViewDescriptorService,
  PartId,
  ViewContainerLocation,
  type IEditorGroup,
  type IViewsService,
} from '@universe-editor/platform'
import { isHTMLElementLike } from '@universe-editor/workbench-ui'
import { focusEditorInput, syncEditorFocusContext } from '../editor/editorFocus.js'
import { partIdForViewContainerLocation } from '../layout/viewContainerLocation.js'
import { currentWorkbenchDocumentOrUndefined } from '../windows/workbenchDocuments.js'
import { readPersistedViewFocus } from './viewFocusMemory.js'

export const EXPLORER_TREE_VIEW_ID = 'workbench.view.explorer.tree'
const EXPLORER_CONTAINER_ID = 'workbench.view.explorer'

export type RestoredWorkbenchFocusTarget = 'editor' | 'explorer' | 'view' | 'kept'

export interface IRestoredWorkbenchFocusResult {
  readonly target: RestoredWorkbenchFocusTarget
  readonly ok: boolean
  readonly groupId?: number
  readonly editorId?: string
  readonly viewId?: string
}

export async function restoreWorkbenchFocus(
  editorGroupsService: IEditorGroupsService,
  layoutService: ILayoutService,
  contextKeyService: IContextKeyService,
  viewsService: IViewsService,
  viewDescriptorService: IViewDescriptorService,
  storageService: IStorageService,
): Promise<IRestoredWorkbenchFocusResult> {
  const doc = currentWorkbenchDocumentOrUndefined()
  // Restoring focus must not steal it from an element the user already reached
  // inside the editor area (e.g. Ctrl+F's find input opened right after a
  // workspace switch) — the editor branch's goal is already met.
  if (isFocusInEditorArea(doc)) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'kept', ok: true }
  }

  const editorResult = await focusEditorIfAny(editorGroupsService, layoutService, contextKeyService)
  if (editorResult !== undefined) return editorResult

  // Without an editor, only dangling focus (body/documentElement) is restored.
  // Anything with a real owner — a part, a view, a panel, an overlay — is a
  // target the user already chose, and restore must not steal it.
  if (!isFocusDangling(doc)) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'kept', ok: true }
  }

  const persistedViewId = await readPersistedViewFocus(storageService)

  // Storage reads are async: focus or editor state may have changed meanwhile.
  const docAfterRead = currentWorkbenchDocumentOrUndefined()
  if (isFocusInEditorArea(docAfterRead)) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'kept', ok: true }
  }
  const lateEditorResult = await focusEditorIfAny(
    editorGroupsService,
    layoutService,
    contextKeyService,
  )
  if (lateEditorResult !== undefined) return lateEditorResult
  if (!isFocusDangling(docAfterRead)) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'kept', ok: true }
  }

  const attemptedViewIds = new Set<string>()
  if (persistedViewId !== undefined) {
    const container = viewDescriptorService.getViewContainerByViewId(persistedViewId)
    if (container) {
      const location =
        viewDescriptorService.getViewContainerLocation(container.id) ?? container.location
      const visible = layoutService.getVisible(partIdForViewContainerLocation(location))
      const activeContainer = viewsService.getActiveViewContainerId(location) === container.id
      const registered = viewDescriptorService
        .getViewsByContainer(container.id)
        .some((view) => view.id === persistedViewId)
      const collapsed = viewDescriptorService.getViewState(persistedViewId).collapsed === true
      if (visible && activeContainer && registered && !collapsed) {
        attemptedViewIds.add(persistedViewId)
        const result = await tryFocusView(persistedViewId, layoutService, contextKeyService)
        if (result !== undefined) return result
      }
    }
  }

  // No persisted view applies: restore the active side bar container (Explorer
  // or whichever view container the user left open, e.g. SCM/Search/Extensions).
  const activeSideBarId = viewsService.getActiveViewContainerId(ViewContainerLocation.SideBar)
  if (activeSideBarId !== undefined && activeSideBarId !== EXPLORER_CONTAINER_ID) {
    const view = viewDescriptorService
      .getViewsByContainer(activeSideBarId)
      .find(
        (candidate) =>
          !attemptedViewIds.has(candidate.id) &&
          viewDescriptorService.getViewState(candidate.id).collapsed !== true,
      )
    if (view) {
      const result = await tryFocusView(view.id, layoutService, contextKeyService)
      if (result !== undefined) return result
    }
  }

  const ok = await layoutService.focusView(EXPLORER_TREE_VIEW_ID, { source: 'restore' })
  syncEditorFocusContext(contextKeyService)
  return { target: 'explorer', ok }
}

function isFocusInEditorArea(doc: Document | undefined): boolean {
  const active = doc?.activeElement
  return isHTMLElementLike(active) && active.closest('[data-testid="part-editorArea"]') !== null
}

async function focusEditorIfAny(
  editorGroupsService: IEditorGroupsService,
  layoutService: ILayoutService,
  contextKeyService: IContextKeyService,
): Promise<IRestoredWorkbenchFocusResult | undefined> {
  const group = resolveGroupWithEditor(editorGroupsService)
  const editor = group?.activeEditor
  if (!group || !editor) return undefined

  if (editorGroupsService.activeGroup !== group) {
    // Restore never pulls another window forward; focus is placed explicitly below.
    group.preserveFocusOnActivation?.(true)
    editorGroupsService.activateGroup(group)
  }
  let ok = focusEditorInput(editor, contextKeyService, group.id)
  if (!ok) ok = await layoutService.focusPart(PartId.EditorArea, { source: 'restore' })
  syncEditorFocusContext(contextKeyService)
  return { target: 'editor', ok, groupId: group.id, editorId: editor.id }
}

async function tryFocusView(
  viewId: string,
  layoutService: ILayoutService,
  contextKeyService: IContextKeyService,
): Promise<IRestoredWorkbenchFocusResult | undefined> {
  const ok = await layoutService.focusView(viewId, { source: 'restore' })
  if (ok) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'view', ok: true, viewId }
  }
  // A focus change during the wait wins over the failed restore target.
  if (!isFocusDangling(currentWorkbenchDocumentOrUndefined())) {
    syncEditorFocusContext(contextKeyService)
    return { target: 'kept', ok: true }
  }
  return undefined
}

function isFocusDangling(doc: Document | undefined): boolean {
  if (!doc) return true
  const active = doc.activeElement
  return active === null || active === doc.body || active === doc.documentElement
}

function resolveGroupWithEditor(
  editorGroupsService: IEditorGroupsService,
): IEditorGroup | undefined {
  const active = editorGroupsService.activeGroup
  if (active.activeEditor) return active
  return editorGroupsService.groups.find((group) => group.activeEditor)
}
