import { localize, type IConfigurationService } from '@universe-editor/platform'

export const DIFF_EDITOR_LAYOUT_KEY = 'diffEditor.layout'
export const DIFF_EDITOR_LAYOUTS = ['inline', 'sideBySide', 'automatic'] as const
export type DiffEditorLayout = (typeof DIFF_EDITOR_LAYOUTS)[number]
export const DEFAULT_DIFF_EDITOR_LAYOUT: DiffEditorLayout = 'automatic'

export function diffEditorLayoutLabels(): Record<DiffEditorLayout, string> {
  return {
    inline: localize('diffEditor.layout.inline', 'Inline'),
    sideBySide: localize('diffEditor.layout.sideBySide', 'Side by Side'),
    automatic: localize('diffEditor.layout.automatic', 'Automatic'),
  }
}

export function readDiffEditorLayout(config: IConfigurationService): DiffEditorLayout {
  const value = config.get(DIFF_EDITOR_LAYOUT_KEY)
  return value === 'inline' || value === 'sideBySide' ? value : DEFAULT_DIFF_EDITOR_LAYOUT
}

export function diffEditorLayoutOptions(config: IConfigurationService) {
  const layout = readDiffEditorLayout(config)
  return {
    renderSideBySide: layout !== 'inline',
    useInlineViewWhenSpaceIsLimited: layout === 'automatic',
  }
}
