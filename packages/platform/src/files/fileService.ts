/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inspired by VSCode's IFileService (workbench/services/files).
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../di/instantiation.js'
import type { URI } from '../base/uri.js'
import type { Event } from '../base/event.js'
import type { IFileSystemProviderCapabilities } from './fileSystemProvider.js'

export type FileSystemErrorCode =
  | 'ENOENT'
  | 'EACCES'
  | 'EISDIR'
  | 'EEXIST'
  | 'ENOTEMPTY'
  /** Directory recursion exceeded its depth cap — in practice a symlink cycle. */
  | 'ELOOP'
  | 'FileTooLarge'
  | 'UNKNOWN'

export class FileSystemError extends Error {
  readonly code: FileSystemErrorCode
  constructor(message: string, code: FileSystemErrorCode = 'UNKNOWN') {
    super(message)
    this.code = code
    this.name = 'FileSystemError'
  }
}

export interface IFileStat {
  readonly resource: URI
  readonly isFile: boolean
  readonly isDirectory: boolean
  /** True when the entry is a symbolic link. `isFile`/`isDirectory` then reflect the link target. */
  readonly isSymbolicLink?: boolean
  readonly size: number
  /** Last-modified time as epoch milliseconds. */
  readonly mtime: number
}

export interface IDirectoryEntry {
  readonly name: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  /** True when the entry is a symbolic link. `isFile`/`isDirectory` then reflect the link target. */
  readonly isSymbolicLink?: boolean
}

/**
 * Cross-process filesystem gateway. Implementations live on the main side and
 * are reached from the renderer through `ProxyChannel.toService<IFileService>`.
 * Calls are routed to the `IFileSystemProvider` registered for the resource's
 * URI scheme (see `fileSystemProvider.ts`); a scheme without a provider throws
 * `FileSystemError`.
 */

export type FileOperation = 'created' | 'updated' | 'deleted' | 'moved' | 'copied'

/** A successful write performed through {@link IFileService}. `updated` may also
 *  have created the target (writeFile does not stat first), so directory views
 *  treat it as a possible addition and decide from their own model. */
export interface IFileOperationEvent {
  readonly operation: FileOperation
  readonly resource: URI
  readonly source?: URI
}

export interface IFileService {
  readonly _serviceBrand: undefined

  /** Successful structural writes made through this service, local or remote. */
  readonly onDidRunOperation?: Event<IFileOperationEvent>

  readFile(resource: URI): Promise<Uint8Array>
  /** Reads at most the first `maxBytes` bytes of a file (e.g. binary detection). */
  readFileHead(resource: URI, maxBytes: number): Promise<Uint8Array>
  readFileText(resource: URI, encoding?: 'utf8'): Promise<string>
  writeFile(resource: URI, content: Uint8Array | string): Promise<void>

  exists(resource: URI): Promise<boolean>
  stat(resource: URI): Promise<IFileStat>
  list(resource: URI): Promise<IDirectoryEntry[]>

  /**
   * Resolves the canonical, symlink-followed path of `resource`. For a path that
   * doesn't fully exist yet, the longest existing prefix is resolved (following
   * any symlinks) and the not-yet-created tail is appended verbatim — so a
   * caller can still learn the real location of a target's parent directory.
   * Never throws `ENOENT`; other fs errors propagate as `FileSystemError`.
   *
   * Used as a defense-in-depth check by the extension/agent fs gateway: a
   * text-level path policy can be re-run against the real path to catch symlinks
   * that escape the workspace or point at sensitive locations. Optional:
   * implementations without symlink semantics may omit it.
   */
  realpath?(resource: URI): Promise<URI>

  /**
   * Enumerates the available drive roots (e.g. `['C:', 'D:']`) of the host
   * backing `resource`. Without a resource it keeps the historic local behavior
   * (the `file:` provider). Hosts without drive letters return `[]`.
   * Optional: filesystems without the notion of drives may omit it.
   */
  listDrives?(resource?: URI): Promise<string[]>

  /**
   * Reports what the provider backing `resource`'s scheme can do — most
   * importantly whether `delete({ useTrash: true })` is available (see
   * {@link IFileSystemProviderCapabilities.supportsTrash}).
   *
   * Optional so that test doubles may omit it; the real `FileService` always
   * implements it, as does its `ProxyChannel` proxy in the renderer.
   */
  getCapabilities?(resource: URI): Promise<IFileSystemProviderCapabilities>

  createDirectory(resource: URI): Promise<void>

  /**
   * Deletes a file or directory. For directories, callers must opt in with
   * `recursive: true` to remove non-empty trees; otherwise removing a
   * non-empty directory throws `FileSystemError('ENOTEMPTY')`.
   *
   * With `useTrash: true` the entry is moved to the OS trash / recycle bin
   * instead of being permanently removed (the whole tree goes to trash, so
   * `recursive` is irrelevant in that case). Only pass it after checking
   * `getCapabilities(resource).supportsTrash` — a provider without trash
   * support (any remote host) throws `FileSystemError('UNKNOWN')` rather than
   * quietly deleting permanently. A trash operation that fails at the OS level
   * also surfaces as `FileSystemError('UNKNOWN')`.
   */
  delete(resource: URI, opts?: { recursive?: boolean; useTrash?: boolean }): Promise<void>

  /**
   * Renames or moves `source` to `target`. Without `overwrite: true`, an
   * existing target throws `FileSystemError('EEXIST')`. Cross-device moves
   * are not guaranteed and may throw `UNKNOWN`.
   */
  rename(source: URI, target: URI, opts?: { overwrite?: boolean }): Promise<void>

  /**
   * Copies `source` to `target` (recursively for directories). Without
   * `overwrite: true`, an existing target throws `FileSystemError('EEXIST')`.
   */
  copy(source: URI, target: URI, opts?: { overwrite?: boolean }): Promise<void>

  /**
   * Recursively lists all files under `root`, skipping directories named in
   * `ignore`. Returns URIs (revived across IPC), never raw fsPath strings —
   * results keep the scheme/authority of `root`.
   */
  listRecursive(
    root: URI,
    options?: { ignore?: readonly string[]; maxFiles?: number; maxDepth?: number },
  ): Promise<URI[]>
}

export const IFileService = createDecorator<IFileService>('fileService')
