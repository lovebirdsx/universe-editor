import { memo, useMemo } from 'react'
import { PanZoomOverlay } from '../components/PanZoomOverlay.js'
import { strings } from '../strings.js'
import { computeMermaidMaxScale } from './mermaidPreviewScale.js'

export function MermaidPreviewOverlay({
  svg,
  onClose,
}: {
  readonly svg: string
  readonly onClose: () => void
}) {
  const html = useMemo(() => ({ __html: svg }), [svg])
  const maxScale = useMemo(
    () => computeMermaidMaxScale(svg, { width: window.innerWidth, height: window.innerHeight }),
    [svg],
  )
  return (
    <PanZoomOverlay
      testId="mermaid-preview"
      ariaLabel={strings.mermaidPreviewTitle}
      closeLabel={strings.imagePreviewClose}
      hint={strings.imagePreviewGestureHint}
      className="mermaid-preview"
      maxScale={maxScale}
      onClose={onClose}
    >
      {({ transform, dragging, dismissOpacity }) => (
        <div
          className={`mermaid-preview__content${dragging ? ' mermaid-preview__content--dragging' : ''}`}
          data-testid="mermaid-preview-content"
          style={{
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
            opacity: dismissOpacity,
          }}
        >
          <MermaidSvg html={html} />
        </div>
      )}
    </PanZoomOverlay>
  )
}

const MermaidSvg = memo(function MermaidSvg({
  html,
}: {
  readonly html: { readonly __html: string }
}) {
  return <div className="mermaid-preview__svg" dangerouslySetInnerHTML={html} />
})
