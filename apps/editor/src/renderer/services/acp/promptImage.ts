/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Prompt images — pictures the user attaches to a prompt by pasting (Ctrl+V)
 *  or dropping an image file. Mirrors the
 *  SelectionContext pipeline: a typed value carried on PromptInput state +
 *  QueuedPrompt, serialized into ACP `image` ContentBlocks on submit.
 *
 *  The bytes live as base64 in memory only (draft cache included) — never on
 *  disk. On the wire an image is an ImageContent block (`{ type:'image', data,
 *  mimeType }`); the agent must advertise `promptCapabilities.image` for it to
 *  be sent (the input gates on that, see PromptInput).
 *--------------------------------------------------------------------------------------------*/

import type { ContentBlock } from '@agentclientprotocol/sdk'
import {
  MAX_IMAGE_ORIGINAL_BYTES,
  type MobileMessageAttachment,
} from '@universe-editor/mobile-protocol'
import { downscaleImage } from './promptImageCompression.js'

export interface PromptImage {
  /** Stable id for React keys + removal, unique within one draft. */
  readonly id: string
  /** MIME type, e.g. `image/png`. One of {@link SUPPORTED_IMAGE_MIME}. */
  readonly mimeType: string
  /** Raw image bytes as a base64 string (no `data:` prefix). */
  readonly dataBase64: string
  /** Decoded byte size of the stored image, used for the chip tooltip and mobile metadata. */
  readonly byteSize: number
  /** Original file name when available from a drop; absent for pastes. */
  readonly name?: string
  /** Phone upload id; present only for attachments uploaded by the mobile PWA. */
  readonly attachmentId?: string
}

/** Limits applied when accepting an image, sourced from `acp.prompt.image.*`. */
export interface ImageLimits {
  /** Max size of a single image in bytes. */
  readonly maxBytes: number
  /** Max number of images attached to one prompt. */
  readonly maxCount: number
}

/** MIME types we accept for pasted or dropped images. */
export const SUPPORTED_IMAGE_MIME: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]

export function isSupportedImageMime(mimeType: string): boolean {
  return SUPPORTED_IMAGE_MIME.includes(mimeType)
}

/** Decoded parts of a base64 `data:` URI. */
export interface ParsedDataUri {
  /** The media type, e.g. `image/jpeg`. Empty when the URI omits it. */
  readonly mimeType: string
  /** The decoded payload bytes. */
  readonly bytes: Uint8Array
}

/**
 * Decode a base64 `data:<mime>;base64,<payload>` URI without touching the
 * network. Pure — returns `undefined` for anything that is not a base64 data
 * URI (the caller falls back to fetch for real URLs). The renderer CSP's
 * `connect-src` does not allow `data:`, so `fetch(dataUri)` is blocked; this
 * path keeps data URIs working without loosening the CSP.
 */
export function parseDataUri(src: string): ParsedDataUri | undefined {
  const match = /^data:([^,]*?),(.*)$/s.exec(src)
  if (!match) return undefined
  const [meta, payload] = [match[1]!, match[2]!]
  if (!/(?:^|;)base64$/i.test(meta)) return undefined
  if (payload.length === 0) return undefined
  const mimeType = meta.slice(0, meta.length - ';base64'.length)
  let bytes: Uint8Array
  try {
    const binary = atob(payload)
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  } catch {
    return undefined
  }
  return { mimeType, bytes }
}

/** Turn an image `src` (a `data:` URI or a fetchable URL) into raw base64 PNG
 *  bytes for the host clipboard: strip the `data:` prefix when already a PNG
 *  data URI, decode other data URIs in-process, otherwise fetch/decode and
 *  re-encode via a canvas. */
export async function toPngBase64(src: string): Promise<string> {
  const pngPrefix = 'data:image/png;base64,'
  if (src.startsWith(pngPrefix)) {
    return src.slice(pngPrefix.length)
  }
  const parsed = parseDataUri(src)
  const blob = parsed
    ? new Blob([parsed.bytes as Uint8Array<ArrayBuffer>], { type: parsed.mimeType })
    : await (await fetch(src)).blob()
  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2d context unavailable')
  ctx.drawImage(bitmap, 0, 0)
  bitmap.close()
  const dataUrl = canvas.toDataURL('image/png')
  return dataUrl.slice(dataUrl.indexOf(',') + 1)
}

export type ImageRejectReason = 'unsupported-type' | 'original-too-large' | 'too-large' | 'too-many'

/**
 * Validate a candidate before reading/decoding its bytes. Pure — returns `null`
 * when acceptable, else the reject reason (type → original size → count).
 */
export function validateImageSource(
  candidate: { readonly mimeType: string; readonly byteSize: number },
  existingCount: number,
  limits: ImageLimits,
): ImageRejectReason | null {
  if (!isSupportedImageMime(candidate.mimeType)) return 'unsupported-type'
  if (candidate.byteSize > MAX_IMAGE_ORIGINAL_BYTES) return 'original-too-large'
  if (existingCount >= limits.maxCount) return 'too-many'
  return null
}

/** Validate the post-compression bytes against the configured per-image limit. */
export function validateImageResult(
  candidate: { readonly byteSize: number },
  limits: ImageLimits,
): ImageRejectReason | null {
  if (candidate.byteSize > limits.maxBytes) return 'too-large'
  return null
}

export interface ImageBlobSource {
  readonly mimeType: string
  readonly byteSize: number
  /** Called only after the source checks pass, so oversized sources are never materialised. */
  readonly toBlob: () => Blob
}

export type PreparedImageBlob =
  | { readonly ok: true; readonly blob: Blob }
  | { readonly ok: false; readonly reason: ImageRejectReason }

/**
 * Shared image-accept pipeline for every prompt entry point: validate source
 * (type / 50MB ceiling / count), compress, then check the compressed size
 * against `limits.maxBytes`. Compression failures fall back to the original.
 */
export async function prepareImageBlob(
  source: ImageBlobSource,
  existingCount: number,
  limits: ImageLimits,
  compress: (blob: Blob) => Promise<Blob> = downscaleImage,
): Promise<PreparedImageBlob> {
  const sourceReason = validateImageSource(source, existingCount, limits)
  if (sourceReason !== null) return { ok: false, reason: sourceReason }
  const original = source.toBlob()
  let result = original
  try {
    result = await compress(original)
  } catch {
    // Keep the original; the result check below still applies.
  }
  const resultReason = validateImageResult({ byteSize: result.size }, limits)
  if (resultReason !== null) return { ok: false, reason: resultReason }
  return { ok: true, blob: result }
}

/**
 * Turn attached images into `image` ContentBlocks to prepend before the user's
 * text. Empty input → `[]`.
 */
export function composeImageBlocks(images: readonly PromptImage[]): readonly ContentBlock[] {
  return images.map((img) => ({
    type: 'image',
    data: img.dataBase64,
    mimeType: img.mimeType,
    ...(img.attachmentId !== undefined
      ? {
          _meta: {
            mobileAttachment: {
              id: img.attachmentId,
              kind: 'image',
              name: img.name !== undefined && img.name !== '' ? img.name : 'image',
              mimeType: img.mimeType,
              size: img.byteSize,
            } satisfies MobileMessageAttachment,
          },
        }
      : {}),
  }))
}

/**
 * Read a browser File/Blob (from paste or drop) into a
 * {@link PromptImage}. Rejects if the reader fails. Does NOT validate — callers
 * run {@link prepareImageBlob} first.
 */
export async function blobToPromptImage(
  file: Blob,
  id: string,
  name?: string,
): Promise<PromptImage> {
  const dataBase64 = await blobToBase64(file)
  return {
    id,
    mimeType: file.type,
    dataBase64,
    byteSize: file.size,
    ...(name !== undefined ? { name } : {}),
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'))
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('Unexpected FileReader result'))
        return
      }
      // Strip the `data:<mime>;base64,` prefix — the wire format wants raw base64.
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(blob)
  })
}

/**
 * Build a {@link PromptImage} from raw bytes (an internal drag carries only a
 * URI, so the file is read via IFileService rather than a browser File). The
 * mime type is inferred from the file extension. Does NOT validate.
 */
export function bytesToPromptImage(bytes: Uint8Array, id: string, fileName: string): PromptImage {
  return {
    id,
    mimeType: mimeTypeForFileName(fileName),
    dataBase64: bytesToBase64(bytes),
    byteSize: bytes.byteLength,
    name: fileName,
  }
}

/** Infer an image MIME type from a file name's extension; '' if not an image. */
export function mimeTypeForFileName(fileName: string): string {
  const ext = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'gif':
      return 'image/gif'
    default:
      return ''
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}
