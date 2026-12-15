import { useCallback, useEffect } from 'react'
import {
  IDialogService,
  ILayoutService,
  IThemeService,
  PartId,
  LifecyclePhase,
  mark,
  markAsSingleton,
} from '@universe-editor/platform'
import type { LifecycleService, InstantiationService, LayoutSizes } from '@universe-editor/platform'
import { PerfMarks } from '../../shared/perf/marks.js'
import { ServicesContext, useService, useObservable } from './useService.js'
import { useGlobalKeybindingHandler } from './useGlobalKeybindingHandler.js'
import { useVimDispatcher } from './vim/useVimDispatcher.js'
import { useWorkbenchVimFallback } from './vim/useWorkbenchVimFallback.js'
import { VimWhichKey } from './vim/VimWhichKey.js'
import {
  DragSessionProvider,
  OwnerDocumentProvider,
  ResizeSeamDragGuard,
} from '@universe-editor/workbench-ui'
import { AuxiliaryWindowHost } from './windows/AuxiliaryWindowHost.js'
import { WorkbenchLayout } from './layout/WorkbenchLayout.js'
import { TitleBar } from './titlebar/TitleBar.js'
import { ActivityBar } from './activitybar/ActivityBar.js'
import { PaneCompositePart } from './paneComposite/PaneCompositePart.js'
import {
  sideBarConfig,
  secondarySideBarConfig,
  panelConfig,
} from './paneComposite/paneCompositeConfigs.js'
import { EditorArea } from './editor/EditorArea.js'
import { StatusBar } from './statusbar/StatusBar.js'
import { QuickInputPortal } from './quickinput/QuickInput.js'
import { DialogHost } from './dialog/DialogHost.js'
import type { RendererDialogService } from '../services/dialog/RendererDialogService.js'
import { NotificationsToast } from './notification/NotificationsToast.js'
import { NotificationsCenter } from './notification/NotificationsCenter.js'
import { ProgressDialogHost } from './progress/ProgressDialogHost.js'
import { LinkDetailsHost } from './linkDetails/LinkDetailsHost.js'
import { FocusRestoreFallbackProvider } from './focus/FocusRestoreFallback.js'

interface WorkbenchProps {
  instantiation: InstantiationService
  lifecycle: LifecycleService
}

/**
 * Mirror VSCode's `file-icons-enabled` container gate: the icon-theme
 * stylesheet only matches under `.show-file-icons`, toggled on `document.body`
 * by the active file icon theme (any theme with an id enables icons; the "None"
 * choice removes the gate and hides all file icons).
 */
function useFileIconsEnabledGate(): void {
  const themeService = useService(IThemeService)
  useEffect(() => {
    const apply = (): void => {
      document.body.classList.toggle('show-file-icons', themeService.getFileIconTheme().id !== '')
    }
    apply()
    const d = markAsSingleton(themeService.onDidFileIconThemeChange(apply))
    return () => d.dispose()
  }, [themeService])
}

function WorkbenchShell() {
  useGlobalKeybindingHandler(document)
  useVimDispatcher(document)
  useWorkbenchVimFallback(document)
  useFileIconsEnabledGate()

  const layoutService = useService(ILayoutService)
  const dialogService = useService(IDialogService) as RendererDialogService
  const visible = useObservable(layoutService.visible)
  const sizes = useObservable(layoutService.sizes)
  const panelMaximized = useObservable(layoutService.panelMaximized)
  const sidebarVisible = visible[PartId.SideBar]
  const secondarySidebarVisible = visible[PartId.SecondarySideBar]
  const panelVisible = visible[PartId.Panel]
  const activityBarVisible = visible[PartId.ActivityBar]

  // Look up Parts registered by main.tsx's bootstrap. Parts are singletons —
  // they live for the lifetime of the workbench, so this lookup happens once.
  const activityBarPart = layoutService.getPart(PartId.ActivityBar)
  const sideBarPart = layoutService.getPart(PartId.SideBar)
  const secondarySideBarPart = layoutService.getPart(PartId.SecondarySideBar)
  const editorAreaPart = layoutService.getPart(PartId.EditorArea)
  const panelPart = layoutService.getPart(PartId.Panel)
  const statusBarPart = layoutService.getPart(PartId.StatusBar)

  const onSidebarResize = useCallback(
    (px: number) => layoutService.setSize('sidebar' satisfies keyof LayoutSizes, px),
    [layoutService],
  )
  const onSecondarySidebarResize = useCallback(
    (px: number) => layoutService.setSize('secondarySidebar' satisfies keyof LayoutSizes, px),
    [layoutService],
  )
  const onPanelResize = useCallback(
    (px: number) => layoutService.setSize('panel' satisfies keyof LayoutSizes, px),
    [layoutService],
  )

  return (
    <>
      <ResizeSeamDragGuard />
      <WorkbenchLayout
        sidebarVisible={sidebarVisible}
        secondarySidebarVisible={secondarySidebarVisible}
        panelVisible={panelVisible}
        panelMaximized={panelMaximized}
        activitybarVisible={activityBarVisible}
        sizes={sizes}
        onSidebarResize={onSidebarResize}
        onSecondarySidebarResize={onSecondarySidebarResize}
        onPanelResize={onPanelResize}
        titlebar={<TitleBar />}
        activitybar={<ActivityBar part={activityBarPart} />}
        sidebar={<PaneCompositePart part={sideBarPart} config={sideBarConfig} />}
        secondarySidebar={
          <PaneCompositePart part={secondarySideBarPart} config={secondarySideBarConfig} />
        }
        editor={<EditorArea part={editorAreaPart} />}
        panel={<PaneCompositePart part={panelPart} config={panelConfig} />}
        statusbar={<StatusBar part={statusBarPart} />}
      />
      <AuxiliaryWindowHost />
      <QuickInputPortal />
      <DialogHost service={dialogService} />
      <NotificationsToast />
      <NotificationsCenter />
      <ProgressDialogHost />
      <LinkDetailsHost />
      <VimWhichKey />
    </>
  )
}

export function Workbench({ instantiation, lifecycle }: WorkbenchProps) {
  useEffect(() => {
    lifecycle.setPhase(LifecyclePhase.Restored)
    mark(PerfMarks.rendererDidRestoreEditors)
    const id = requestIdleCallback(() => lifecycle.setPhase(LifecyclePhase.Eventually))
    return () => cancelIdleCallback(id)
  }, [lifecycle])

  return (
    <ServicesContext.Provider value={instantiation}>
      {/* Tabs dragged across windows share one payload: auxiliary trees are
          portals inside this provider, so the context reaches them. The
          owner-document provider defaults every overlay to the main document;
          each auxiliary portal re-provides its own document below. */}
      <OwnerDocumentProvider targetDocument={document}>
        <FocusRestoreFallbackProvider>
          <DragSessionProvider>
            <WorkbenchShell />
          </DragSessionProvider>
        </FocusRestoreFallbackProvider>
      </OwnerDocumentProvider>
    </ServicesContext.Provider>
  )
}
