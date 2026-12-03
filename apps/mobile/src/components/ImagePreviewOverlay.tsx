import { strings } from '../strings.js'
import { PanZoomOverlay } from './PanZoomOverlay.js'

export interface ImagePreviewOverlayProps {
  readonly src: string
  readonly alt: string
  readonly onClose: () => void
}

/** Full-screen image viewer: pinch zoom, one-finger pan, double-tap, swipe-down dismiss. */
export function ImagePreviewOverlay({ src, alt, onClose }: ImagePreviewOverlayProps) {
  return (
    <PanZoomOverlay
      testId="image-preview"
      ariaLabel={strings.imagePreviewTitle}
      closeLabel={strings.imagePreviewClose}
      hint={strings.imagePreviewGestureHint}
      className="image-preview"
      onClose={onClose}
    >
      {({ transform, dragging, dismissOpacity }) => (
        <img
          className={`image-preview__image${dragging ? ' image-preview__image--dragging' : ''}`}
          src={src}
          alt={alt}
          data-testid="image-preview-image"
          draggable={false}
          style={{
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
            opacity: dismissOpacity,
          }}
        />
      )}
    </PanZoomOverlay>
  )
}
