/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  HtmlPreviewEditor — renders an HtmlPreviewInput's source file inside a live
 *  iframe. The iframe navigates straight at the file over the `universe-app://`
 *  resource protocol, so the page's own relative assets (css / js / images)
 *  resolve to the document's directory the way a browser would. Scripts run
 *  (sandbox allows them); this is our on-demand equivalent of VSCode's Live
 *  Preview, not a sanitising renderer.
 *
 *  Origin/CSP notes are the same as WebviewElement's: local resources are served
 *  from the single `universe-app://root` origin, which a secure custom scheme
 *  treats as same-origin — so navigating the iframe there lets its sub-resource
 *  requests through. We grant read access to the document's dir + workspace root
 *  BEFORE setting src, so the first asset requests aren't 403'd by the allow-list.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useRef, useState } from 'react'
import { localize } from '@universe-editor/platform'
import { ErrorPlaceholder, LoadingPlaceholder } from '@universe-editor/workbench-ui'
import {
  dirname,
  IConfigurationService,
  IFileWatcherService,
  IWorkspaceService,
  markAsSingleton,
  type IEditorInput,
} from '@universe-editor/platform'
import { toResourceUrl } from '../../../shared/appResourceUrl.js'
import {
  HTML_PREVIEW_FONT_MESSAGE,
  toHtmlPreviewWrapperUrl,
} from '../../../shared/htmlPreviewProtocol.js'
import { IResourceAccessService } from '../../../shared/ipc/resourceAccessService.js'
import { HtmlPreviewInput } from '../../services/editor/HtmlPreviewInput.js'
import {
  buildHtmlPreviewFontCss,
  readHtmlPreviewFontSettings,
} from '../../services/editor/htmlPreviewFont.js'
import { useOptionalService, useService } from '../useService.js'
import styles from './HtmlPreviewEditor.module.css'

export function HtmlPreviewEditor({ input }: { input: IEditorInput }) {
  const resourceAccess = useOptionalService(IResourceAccessService)
  const watcher = useOptionalService(IFileWatcherService)
  const workspaceFolder = useOptionalService(IWorkspaceService)?.current?.folder
  const configService = useService(IConfigurationService)

  const sourceUri = (input as HtmlPreviewInput).sourceUri
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  // A cache-buster bumped on save / external change so the iframe reloads.
  const [reloadToken, setReloadToken] = useState(0)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [retryNonce, setRetryNonce] = useState(0)
  const [fontCss, setFontCss] = useState<string | undefined>(() =>
    buildHtmlPreviewFontCss(readHtmlPreviewFontSettings(configService)),
  )
  const fontCssRef = useRef(fontCss)
  fontCssRef.current = fontCss
  const fontActive = fontCss !== undefined
  const [src, setSrc] = useState<string | undefined>(undefined)

  // Grant the app protocol read access to the document's directory and the
  // workspace root, THEN mark ready so the iframe src is set (mirrors
  // WebviewElement's grant-before-load ordering to avoid 403 races on the
  // page's own relative assets).
  useEffect(() => {
    let cancelled = false
    setLoadError(undefined)
    // 本机路径，不随远端工作区变化：universe-app 协议只服务本机文件。
    const roots = [dirname(sourceUri.fsPath), workspaceFolder?.fsPath].filter(
      (p): p is string => typeof p === 'string' && p.length > 0,
    )
    const grant = async (): Promise<void> => {
      try {
        if (resourceAccess && roots.length > 0) await resourceAccess.allowRoots(roots)
        if (!cancelled) setReady(true)
      } catch (error) {
        if (cancelled) return
        setReady(false)
        setLoadError(error instanceof Error ? error.message : String(error))
      }
    }
    void grant()
    return () => {
      cancelled = true
    }
  }, [resourceAccess, sourceUri, workspaceFolder, retryNonce])

  // Reload the preview when the underlying file changes on disk (a save from the
  // source editor, or an external edit). We also bump when the live Monaco model
  // fires a content change *and the file has since been saved* — but tracking
  // save state adds little for the common case, so watch the filesystem only.
  useEffect(() => {
    if (!watcher) return
    const key = sourceUri.toString()
    const d = markAsSingleton(
      watcher.onDidChangeFiles((events) => {
        if (events.some((e) => e.resource.toString() === key)) {
          setReloadToken((t) => t + 1)
        }
      }),
    )
    return () => d.dispose()
  }, [watcher, sourceUri])

  // Font settings live-update the wrapper document; a change between "no
  // settings" (direct iframe) and "settings active" (wrapper) swaps the src.
  useEffect(() => {
    const d = markAsSingleton(
      configService.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('html.preview.fontFamily') ||
          e.affectsConfiguration('html.preview.fontSize') ||
          e.affectsConfiguration('html.preview.lineHeight')
        ) {
          setFontCss(buildHtmlPreviewFontCss(readHtmlPreviewFontSettings(configService)))
        }
      }),
    )
    return () => d.dispose()
  }, [configService])

  useEffect(() => {
    if (!ready) {
      setSrc(undefined)
      return
    }
    // 本机路径，不随远端工作区变化：iframe 经 universe-app 协议加载本机文件。
    const resource = withReloadToken(toResourceUrl(sourceUri.fsPath), reloadToken)
    const css = fontCssRef.current
    setSrc(css === undefined ? resource : toHtmlPreviewWrapperUrl(resource, css))
    // Only rebuild the iframe on host/reload/mode changes; plain CSS edits are
    // pushed into the wrapper via postMessage without reloading the page.
  }, [ready, sourceUri, reloadToken, fontActive])

  const postFontCss = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    const css = fontCssRef.current
    if (!win || css === undefined) return
    win.postMessage({ [HTML_PREVIEW_FONT_MESSAGE]: true, css }, '*')
  }, [])

  useEffect(() => {
    if (fontActive) postFontCss()
  }, [fontCss, fontActive, postFontCss])

  return (
    <div
      className={styles['htmlPreviewRoot']}
      data-testid="html-preview"
      data-vim-surface="webview"
    >
      {loadError !== undefined ? (
        <ErrorPlaceholder
          title={localize('htmlPreview.openFailed', 'Unable to open preview')}
          detail={loadError}
          onRetry={() => setRetryNonce((n) => n + 1)}
        />
      ) : src === undefined && !ready ? (
        <LoadingPlaceholder label={localize('htmlPreview.opening', 'Opening preview…')} />
      ) : null}
      {src !== undefined && (
        <iframe
          ref={iframeRef}
          className={styles['htmlPreviewFrame']}
          src={src}
          onLoad={postFontCss}
          // allow-same-origin so the page's `universe-app://root` sub-resources
          // load; allow-scripts so the page's own JS runs (Live-Preview parity).
          sandbox="allow-scripts allow-same-origin"
          data-vim-surface="webview"
          data-tooltip={(input as HtmlPreviewInput).getName()}
        />
      )}
    </div>
  )
}

/** Append a cache-busting query so re-setting src forces the iframe to reload. */
function withReloadToken(url: string, token: number): string {
  if (token === 0) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}_t=${token}`
}
