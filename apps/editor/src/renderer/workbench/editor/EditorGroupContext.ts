import { createContext, useContext } from 'react'
import type { IEditorGroup } from '@universe-editor/platform'

export const EditorGroupContext = createContext<IEditorGroup | null>(null)
export const useEditorGroup = (): IEditorGroup | null => useContext(EditorGroupContext)

// The editor instance currently rendering inside a group slot. Split into
// primitive contexts so a stable slot does not re-render consumers when the
// group re-renders with the same identity/visibility.
export const EditorPresentationIdContext = createContext<string | undefined>(undefined)
export const EditorSlotVisibleContext = createContext(true)
export const useEditorPresentationId = (): string | undefined =>
  useContext(EditorPresentationIdContext)
export const useEditorSlotVisible = (): boolean => useContext(EditorSlotVisibleContext)
