import {
  Separator,
  SubmenuAction,
  toAction,
  type IAction,
} from 'monaco-editor/esm/vs/base/common/actions.js'
import { IMenuService, MenuId } from 'monaco-editor/esm/vs/platform/actions/common/actions.js'
import { IContextMenuService } from 'monaco-editor/esm/vs/platform/contextview/browser/contextView.js'
import { IContextKeyService as MonacoContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/common/contextkey.js'
import { IKeybindingService } from 'monaco-editor/esm/vs/platform/keybinding/common/keybinding.js'
import {
  KeybindingsRegistry,
  type ICommandService,
  type IContextKeyService,
} from '@universe-editor/platform'
import {
  isSymbolNavigationAction,
  type SymbolNavigationContext,
} from '../../../actions/gotoLocationActions.js'
import { resolveActiveShortcut } from '../../titlebar/keybindingFormat.js'
import { getEditorKeybindingContext } from './editorKeybindingContext.js'
import { invokeInMonacoEditorContext } from './monacoEditorContext.js'
import { monacoWorkbenchLayoutService } from './monacoWorkbenchLayoutService.js'
import type { monaco } from './MonacoLoader.js'

type NavigationHandler = (command: string) => () => unknown
type KeyLabel = { getLabel(): string | null }
type Anchor = { x: number; y: number }

export function adaptDiffMenuActions(
  actions: readonly IAction[],
  navigation: NavigationHandler | undefined,
): IAction[] {
  const result: IAction[] = []
  let separator: Separator | undefined
  for (let action of actions) {
    if (action instanceof Separator) {
      separator = action
      continue
    }
    if (action instanceof SubmenuAction) {
      const children = adaptDiffMenuActions(action.actions, navigation)
      if (!children.length) continue
      action = new SubmenuAction(action.id, action.label, children)
    } else if (isSymbolNavigationAction(action.id)) {
      if (!navigation) continue
      action = toAction({
        id: action.id,
        label: action.label,
        enabled: action.enabled,
        run: navigation(action.id),
      })
    }
    if (separator && result.length) result.push(separator)
    separator = undefined
    result.push(action)
  }
  return result
}

export function showDiffSymbolContextMenu(
  target: SymbolNavigationContext,
  canNavigate: boolean,
  anchor: Anchor,
  keyboard: boolean,
  commands: ICommandService,
  context: IContextKeyService,
): void {
  const node = target.editor.getDomNode()
  if (!node) return
  invokeInMonacoEditorContext(target.editor, (accessor) => {
    const menu = accessor.get<{
      getMenuActions(
        id: unknown,
        scopedContext: unknown,
        options: { arg: monaco.Uri },
      ): [string, IAction[]][]
    }>(IMenuService)
    const keys = accessor.get<{ lookupKeybinding(id: string): KeyLabel | undefined }>(
      IKeybindingService,
    )
    const popup = accessor.get<{
      showContextMenu(options: {
        domForShadowRoot: HTMLElement
        getAnchor(): Anchor
        getActions(): IAction[]
        getKeyBinding(action: IAction): KeyLabel | undefined
        autoSelectFirstItem: boolean
      }): void
    }>(IContextMenuService)
    const groups = menu.getMenuActions(
      MenuId.EditorContext,
      accessor.get(MonacoContextKeyService),
      {
        arg: target.model.uri,
      },
    )
    const labels = new Map<string, KeyLabel>()
    const bindings = KeybindingsRegistry.getAllKeybindings()
    const keybindingContext = getEditorKeybindingContext(context, node)
    const navigation = (id: string) => {
      const label = resolveActiveShortcut(id, keybindingContext, bindings)
      if (label) labels.set(id, { getLabel: () => label })
      return () => commands.executeCommand(id, target)
    }
    const actions = adaptDiffMenuActions(
      Separator.join(...groups.map(([, group]) => group)),
      canNavigate ? navigation : undefined,
    )
    popup.showContextMenu({
      // Standalone's default container follows the first focused editor across all windows.
      domForShadowRoot: monacoWorkbenchLayoutService.getContainer({ document: node.ownerDocument }),
      getAnchor: () => anchor,
      getActions: () => actions,
      getKeyBinding: (action) =>
        isSymbolNavigationAction(action.id)
          ? labels.get(action.id)
          : keys.lookupKeybinding(action.id),
      autoSelectFirstItem: keyboard,
    })
  })
}
