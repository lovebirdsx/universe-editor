import { useMemo, useState } from 'react'
import { Maximize2 } from 'lucide-react'
import { strings } from '../strings.js'
import { MermaidPreviewOverlay } from './MermaidPreviewOverlay.js'

export function MermaidDiagram({ svg }: { readonly svg: string }) {
  const [previewing, setPreviewing] = useState(false)
  const html = useMemo(() => ({ __html: svg }), [svg])
  return (
    <div className="md-mermaid" data-testid="mermaid-diagram">
      <button
        type="button"
        className="md-mermaid__button"
        data-testid="mermaid-block"
        aria-label={strings.mermaidPreviewOpen}
        onClick={() => setPreviewing(true)}
      >
        <span className="md-mermaid__canvas" dangerouslySetInnerHTML={html} />
        <span className="md-mermaid__badge" aria-hidden="true">
          <Maximize2 size={13} strokeWidth={2} />
        </span>
      </button>
      {previewing && <MermaidPreviewOverlay svg={svg} onClose={() => setPreviewing(false)} />}
    </div>
  )
}
