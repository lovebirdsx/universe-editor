/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  The workbench's icon-id → glyph table. `icon` identifiers travel through the
 *  app as opaque strings (Action2's `icon`, IMenuItem.icon, IViewDescriptor.icon,
 *  a TreeItem's iconPath, an extension manifest's `contributes.menus[].icon`) and
 *  are resolved to a concrete component here, at render time. Container icons
 *  come from the shared {@link CONTAINER_ICON_MAP}; everything else is defined
 *  below.
 *
 *  Ids follow codicon naming (VSCode parity). Curated ids below keep their
 *  Lucide glyphs; any other id registered in `codiconLibrary` falls back to the
 *  real codicon font, so extensions can use the full codicon vocabulary without
 *  this table growing to match it. An id in neither place resolves to
 *  `undefined` and the caller applies its own fallback —
 *  `__tests__/iconCoverage.test.ts` turns silent typos back into failures.
 *--------------------------------------------------------------------------------------------*/

import { codiconLibrary } from '@universe-editor/platform'
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ArrowUpToLine,
  AppWindow,
  Ban,
  Bell,
  Bookmark,
  Braces,
  Check,
  Cherry,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  ChevronUp,
  CircleHelp,
  CircleStop,
  CircleX,
  ClipboardPaste,
  Cloud,
  CloudDownload,
  Columns2,
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileDiff,
  FileJson,
  FileOutput,
  FilePlus,
  Files,
  FileSymlink,
  Focus,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  FolderTree,
  GitBranch,
  GitBranchPlus,
  GitCompare,
  GitGraph,
  GitMerge,
  History,
  Keyboard,
  KeyRound,
  List,
  ListChecks,
  ListMinus,
  ListPlus,
  ListX,
  LocateFixed,
  LogOut,
  Minus,
  MoreHorizontal,
  Move,
  OctagonX,
  Package,
  Pin,
  PinOff,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Shield,
  SquarePen,
  Tag,
  Trash2,
  Undo2,
  Unplug,
  X,
  type LucideIcon,
} from 'lucide-react'
import { CONTAINER_ICON_MAP } from './containerIcons.js'
import { getCodiconIcon } from './codiconIcon.js'
import type { WorkbenchIcon } from './iconComponent.js'
import { parseIconReference } from './iconReference.js'
import { VimInsertIcon, VimNormalIcon } from './vimModeIcons.js'

const ICON_MAP: Record<string, LucideIcon> = {
  ...CONTAINER_ICON_MAP,
  'trash-2': Trash2,
  check: Check,
  refresh: RefreshCw,
  // SCM / Git actions and view controls.
  'git-commit': Check,
  'git-compare': GitCompare,
  'git-graph': GitGraph,
  history: History,
  add: Plus,
  remove: Minus,
  discard: Undo2,
  'go-to-file': FileSymlink,
  'stage-all': ListPlus,
  'unstage-all': ListMinus,
  'discard-all': Undo2,
  // Perforce SCM actions.
  archive: Archive,
  'arrow-right': ArrowRight,
  'arrow-left': ArrowLeft,
  'arrow-down': ArrowDown,
  'arrow-up': ArrowUp,
  'new-file': FilePlus,
  export: FileOutput,
  edit: SquarePen,
  trash: Trash2,
  key: KeyRound,
  'sign-out': LogOut,
  'arrow-swap': ArrowLeftRight,
  // SCM resource-group header icons (by group kind).
  changelist: ListChecks,
  pull: ArrowDown,
  push: ArrowUp,
  sync: RefreshCw,
  fetch: Download,
  'cloud-download': CloudDownload,
  checkout: GitBranch,
  'create-branch': GitBranchPlus,
  'git-worktree': FolderGit2,
  'new-folder': FolderPlus,
  'empty-window': AppWindow,
  merge: GitMerge,
  stash: Archive,
  remote: Cloud,
  tag: Tag,
  'git-submodule': Package,
  'list-view': List,
  'tree-view': FolderTree,
  'collapse-all': ChevronsDownUp,
  'expand-all': ChevronsUpDown,
  more: MoreHorizontal,
  move: Move,
  // Editor title actions.
  'open-preview': Eye,
  'open-preview-side': Columns2,
  // "Open beside" for a file with no preview flavour — same split glyph as the
  // preview variant above, since only one of the two is ever shown per menu.
  'open-to-the-side': Columns2,
  help: CircleHelp,
  'json-schema': FileJson,
  // Simple file dialog — toggle hidden files.
  eye: Eye,
  'eye-off': EyeOff,
  // Agent session editor — timeline navigation.
  'go-to-plan': ListChecks,
  'timeline-prev': ChevronUp,
  'timeline-next': ChevronDown,
  'timeline-top': ArrowUpToLine,
  'timeline-bottom': ArrowDownToLine,
  'compare-changes': FileDiff,
  'diff-previous-change': ArrowUp,
  'diff-next-change': ArrowDown,
  // Quick pick item buttons (command palette "remove from recently used").
  x: X,
  // Clipboard and file management (Explorer / editor context menus).
  cut: Scissors,
  copy: Copy,
  paste: ClipboardPaste,
  duplicate: CopyPlus,
  'find-in-folder': FolderSearch,
  'open-with': ExternalLink,
  reveal: FolderOpen,
  'folder-opened': FolderOpen,
  focus: Focus,
  // Editor tabs.
  close: X,
  'reopen-with': Files,
  // Remote Explorer.
  connect: Plug,
  disconnect: Unplug,
  retry: RotateCw,
  'stop-server': CircleStop,
  // Process Explorer.
  kill: CircleX,
  'force-kill': OctagonX,
  // Keyboard Shortcuts editor.
  reset: RotateCcw,
  keyboard: Keyboard,
  when: Braces,
  // Agent session list.
  pin: Pin,
  'pin-off': PinOff,
  'archive-restore': ArchiveRestore,
  // Commit graph.
  'cherry-pick': Cherry,
  // Outline "Go to" submenu.
  'go-to-definition': LocateFixed,
  // Extensions list.
  disable: Ban,
  // Numbered Bookmarks extension.
  bookmark: Bookmark,
  'clear-all': ListX,
  // Status bar entries.
  bell: Bell,
  shield: Shield,
  'vim-normal': VimNormalIcon,
  'vim-insert': VimInsertIcon,
}

const CODICON_IDS = new Set(Object.keys(codiconLibrary))

export function resolveIcon(name: string | undefined): WorkbenchIcon | undefined {
  if (!name) return undefined
  const reference = parseIconReference(name)
  if (reference === undefined) return undefined
  if (reference.modifier === undefined && Object.hasOwn(ICON_MAP, reference.id)) {
    return ICON_MAP[reference.id]
  }
  if (!CODICON_IDS.has(reference.id)) return undefined
  return getCodiconIcon(reference.id, reference.modifier)
}

/** The registered Lucide ids, for the coverage test that guards against typos. */
export function isKnownIcon(name: string): boolean {
  return Object.hasOwn(ICON_MAP, name)
}

/** True when the id is a real codicon glyph (ignores `$(…)` / `~modifier`). */
export function isKnownCodicon(name: string): boolean {
  const reference = parseIconReference(name)
  return reference !== undefined && CODICON_IDS.has(reference.id)
}
