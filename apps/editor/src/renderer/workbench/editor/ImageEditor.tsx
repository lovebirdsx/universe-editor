/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ImageEditor — read-only preview of an image file (ImageEditorInput).
 *
 *  Renders the picture centered over a checkerboard transparency background,
 *  loaded via the `ue-file:` custom protocol (see main/ipc/imageProtocol.ts).
 *  The bitmap is laid out at its fit size and transformed by the shared
 *  wheel-zoom / drag-pan controller, so identity means "fit window". Plain wheel
 *  zooms at the cursor, dragging pans, double-click refits, and the same local
 *  Vim-style keys as the expanded Mermaid viewer are accepted while the preview
 *  has focus. The status bar shows pixel dimensions, file size and the natural
 *  pixel zoom percentage while this editor is active.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from 'react'
import {
  IEditorGroupsService,
  IEditorResolverService,
  IFileService,
  IStatusBarService,
  StatusBarAlignment,
  localize,
  type IEditorInput,
  type IStatusBarEntryAccessor,
} from '@universe-editor/platform'
import {
  createZoomControlButtons,
  LoadingPlaceholder,
  useZoomPan,
  useZoomViewKeyboard,
  ZoomControls,
} from '@universe-editor/workbench-ui'
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react'
import { fileUriToImageUrl } from '../../../shared/imageResource.js'
import { ImageEditorInput } from '../../services/editor/ImageEditorInput.js'
import { ImageEditorFocusRegistry } from '../../services/editor/ImageEditorFocusRegistry.js'
import { ImageEditorViewStateCache } from '../../services/editor/ImageEditorViewStateCache.js'
import { EditorGroupContext } from './EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from './editorTabsFocus.js'
import { useOptionalService, useService } from '../useService.js'
import {
  IPendingActivityService,
  isPendingActivityCancelled,
  pendingPaneSurface,
  pendingTabSurface,
} from '../../services/pending/pendingActivityService.js'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import {
  computeImageFitScale,
  imageZoomPercent,
  zoomLimitsForFitScale,
  type ImageSize,
} from './imageFit.js'
import styles from './ImageEditor.module.css'

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface IStatusEntries {
  dimensions: IStatusBarEntryAccessor | null
  size: IStatusBarEntryAccessor | null
  zoom: IStatusBarEntryAccessor | null
}

const NO_STATUS_ENTRIES: IStatusEntries = { dimensions: null, size: null, zoom: null }

export function ImageEditor({ input }: { input: IEditorInput }) {
  const imageInput = input as ImageEditorInput
  const resource = imageInput.resource
  const src = fileUriToImageUrl(resource)

  const fileService = useService(IFileService)
  const pendingActivity = useOptionalService(IPendingActivityService)
  const statusBarService = useService(IStatusBarService)
  const groupsService = useService(IEditorGroupsService)
  const editorResolverService = useService(IEditorResolverService)
  const group = useContext(EditorGroupContext)

  const rootRef = useRef<HTMLDivElement | null>(null)
  // The viewport must exist on the first render: useZoomPan binds its native
  // wheel/pointer listeners once on mount and never re-binds to a later element.
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLImageElement | null>(null)

  const [natural, setNatural] = useState<ImageSize | null>(null)
  const [viewportSize, setViewportSize] = useState<ImageSize>({ width: 0, height: 0 })
  const [byteSize, setByteSize] = useState<number | null>(null)
  // null = stat has not answered yet. Render <img> only after the file is known
  // to exist; a restored tab whose image was deleted would otherwise fire a
  // `ue-file:` request on the first frame and log net::ERR_FILE_NOT_FOUND.
  const [available, setAvailable] = useState<boolean | null>(null)
  const [error, setError] = useState(false)
  // Distinguishes a missing/unreadable file (stat failed) from a decode failure
  // (the file exists but is not a valid image, e.g. an SVG with an undefined XML
  // entity). Both show the failure UI, but only the former can claim the file is
  // gone — and the latter is the far more common cause of "cannot display".
  const [statFailed, setStatFailed] = useState(false)
  const panePending = usePendingActivity(pendingPaneSurface(imageInput.id))

  const activeGroup = groupsService.activeGroup
  const isActive = activeGroup === group && activeGroup.activeEditor === imageInput

  const fitScale = natural === null ? 1 : computeImageFitScale(natural, viewportSize)
  const { minScale, maxScale } = zoomLimitsForFitScale(fitScale)

  const zoom = useZoomPan({
    viewportRef,
    contentRef,
    wheelZoom: 'always',
    minScale,
    maxScale,
    initialTransform: ImageEditorViewStateCache.load(resource.toString()),
  })
  const { reset: resetZoom, zoomTo } = zoom

  const actualSize = useCallback((): void => {
    zoomTo(1 / fitScale, { resetPan: true })
  }, [fitScale, zoomTo])

  useZoomViewKeyboard({
    targetRef: rootRef,
    viewportRef,
    zoom,
    enableActualSize: true,
    onActualSize: actualSize,
    enabled: isActive && available === true && !error,
  })

  useLayoutEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const update = (): void => {
      setViewportSize((prev) =>
        prev.width === element.clientWidth && prev.height === element.clientHeight
          ? prev
          : { width: element.clientWidth, height: element.clientHeight },
      )
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Switching the input in place (only possible without a keyed remount) starts
  // fitted; a remount with the same input restores the saved transform instead.
  const previousResourceRef = useRef(resource)
  useEffect(() => {
    if (previousResourceRef.current !== resource) {
      previousResourceRef.current = resource
      resetZoom()
    }
    setAvailable(null)
    setNatural(null)
    setByteSize(null)
    setError(false)
    setStatFailed(false)
    let cancelled = false
    const statPromise = pendingActivity
      ? pendingActivity.run(
          {
            key: `image-open:${imageInput.id}`,
            surfaces: [pendingTabSurface(imageInput.id), pendingPaneSurface(imageInput.id)],
            label: localize('image.opening', 'Opening {0}…', { 0: imageInput.getName() }),
            delayMs: 0,
            escalateAfterMs: 1000,
          },
          () => fileService.stat(resource),
        )
      : fileService.stat(resource)
    void statPromise
      .then((stat) => {
        if (cancelled) return
        setByteSize(stat.size)
        setAvailable(true)
      })
      .catch((error) => {
        if (cancelled || isPendingActivityCancelled(error)) return
        setAvailable(false)
        setStatFailed(true)
        setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [fileService, resetZoom, resource, pendingActivity, imageInput.id, imageInput])

  // Switching tabs unmounts this view; remember the transform so returning to
  // the tab restores it instead of refitting.
  useEffect(() => {
    ImageEditorViewStateCache.save(resource.toString(), zoom.transform)
  }, [resource, zoom.transform])

  const onLoad = useCallback((e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    setNatural({ width: img.naturalWidth, height: img.naturalHeight })
    setError(false)
  }, [])

  // Decode failures are opaque to `<img>` (an undefined XML entity, truncated
  // bytes, an unsupported format all surface as the same `error` event). Give
  // the user an escape hatch to inspect the raw file instead of a dead end.
  const openAsText = useCallback((): void => {
    if (!group) return
    group.openEditor(editorResolverService.createEditorInput(resource, 'file'), {
      activate: true,
      pinned: true,
    })
  }, [editorResolverService, group, resource])

  // Status-bar entries — only while this editor is the active one. Values are
  // updated in place so panning/zooming does not churn the status bar.
  const entriesRef = useRef<IStatusEntries>(NO_STATUS_ENTRIES)
  const dimensionsText = natural ? `${natural.width}x${natural.height}` : '—'
  const sizeText = byteSize !== null ? formatSize(byteSize) : '—'
  const zoomText =
    zoom.transform.scale === 1
      ? localize('image.status.fit', 'Fit')
      : `${imageZoomPercent(fitScale, zoom.transform.scale)}%`

  useEffect(() => {
    if (!isActive) return
    const dimensions = statusBarService.addEntry({
      id: 'image.status.dimensions',
      text: '—',
      tooltip: localize('image.status.dimensions', 'Image dimensions'),
      alignment: StatusBarAlignment.Right,
      priority: 101,
    })
    const size = statusBarService.addEntry({
      id: 'image.status.size',
      text: '—',
      tooltip: localize('image.status.size', 'File size'),
      alignment: StatusBarAlignment.Right,
      priority: 100,
    })
    const zoomEntry = statusBarService.addEntry({
      id: 'image.status.zoom',
      text: localize('image.status.fit', 'Fit'),
      tooltip: localize('image.status.zoom', 'Zoom level'),
      alignment: StatusBarAlignment.Right,
      priority: 99,
    })
    entriesRef.current = { dimensions, size, zoom: zoomEntry }
    return () => {
      dimensions.dispose()
      size.dispose()
      zoomEntry.dispose()
      entriesRef.current = NO_STATUS_ENTRIES
    }
  }, [isActive, statusBarService])

  useEffect(() => {
    entriesRef.current.dimensions?.update({
      id: 'image.status.dimensions',
      text: dimensionsText,
      tooltip: localize('image.status.dimensions', 'Image dimensions'),
      alignment: StatusBarAlignment.Right,
      priority: 101,
    })
    entriesRef.current.size?.update({
      id: 'image.status.size',
      text: sizeText,
      tooltip: localize('image.status.size', 'File size'),
      alignment: StatusBarAlignment.Right,
      priority: 100,
    })
    entriesRef.current.zoom?.update({
      id: 'image.status.zoom',
      text: zoomText,
      tooltip: localize('image.status.zoom', 'Zoom level'),
      alignment: StatusBarAlignment.Right,
      priority: 99,
    })
    // isActive re-runs this after the add effect created the entries.
  }, [dimensionsText, isActive, sizeText, zoomText])

  // Focus the container on activation so keyboard zoom works without a click.
  // The Vim tab strip keeps the keyboard while h/l moves between tabs; Enter or
  // Escape re-activates the editor (activationId bumps) and focus lands here.
  // The registry lets ImageEditorInput.focus() reach this root before mount.
  const activationId = group?.activationId
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const registration = ImageEditorFocusRegistry.register(
      resource,
      { focus: () => root.focus() },
      { groupId: group?.id, ownerDocument: root.ownerDocument },
    )
    return () => registration.dispose()
  }, [group?.id, resource])

  useLayoutEffect(() => {
    if (!isActive) return
    if (isEditorActivationPreservingFocus(group)) return
    rootRef.current?.focus()
  }, [isActive, group, activationId])

  const zoomButtons = createZoomControlButtons({
    zoom,
    labels: {
      zoomOut: localize('image.zoom.out', 'Zoom out'),
      zoomIn: localize('image.zoom.in', 'Zoom in'),
      reset: localize('image.zoom.fit', 'Fit to window'),
    },
    icons: {
      zoomOut: <ZoomOut size={14} strokeWidth={2} aria-hidden="true" />,
      zoomIn: <ZoomIn size={14} strokeWidth={2} aria-hidden="true" />,
      reset: <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />,
    },
    testIdFor: (kind) =>
      kind === 'zoomOut' ? 'image-zoom-out' : kind === 'zoomIn' ? 'image-zoom-in' : 'image-fit',
    actualSize: {
      label: localize('image.zoom.actualSize', 'Actual size'),
      icon: <Maximize2 size={14} strokeWidth={2} aria-hidden="true" />,
      onClick: actualSize,
      testId: 'image-actual-size',
    },
  })

  return (
    <div
      ref={rootRef}
      className={styles['imageEditorRoot']}
      data-testid="image-editor"
      tabIndex={0}
      onPointerDownCapture={() => rootRef.current?.focus({ preventScroll: true })}
    >
      <div ref={viewportRef} className={styles['imageViewport']} data-testid="image-viewport">
        {error ? (
          <div className={styles['imageEditorMessage']} data-testid="image-error">
            <div className={styles['imageEditorMessageTitle']}>
              {statFailed
                ? localize('image.load.missing', 'Cannot open this image.')
                : localize('image.load.failed', 'Cannot display this image.')}
            </div>
            <div className={styles['imageEditorMessageHint']}>
              {statFailed
                ? localize(
                    'image.load.missingHint',
                    'The file may have been moved, renamed or deleted.',
                  )
                : localize(
                    'image.load.invalidHint',
                    'The file is not a valid image (for example an SVG with a malformed entity or tag).',
                  )}
            </div>
            <div className={styles['imageEditorMessagePath']} title={resource.toString()}>
              {resource.fsPath || resource.toString()}
            </div>
            {group ? (
              <button
                type="button"
                className={styles['imageEditorMessageAction']}
                data-testid="image-open-as-text"
                onClick={openAsText}
              >
                {localize('image.load.openAsText', 'Open as Text')}
              </button>
            ) : null}
          </div>
        ) : available === true ? (
          <img
            ref={contentRef}
            src={src}
            alt={imageInput.getName()}
            className={styles['imageContent']}
            data-testid="image-content"
            draggable={false}
            onLoad={onLoad}
            onError={() => setError(true)}
            style={{
              ...(natural === null
                ? {}
                : {
                    width: `${natural.width * fitScale}px`,
                    height: `${natural.height * fitScale}px`,
                  }),
              transform: `translate(${zoom.transform.x}px, ${zoom.transform.y}px) scale(${zoom.transform.scale})`,
            }}
          />
        ) : null}
        {!error && (available === null || (available === true && natural === null)) ? (
          <div className={styles['imageLoadingOverlay']} data-testid="image-loading">
            <LoadingPlaceholder
              label={
                panePending?.label ??
                localize('image.opening', 'Opening {0}…', { 0: imageInput.getName() })
              }
            />
          </div>
        ) : null}
      </div>
      {available === true && !error ? (
        <ZoomControls
          buttons={zoomButtons}
          className={styles['imageZoomControls']}
          buttonClassName={styles['imageZoomButton']}
          testId="image-zoom-controls"
        />
      ) : null}
    </div>
  )
}
