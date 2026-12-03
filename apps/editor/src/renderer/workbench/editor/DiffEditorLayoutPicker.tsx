import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  ConfigurationTarget,
  IConfigurationService,
  localize,
  markAsSingleton,
} from '@universe-editor/platform'
import {
  AnchoredSurface,
  focusElement,
  useOverlayListNavigation,
} from '@universe-editor/workbench-ui'
import { Check, Columns2 } from 'lucide-react'
import type { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import {
  DEFAULT_DIFF_EDITOR_LAYOUT,
  DIFF_EDITOR_LAYOUT_KEY,
  DIFF_EDITOR_LAYOUTS,
  diffEditorLayoutLabels,
  readDiffEditorLayout,
  type DiffEditorLayout,
} from '../../services/editor/diffEditorLayout.js'
import { useOptionalService } from '../useService.js'
import toolbarStyles from '../viewContainerHeader/ViewTitleActions.module.css'
import styles from './DiffEditorLayoutPicker.module.css'

interface DiffTarget {
  readonly input: DiffEditorInput
  readonly groupId: number
}

export function DiffEditorLayoutPicker({ input, groupId }: DiffTarget) {
  const config = useOptionalService(IConfigurationService)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number; document: Document } | null>(null)
  const menuId = useId()
  const label = localize('diffEditor.layout.label', 'Diff View Layout')
  const subscribe = useCallback(
    (onChange: () => void) => {
      const subscription = config?.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(DIFF_EDITOR_LAYOUT_KEY)) onChange()
      })
      if (subscription) markAsSingleton(subscription)
      return () => subscription?.dispose()
    },
    [config],
  )
  const getSnapshot = useCallback(
    () => (config ? readDiffEditorLayout(config) : DEFAULT_DIFF_EDITOR_LAYOUT),
    [config],
  )
  const layout = useSyncExternalStore(subscribe, getSnapshot)

  const close = () => setAnchor(null)
  const closeAndFocus = () => {
    close()
    focusElement(triggerRef.current)
    return true
  }

  if (!config) return null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={toolbarStyles['actionBtn']}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-controls={anchor ? menuId : undefined}
        data-tooltip={label}
        data-testid="diff-editor-layout-trigger"
        onMouseDown={anchor ? (event) => event.stopPropagation() : undefined}
        onClick={(event) => {
          if (anchor) {
            closeAndFocus()
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({ x: rect.right, y: rect.bottom, document: event.currentTarget.ownerDocument })
        }}
      >
        <Columns2 size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {anchor && (
        <AnchoredSurface
          x={anchor.x}
          y={anchor.y}
          placement="bottom-end"
          offset={4}
          targetDocument={anchor.document}
          onClose={close}
          onEscape={closeAndFocus}
        >
          <DiffEditorLayoutMenu
            id={menuId}
            label={label}
            input={input}
            groupId={groupId}
            targetDocument={anchor.document}
            layout={layout}
            onClose={closeAndFocus}
            onSelect={(next) => {
              closeAndFocus()
              if (next !== layout)
                config.update(DIFF_EDITOR_LAYOUT_KEY, next, ConfigurationTarget.User)
            }}
          />
        </AnchoredSurface>
      )}
    </>
  )
}

function DiffEditorLayoutMenu({
  id,
  label,
  input,
  groupId,
  targetDocument,
  layout,
  onClose,
  onSelect,
}: DiffTarget & {
  readonly id: string
  readonly label: string
  readonly targetDocument: Document
  readonly layout: DiffEditorLayout
  readonly onClose: () => void
  readonly onSelect: (layout: DiffEditorLayout) => void
}) {
  const actualLayout = useActualDiffLayout(input, groupId)
  const labels = diffEditorLayoutLabels()
  const navigation = useOverlayListNavigation({
    count: DIFF_EDITOR_LAYOUTS.length,
    initialIndex: DIFF_EDITOR_LAYOUTS.indexOf(layout),
    targetDocument,
    getTypeaheadText: (index) => labels[DIFF_EDITOR_LAYOUTS[index] ?? layout],
    onActivate: (index) => {
      const next = DIFF_EDITOR_LAYOUTS[index]
      if (next !== undefined) onSelect(next)
    },
    onEscape: onClose,
  })
  const automaticLabel =
    layout === 'automatic' && actualLayout
      ? localize('diffEditor.layout.automaticCurrent', 'Automatic (Currently {layout})', {
          layout: labels[actualLayout],
        })
      : labels.automatic

  return (
    <div
      id={id}
      ref={navigation.containerRef}
      className={styles['menu']}
      role="menu"
      aria-label={label}
      aria-activedescendant={`${id}-${navigation.activeIndex}`}
      data-effective-layout={actualLayout}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Tab') onClose()
        else navigation.containerProps.onKeyDown(event)
      }}
    >
      {DIFF_EDITOR_LAYOUTS.map((mode, index) => (
        <div
          id={`${id}-${index}`}
          key={mode}
          className={styles['item']}
          role="menuitemradio"
          aria-checked={mode === layout}
          data-active={index === navigation.activeIndex}
          onMouseMove={() => navigation.setActiveIndex(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSelect(mode)}
        >
          <span className={styles['check']} aria-hidden="true">
            {mode === layout && <Check size={14} strokeWidth={1.75} />}
          </span>
          {mode === 'automatic' ? automaticLabel : labels[mode]}
        </div>
      ))}
    </div>
  )
}

function useActualDiffLayout(input: DiffEditorInput, groupId: number) {
  const [layout, setLayout] = useState<'inline' | 'sideBySide'>()
  useEffect(() => {
    let observer: MutationObserver | undefined
    const observeLayout = () => {
      observer?.disconnect()
      const host = DiffEditorRegistry.get(input, groupId)?.getContainerDomNode()
      // Monaco has no public getter for the effective layout after width fallback.
      const root =
        host && Array.from(host.children).find((child) => child.matches('.monaco-diff-editor'))
      if (!root) {
        setLayout(undefined)
        return
      }
      const readLayout = () =>
        setLayout(root.classList.contains('side-by-side') ? 'sideBySide' : 'inline')
      readLayout()
      const view = root.ownerDocument.defaultView as (Window & typeof globalThis) | null
      if (view?.MutationObserver) {
        observer = new view.MutationObserver(readLayout)
        observer.observe(root, { attributes: true, attributeFilter: ['class'] })
      }
    }
    const subscription = markAsSingleton(
      DiffEditorRegistry.onDidChange((changed) => {
        if (changed === input) observeLayout()
      }),
    )
    observeLayout()
    return () => {
      subscription.dispose()
      observer?.disconnect()
    }
  }, [input, groupId])
  return layout
}
