/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  CustomEditorHost — renders a CustomEditorInput by opening a webview panel via
 *  the WebviewService (which asks the owning extension to resolve it) and mounting
 *  the resulting iframe. Panels are reused per input and closed when the input is
 *  disposed, not when this view unmounts, so moving a tab between groups/windows
 *  never tells the extension its panel was closed.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { localize, URI, type EditorInput, type IEditorInput } from '@universe-editor/platform'
import { LoadingPlaceholder } from '@universe-editor/workbench-ui'
import {
  customEditorActivationEvent,
  type IWebviewDiffContextDto,
} from '@universe-editor/extensions-common'
import { useService } from '../useService.js'
import {
  IWebviewService,
  type IWebviewPanelModel,
} from '../../services/extensions/WebviewService.js'
import { IExtensionHostClientService } from '../../services/extensions/ExtensionHostClientService.js'
import { CustomEditorInput } from '../../services/editor/CustomEditorInput.js'
import { WebviewDiffInput } from '../../services/editor/WebviewDiffInput.js'
import { WebviewElement } from '../webview/WebviewElement.js'
import styles from './CustomEditorHost.module.css'

/** Base64-encode bytes for the JSON-safe diff DTO carried over RPC. */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

/** Normalize either custom-editor input type into what the panel open needs. */
function resolveOpenArgs(input: IEditorInput): {
  viewType: string
  resource: URI
  diff?: IWebviewDiffContextDto
} {
  if (input instanceof WebviewDiffInput) {
    return {
      viewType: input.viewType,
      resource: input.rightUri,
      diff: {
        leftUri: input.leftUri.toJSON(),
        rightUri: input.rightUri.toJSON(),
        leftBase64: toBase64(input.left),
        rightBase64: toBase64(input.right),
        title: input.title,
      },
    }
  }
  const custom = input as CustomEditorInput
  return { viewType: custom.viewType, resource: custom.resource }
}

export function CustomEditorHost({ input }: { input: IEditorInput }) {
  const webviewService = useService(IWebviewService)
  const extensionHost = useService(IExtensionHostClientService)
  const [panel, setPanel] = useState<IWebviewPanelModel | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const { viewType, resource, diff } = resolveOpenArgs(input)
    let opened: IWebviewPanelModel | undefined
    setFailed(false)
    setPanel(null)

    // Make sure the owning extension is activated. On a normal open the editor
    // resolver factory fires `onCustomEditor:<viewType>` for us, but a window
    // restore deserializes the CustomEditorInput directly (bypassing the resolver)
    // — without this the extension never activates, no provider registers, and the
    // restored tab stays blank. Activation is idempotent, so the normal path is
    // unaffected. The provider then arrives via onDidChangeProviders (retry below).
    const activateOwner = (): void => {
      void extensionHost.activateByEvent(customEditorActivationEvent(viewType))
    }
    activateOwner()

    // The provider registers asynchronously: opening the file fires the
    // `onCustomEditor:` activation event, the extension activates in the host,
    // and its provider registration round-trips back over RPC. So try now and
    // retry whenever the provider set changes, giving up only if the extension
    // never registers a provider for this viewType.
    const tryOpen = (): boolean => {
      // Pass the input so the WebviewService can track this panel's view state
      // (active/visible) against the editor groups.
      opened = webviewService.openPanel(viewType, resource, diff, input as EditorInput)
      if (opened) {
        setPanel(opened)
        setFailed(false)
        return true
      }
      return false
    }

    let sub: { dispose(): void } | undefined
    let contribSub: { dispose(): void } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    if (!tryOpen()) {
      sub = webviewService.onDidChangeProviders(() => {
        if (opened) return
        if (tryOpen()) clearTimeout(timer)
      })
      // The extension host can relaunch (an extension was just installed/removed,
      // the workspace was swapped, or it crashed and recovered). A relaunch wipes
      // the provider set and re-scans on a *fresh* connection, but nobody re-fires
      // our `onCustomEditor:` activation event — so without this the provider would
      // never re-register on the new host and the panel would stay blank. This also
      // covers the install-then-open race: our one-shot activation above can land on
      // the pre-install host (which lacks the extension), and only the relaunch's
      // contribution change surfaces the freshly scanned provider. Re-activate on
      // every contribution change; the provider's registration then drives the
      // onDidChangeProviders retry above.
      contribSub = extensionHost.onDidChangeContributions(() => {
        if (opened) return
        activateOwner()
      })
      // If no provider ever registers (extension missing/broken), surface a
      // message rather than a permanent blank.
      timer = setTimeout(() => {
        if (!opened) setFailed(true)
      }, 15000)
    }

    return () => {
      sub?.dispose()
      contribSub?.dispose()
      clearTimeout(timer)
      // Do NOT close the panel here: panel lifetime is tied to the input
      // (`input.onWillDispose` in WebviewService). Moving the tab to another
      // group/window unmounts this host and remounts it in the target — closing
      // on unmount would tell the extension its editor was disposed and force a
      // fresh resolve on every move.
      setPanel(null)
    }
  }, [webviewService, extensionHost, input])

  return (
    <div className={styles['customEditorRoot']} data-testid="custom-editor">
      {failed ? (
        <div className={styles['customEditorMessage']}>
          {localize('customEditor.noProvider', 'No extension is available to open this file.')}
        </div>
      ) : panel ? (
        <WebviewElement key={panel.panelHandle} panel={panel} />
      ) : (
        <LoadingPlaceholder
          label={localize('customEditor.opening', 'Opening {0}…', { 0: input.label })}
        />
      )}
    </div>
  )
}
