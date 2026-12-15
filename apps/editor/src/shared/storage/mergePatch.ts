/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  RFC 7396-style JSON merge patch helpers used to sync GLOBAL storage across windows.
 *--------------------------------------------------------------------------------------------*/

type PlainObject = Record<string, unknown>

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function cloneMergeValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneMergeValue(item)) as T
  }
  if (isPlainObject(value)) {
    const out: PlainObject = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneMergeValue(item)
    }
    return out as T
  }
  return value
}

export function mergeValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => mergeValuesEqual(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    return aKeys.every((key) => key in b && mergeValuesEqual(a[key], b[key]))
  }
  return false
}

/**
 * Apply a merge patch: plain objects merge key-by-key, `null` deletes a key,
 * arrays and primitives replace the previous value. A top-level null yields
 * `undefined` (the caller treats that as "remove the key").
 */
export function applyMergePatch(base: unknown, patch: unknown): unknown {
  if (patch === null) return undefined
  if (!isPlainObject(patch)) return cloneMergeValue(patch)
  const out: PlainObject = isPlainObject(base) ? cloneMergeValue(base) : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key]
    } else if (value !== undefined) {
      out[key] = applyMergePatch(out[key], value)
    }
  }
  return out
}

/**
 * Build the smallest merge patch turning `base` into `current`, or `undefined`
 * when they are equal. Object keys removed from `current` become `null`.
 */
export function diffMergePatch(base: unknown, current: unknown): unknown | undefined {
  if (isPlainObject(base) && isPlainObject(current)) {
    const patch: PlainObject = {}
    for (const key of Object.keys(current)) {
      const next = current[key]
      if (next === undefined) continue
      if (!(key in base)) {
        patch[key] = cloneMergeValue(next)
        continue
      }
      const prev = base[key]
      if (isPlainObject(prev) && isPlainObject(next)) {
        const child = diffMergePatch(prev, next)
        if (child !== undefined) patch[key] = child
      } else if (!mergeValuesEqual(prev, next)) {
        patch[key] = cloneMergeValue(next)
      }
    }
    for (const key of Object.keys(base)) {
      if (!(key in current) || current[key] === undefined) patch[key] = null
    }
    return Object.keys(patch).length > 0 ? patch : undefined
  }
  return mergeValuesEqual(base, current) ? undefined : cloneMergeValue(current)
}
