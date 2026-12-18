import { Separator, SubmenuAction, type IAction } from 'monaco-editor/esm/vs/base/common/actions.js'
import { IMenuService, MenuId } from 'monaco-editor/esm/vs/platform/actions/common/actions.js'
import { IContextKeyService as MonacoContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/common/contextkey.js'
import { IKeybindingService } from 'monaco-editor/esm/vs/platform/keybinding/common/keybinding.js'
import {
  KeybindingsRegistry,
  type ICommandService,
  type IContextKeyService,
} from '@universe-editor/platform'
import type { ListMenuEntry } from '@universe-editor/workbench-ui'
import { isSymbolNavigationAction } from '../../../actions/gotoLocationActions.js'
import { resolveActiveShortcut } from '../../titlebar/keybindingFormat.js'
import { getEditorKeybindingContext } from './editorKeybindingContext.js'
import type { EditorActionTarget } from './editorActionTarget.js'
import { invokeInMonacoEditorContext } from './monacoEditorContext.js'
import type { monaco } from './MonacoLoader.js'

export type NavigationMode = 'keep' | 'strip' | 'adapt'

export interface MenuEntryConversion {
  readonly navigationMode: NavigationMode
  readonly runAction: (action: IAction) => void
  readonly runNavigation: (commandId: string) => void
  readonly hintForAction: (action: IAction) => string | undefined
  readonly hintForNavigation: (commandId: string) => string | undefined
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function iconFromClass(className: string | undefined): string | undefined {
  if (!className) return undefined
  for (const token of className.split(/\s+/)) {
    if (token.startsWith('codicon-') && !token.startsWith('codicon-modifier-')) {
      return token.slice('codicon-'.length)
    }
  }
  return undefined
}

function actionEntry(action: IAction, conversion: MenuEntryConversion): ListMenuEntry {
  const icon = iconFromClass((action as { class?: string }).class)
  const hint = conversion.hintForAction(action)
  return {
    kind: 'item',
    id: action.id,
    label: action.label,
    ...(icon !== undefined ? { icon } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(action.enabled === false ? { disabled: true } : {}),
    run: () => conversion.runAction(action),
  }
}

export function convertMenuActions(
  actions: readonly IAction[],
  conversion: MenuEntryConversion,
): ListMenuEntry[] {
  const result: ListMenuEntry[] = []
  let pendingSeparator = false
  for (const action of actions) {
    if (action instanceof Separator) {
      pendingSeparator = true
      continue
    }
    let entry: ListMenuEntry | undefined
    if (action instanceof SubmenuAction) {
      const children = convertMenuActions(action.actions, conversion)
      if (children.length === 0) continue
      const icon = iconFromClass((action as { class?: string }).class)
      entry = {
        kind: 'submenu',
        id: action.id,
        label: action.label,
        children,
        ...(icon !== undefined ? { icon } : {}),
      }
    } else if (isSymbolNavigationAction(action.id)) {
      if (conversion.navigationMode === 'strip') continue
      if (conversion.navigationMode === 'adapt') {
        const icon = iconFromClass((action as { class?: string }).class)
        const hint = conversion.hintForNavigation(action.id)
        entry = {
          kind: 'item',
          id: action.id,
          label: action.label,
          ...(icon !== undefined ? { icon } : {}),
          ...(hint !== undefined ? { hint } : {}),
          ...(action.enabled === false ? { disabled: true } : {}),
          run: () => conversion.runNavigation(action.id),
        }
      } else {
        entry = actionEntry(action, conversion)
      }
    } else {
      entry = actionEntry(action, conversion)
    }
    if (pendingSeparator && result.length > 0) result.push({ kind: 'separator' })
    pendingSeparator = false
    result.push(entry)
  }
  return result
}

export interface BuildMonacoContextMenuEntriesOptions {
  readonly editor: monaco.editor.ICodeEditor
  readonly model: monaco.editor.ITextModel
  readonly navigationMode: NavigationMode
  readonly commands?: ICommandService
  readonly contextKeyService?: IContextKeyService
  readonly target?: EditorActionTarget
  readonly onError?: (error: unknown) => void
}

export function buildMonacoContextMenuEntries(
  options: BuildMonacoContextMenuEntriesOptions,
): ListMenuEntry[] {
  const { editor, model, commands, contextKeyService, target, onError } = options
  const report = (error: unknown): void => {
    if (onError) onError(error)
    else console.error('Failed to run editor context menu action', error)
  }
  const effectiveMode: NavigationMode =
    options.navigationMode === 'adapt' && commands !== undefined && target !== undefined
      ? 'adapt'
      : options.navigationMode === 'adapt'
        ? 'strip'
        : options.navigationMode

  const node = editor.getDomNode()
  const keybindingContext =
    contextKeyService !== undefined && node
      ? getEditorKeybindingContext(contextKeyService, node)
      : undefined
  const bindings = KeybindingsRegistry.getAllKeybindings()

  return invokeInMonacoEditorContext(editor, (accessor) => {
    const menu = accessor.get<{
      getMenuActions(
        id: unknown,
        scopedContext: unknown,
        options: { arg: monaco.Uri },
      ): [string, IAction[]][]
    }>(IMenuService)
    const keys = accessor.get<{
      lookupKeybinding(id: string): { getLabel(): string | null } | undefined
    }>(IKeybindingService)
    const groups = menu.getMenuActions(
      MenuId.EditorContext,
      accessor.get(MonacoContextKeyService),
      { arg: model.uri },
    )
    const liveModel = (): boolean =>
      !model.isDisposed() &&
      editor.getModel() === model &&
      (target === undefined || (target.model === model && target.editor === editor))
    const runAction = (action: IAction): void => {
      if (!liveModel()) return
      editor.focus()
      try {
        const result = action.run()
        if (isPromiseLike(result)) void Promise.resolve(result).catch(report)
      } catch (error) {
        report(error)
      }
    }
    const runNavigation = (commandId: string): void => {
      if (commands === undefined || target === undefined || !liveModel()) return
      editor.focus()
      try {
        const result = commands.executeCommand(commandId, target)
        if (isPromiseLike(result)) void Promise.resolve(result).catch(report)
      } catch (error) {
        report(error)
      }
    }
    const platformHint = (commandId: string): string | undefined =>
      keybindingContext === undefined
        ? undefined
        : resolveActiveShortcut(commandId, keybindingContext, bindings)
    const hintForAction = (action: IAction): string | undefined =>
      platformHint(action.id) ?? keys?.lookupKeybinding(action.id)?.getLabel() ?? undefined
    const hintForNavigation = (commandId: string): string | undefined => platformHint(commandId)

    return convertMenuActions(Separator.join(...groups.map(([, group]) => group)), {
      navigationMode: effectiveMode,
      runAction,
      runNavigation,
      hintForAction,
      hintForNavigation,
    })
  })
}
