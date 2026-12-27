import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const editorPkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf-8'),
) as { version: string }

const monacoStub = fileURLToPath(new URL('./test-stubs/monaco-editor.ts', import.meta.url))
const workerStub = fileURLToPath(new URL('./test-stubs/monaco-worker.ts', import.meta.url))
const standaloneServicesStub = fileURLToPath(
  new URL('./test-stubs/monaco-standalone-services.ts', import.meta.url),
)
const instantiationStub = fileURLToPath(
  new URL('./test-stubs/monaco-instantiation.ts', import.meta.url),
)
const hoverDelegateFactoryStub = fileURLToPath(
  new URL('./test-stubs/monaco-hover-delegate-factory.ts', import.meta.url),
)
const hoverStub = fileURLToPath(new URL('./test-stubs/monaco-hover.ts', import.meta.url))

// StrictMode (dev-only double-invoked effects) is on by default for renderer DOM
// tests, mirroring the root StrictMode in src/renderer/main.tsx.

// renderer 测试中真正依赖 DOM/Monaco 的 .test.ts。其余 .test.ts 跑在更快的
// renderer-node（纯 node、无 react 插件、无 Monaco 预热）。新增同类文件若漏加，
// 会在 node 环境直接 fail loud，不会静默劣化。
const rendererDomTests = [
  'src/renderer/workbench/editor/monaco/__tests__/overrideServicesInit.test.ts',
  'src/renderer/workbench/editor/monaco/__tests__/contextKeyServiceMultiWindow.test.ts',
  'src/renderer/workbench/editor/monaco/__tests__/attachEditorContextMenu.test.ts',
  'src/renderer/workbench/editor/monaco/__tests__/attachDiffContextMenu.test.ts',
  'src/renderer/workbench/panel/terminal/__tests__/terminalClipboard.test.ts',
  'src/renderer/actions/__tests__/agentActions.test.ts',
  'src/renderer/actions/__tests__/agentPromptActions.test.ts',
  'src/renderer/actions/__tests__/editorActions.test.ts',
  'src/renderer/actions/__tests__/scmResourceActions.test.ts',
  'src/renderer/actions/__tests__/historyActions.test.ts',
  'src/renderer/actions/__tests__/historyActions.docNav.test.ts',
  'src/renderer/actions/__tests__/navigateActions.emptyGroup.test.ts',
  'src/renderer/actions/__tests__/preferencesActions.test.ts',
  'src/renderer/contributions/__tests__/AgentFontContribution.test.ts',
  'src/renderer/contributions/__tests__/AutoSaveContribution.test.ts',
  'src/renderer/contributions/__tests__/FocusContextKeyContribution.test.ts',
  'src/renderer/contributions/__tests__/PeekNavigationContribution.test.ts',
  'src/renderer/contributions/__tests__/peekTreeVimSurface.test.ts',
  'src/renderer/contributions/__tests__/ScmBlameContribution.test.ts',
  'src/renderer/contributions/__tests__/SwarmReviewNotificationContribution.test.ts',
  'src/renderer/contributions/__tests__/WindowTitleContribution.test.ts',
  'src/renderer/contributions/__tests__/WorkspaceFocusRestoreContribution.test.ts',
  'src/renderer/contributions/__tests__/DocumentSyncContribution.modelKey.test.ts',
  'src/renderer/contributions/__tests__/WorkbenchFontContribution.test.ts',
  'src/renderer/services/acp/session/__tests__/acpChatWidgetService.test.ts',
  'src/renderer/services/editor/__tests__/ClosedEditorsService.test.ts',
  'src/renderer/services/editor/__tests__/FileEditorInput.externalChange.test.ts',
  'src/renderer/services/editor/__tests__/DiffEditorInput.test.ts',
  'src/renderer/services/editor/__tests__/SwarmDiffEditorInput.test.ts',
  'src/renderer/services/editor/__tests__/WebviewDiffInput.test.ts',
  'src/renderer/services/editor/__tests__/FileEditorInput.test.ts',
  'src/renderer/services/editor/__tests__/openPreviewInGroup.test.ts',
  'src/renderer/services/editor/__tests__/activateGroupAndFocus.test.ts',
  'src/renderer/services/editor/__tests__/editorFocus.test.ts',
  'src/renderer/services/focus/__tests__/workbenchFocusRestorer.test.ts',
  'src/renderer/services/focus/__tests__/searchViewFocusLink.test.ts',
  'src/renderer/services/focus/__tests__/RendererFocusTrackerService.test.ts',
  'src/renderer/services/focus/__tests__/focusPulse.test.ts',
  'src/renderer/workbench/__tests__/domUtils.test.ts',
  'src/renderer/services/layout/__tests__/LayoutService.parts.test.ts',
  'src/renderer/services/editor/__tests__/UntitledEditorInput.test.ts',
  'src/renderer/services/windows/__tests__/auxiliaryEditorWindowService.test.ts',
  'src/renderer/services/extensions/__tests__/MainThreadEditor.untitled.test.ts',
  'src/renderer/services/extensions/__tests__/MainThreadEditor.decorations.test.ts',
  'src/renderer/services/extensions/__tests__/MainThreadWindow.test.ts',
  'src/renderer/services/sessionSwitcher/__tests__/RendererSessionsService.test.ts',
  'src/renderer/services/terminal/__tests__/TerminalXtermService.test.ts',
  'src/renderer/services/themes/__tests__/workbenchThemeService.test.ts',
  'src/renderer/workbench/editor/__tests__/MonacoModelRegistry.test.ts',
  'src/renderer/workbench/editor/__tests__/editorMouseNavigation.test.ts',
  'src/renderer/workbench/editor/__tests__/mergeEditorFocus.test.ts',
  'src/renderer/services/output/__tests__/OutputModelService.test.ts',
  'src/renderer/services/search/__tests__/saveReplacedFile.test.ts',
  'src/renderer/services/search/__tests__/openEditorSearch.test.ts',
  'src/renderer/services/usage/__tests__/SubscriptionUsageService.test.ts',
  'src/renderer/workbench/markdown/__tests__/markdownAnchors.test.ts',
  'src/renderer/workbench/editor/__tests__/previewBlockMapping.test.ts',
  'src/renderer/workbench/markdown/linkContextMenu/__tests__/markdownLinkContext.test.ts',
  'src/renderer/workbench/agents/__tests__/messageImage.test.ts',
  'src/renderer/workbench/agents/__tests__/messageImageCopy.test.ts',
  'src/renderer/workbench/agents/__tests__/slotCaptureTarget.test.ts',
]

const rendererDomInclude = ['src/renderer/**/*.test.tsx', ...rendererDomTests]

const monacoAlias = {
  resolve: {
    alias: [
      { find: /^monaco-editor\/esm\/.+\?worker$/, replacement: workerStub },
      {
        find: 'monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js',
        replacement: standaloneServicesStub,
      },
      {
        find: 'monaco-editor/esm/vs/platform/instantiation/common/instantiation.js',
        replacement: instantiationStub,
      },
      {
        find: 'monaco-editor/esm/vs/base/browser/ui/hover/hoverDelegateFactory.js',
        replacement: hoverDelegateFactoryStub,
      },
      {
        find: 'monaco-editor/esm/vs/platform/hover/browser/hover.js',
        replacement: hoverStub,
      },
      { find: /^monaco-editor$/, replacement: monacoStub },
    ],
  },
}

export default defineConfig({
  test: {
    globalSetup: ['@universe-editor/temp-root/vitest-setup'],
    // reporter 只读根配置的 silent（this.ctx.config.silent），project 级设置不生效
    silent: 'passed-only',
    projects: [
      {
        define: { __APP_VERSION__: JSON.stringify(editorPkg.version) },
        test: {
          name: 'main',
          environment: 'node',
          include: ['src/main/**/*.test.ts', 'src/shared/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'renderer-node',
          environment: 'node',
          include: ['src/renderer/**/*.test.ts'],
          exclude: rendererDomTests,
        },
      },
      {
        plugins: [react()],
        ...monacoAlias,
        test: {
          name: 'renderer-dom',
          environment: 'happy-dom',
          include: rendererDomInclude,
          setupFiles: ['./vitest.renderer-setup.ts', './vitest.renderer-strict-setup.ts'],
        },
      },
    ],
  },
})
