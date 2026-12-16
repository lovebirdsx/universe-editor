/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Unit tests for the prompt-image pure helpers: validation + wire-block shape.
 *--------------------------------------------------------------------------------------------*/

import { MAX_IMAGE_ORIGINAL_BYTES } from '@universe-editor/mobile-protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  bytesToPromptImage,
  composeImageBlocks,
  isSupportedImageMime,
  mimeTypeForFileName,
  parseDataUri,
  prepareImageBlob,
  toPngBase64,
  validateImageResult,
  validateImageSource,
  type ImageLimits,
  type PromptImage,
} from '../promptImage.js'

const LIMITS: ImageLimits = { maxBytes: 5 * 1024 * 1024, maxCount: 3 }

function blobOfSize(size: number, type = 'image/png'): Blob {
  const blob = new Blob([], { type })
  Object.defineProperty(blob, 'size', { value: size })
  return blob
}

function img(over: Partial<PromptImage> = {}): PromptImage {
  return {
    id: 'i1',
    mimeType: 'image/png',
    dataBase64: 'AAAA',
    byteSize: 4,
    ...over,
  }
}

describe('isSupportedImageMime', () => {
  it('accepts the whitelist', () => {
    for (const m of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(isSupportedImageMime(m)).toBe(true)
    }
  })
  it('rejects anything else', () => {
    expect(isSupportedImageMime('image/bmp')).toBe(false)
    expect(isSupportedImageMime('application/pdf')).toBe(false)
    expect(isSupportedImageMime('')).toBe(false)
  })
})

describe('validateImageSource', () => {
  it('accepts a valid image under the limits', () => {
    expect(validateImageSource({ mimeType: 'image/png', byteSize: 1000 }, 0, LIMITS)).toBeNull()
  })
  it('rejects an unsupported type', () => {
    expect(validateImageSource({ mimeType: 'image/bmp', byteSize: 10 }, 0, LIMITS)).toBe(
      'unsupported-type',
    )
  })
  it('rejects an original larger than 50 MB', () => {
    expect(
      validateImageSource(
        { mimeType: 'image/png', byteSize: MAX_IMAGE_ORIGINAL_BYTES + 1 },
        0,
        LIMITS,
      ),
    ).toBe('original-too-large')
  })
  it('accepts originals up to 50 MB for compression even when over the compressed limit', () => {
    expect(
      validateImageSource({ mimeType: 'image/png', byteSize: MAX_IMAGE_ORIGINAL_BYTES }, 0, LIMITS),
    ).toBeNull()
    expect(
      validateImageSource({ mimeType: 'image/png', byteSize: LIMITS.maxBytes + 1 }, 0, LIMITS),
    ).toBeNull()
  })
  it('rejects when the count limit is reached', () => {
    expect(validateImageSource({ mimeType: 'image/png', byteSize: 10 }, 3, LIMITS)).toBe('too-many')
  })
  it('checks type before original size before count', () => {
    expect(
      validateImageSource(
        { mimeType: 'image/bmp', byteSize: MAX_IMAGE_ORIGINAL_BYTES + 1 },
        5,
        LIMITS,
      ),
    ).toBe('unsupported-type')
    expect(
      validateImageSource(
        { mimeType: 'image/png', byteSize: MAX_IMAGE_ORIGINAL_BYTES + 1 },
        5,
        LIMITS,
      ),
    ).toBe('original-too-large')
  })
})

describe('validateImageResult', () => {
  it('accepts bytes at or below the compressed limit', () => {
    expect(validateImageResult({ byteSize: LIMITS.maxBytes }, LIMITS)).toBeNull()
  })
  it('rejects bytes above the compressed limit', () => {
    expect(validateImageResult({ byteSize: LIMITS.maxBytes + 1 }, LIMITS)).toBe('too-large')
  })
})

describe('prepareImageBlob', () => {
  it('compresses an over-5MB original and returns the compressed blob', async () => {
    const original = blobOfSize(8 * 1024 * 1024, 'image/png')
    const compressed = blobOfSize(200 * 1024, 'image/webp')
    const toBlob = vi.fn(() => original)
    const compress = vi.fn(async () => compressed)
    const prepared = await prepareImageBlob(
      { mimeType: 'image/png', byteSize: original.size, toBlob },
      0,
      LIMITS,
      compress,
    )
    expect(prepared).toEqual({ ok: true, blob: compressed })
    expect(toBlob).toHaveBeenCalledTimes(1)
    expect(compress).toHaveBeenCalledWith(original)
  })

  it('rejects an original over 50 MB without materialising or compressing it', async () => {
    const toBlob = vi.fn(() => blobOfSize(10))
    const compress = vi.fn(async (blob: Blob) => blob)
    const prepared = await prepareImageBlob(
      { mimeType: 'image/png', byteSize: MAX_IMAGE_ORIGINAL_BYTES + 1, toBlob },
      0,
      LIMITS,
      compress,
    )
    expect(prepared).toEqual({ ok: false, reason: 'original-too-large' })
    expect(toBlob).not.toHaveBeenCalled()
    expect(compress).not.toHaveBeenCalled()
  })

  it('rejects when the compressed result still exceeds the limit', async () => {
    const original = blobOfSize(8 * 1024 * 1024)
    const compressed = blobOfSize(LIMITS.maxBytes + 1, 'image/webp')
    const prepared = await prepareImageBlob(
      { mimeType: 'image/png', byteSize: original.size, toBlob: () => original },
      0,
      LIMITS,
      vi.fn(async () => compressed),
    )
    expect(prepared).toEqual({ ok: false, reason: 'too-large' })
  })

  it('falls back to the original when compression throws', async () => {
    const small = blobOfSize(4 * 1024 * 1024)
    const compress = vi.fn(async () => {
      throw new Error('canvas unavailable')
    })
    await expect(
      prepareImageBlob(
        { mimeType: 'image/png', byteSize: small.size, toBlob: () => small },
        0,
        LIMITS,
        compress,
      ),
    ).resolves.toEqual({ ok: true, blob: small })

    const large = blobOfSize(8 * 1024 * 1024)
    await expect(
      prepareImageBlob(
        { mimeType: 'image/png', byteSize: large.size, toBlob: () => large },
        0,
        LIMITS,
        compress,
      ),
    ).resolves.toEqual({ ok: false, reason: 'too-large' })
  })

  it('rejects an uncompressed GIF that is still over the limit', async () => {
    const gif = blobOfSize(6 * 1024 * 1024, 'image/gif')
    const prepared = await prepareImageBlob(
      { mimeType: 'image/gif', byteSize: gif.size, toBlob: () => gif },
      0,
      LIMITS,
      vi.fn(async (blob: Blob) => blob),
    )
    expect(prepared).toEqual({ ok: false, reason: 'too-large' })
  })

  it('rejects on count / type before touching or compressing the source', async () => {
    const toBlob = vi.fn(() => blobOfSize(10))
    const compress = vi.fn(async (blob: Blob) => blob)
    await expect(
      prepareImageBlob({ mimeType: 'image/png', byteSize: 10, toBlob }, 3, LIMITS, compress),
    ).resolves.toEqual({ ok: false, reason: 'too-many' })
    await expect(
      prepareImageBlob({ mimeType: 'image/bmp', byteSize: 10, toBlob }, 0, LIMITS, compress),
    ).resolves.toEqual({ ok: false, reason: 'unsupported-type' })
    expect(toBlob).not.toHaveBeenCalled()
    expect(compress).not.toHaveBeenCalled()
  })
})

describe('parseDataUri', () => {
  it('parses a base64 data URI into mime + bytes', () => {
    const parsed = parseDataUri('data:image/jpeg;base64,QUJD')
    expect(parsed).toBeDefined()
    expect(parsed!.mimeType).toBe('image/jpeg')
    expect([...parsed!.bytes]).toEqual([0x41, 0x42, 0x43])
  })

  it('tolerates a missing media type', () => {
    const parsed = parseDataUri('data:;base64,QUJD')
    expect(parsed).toEqual({ mimeType: '', bytes: new Uint8Array([0x41, 0x42, 0x43]) })
  })

  it('returns undefined for non-data URIs and non-base64 payloads', () => {
    expect(parseDataUri('https://example.com/a.jpg')).toBeUndefined()
    expect(parseDataUri('data:image/png,%89PNG')).toBeUndefined()
    expect(parseDataUri('')).toBeUndefined()
    expect(parseDataUri('data:image/png;base64,')).toBeUndefined()
  })

  it('returns undefined for invalid base64', () => {
    expect(parseDataUri('data:image/png;base64,!!!')).toBeUndefined()
  })
})

describe('toPngBase64', () => {
  // The canvas re-encode path needs createImageBitmap (unavailable in node);
  // only the passthrough branch is exercised here — parseDataUri above covers
  // the data-URI decoding that feeds it.
  it('passes a PNG data URI through untouched, without fetch', async () => {
    await expect(toPngBase64('data:image/png;base64,QUJD')).resolves.toBe('QUJD')
  })
})

describe('composeImageBlocks', () => {
  it('maps images to image ContentBlocks', () => {
    const blocks = composeImageBlocks([
      img({ id: 'a', mimeType: 'image/png', dataBase64: 'AAA' }),
      img({ id: 'b', mimeType: 'image/jpeg', dataBase64: 'BBB' }),
    ])
    expect(blocks).toEqual([
      { type: 'image', data: 'AAA', mimeType: 'image/png' },
      { type: 'image', data: 'BBB', mimeType: 'image/jpeg' },
    ])
  })
  it('stamps phone uploads with mobile attachment metadata', () => {
    const blocks = composeImageBlocks([
      {
        id: 'i1',
        attachmentId: 'att-1',
        mimeType: 'image/png',
        dataBase64: 'AAA',
        byteSize: 3,
        name: 'shot.png',
      },
    ])
    expect(blocks).toEqual([
      {
        type: 'image',
        data: 'AAA',
        mimeType: 'image/png',
        _meta: {
          mobileAttachment: {
            id: 'att-1',
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 3,
          },
        },
      },
    ])
  })
  it('returns [] for no images', () => {
    expect(composeImageBlocks([])).toEqual([])
  })
})

describe('mimeTypeForFileName', () => {
  it('maps known image extensions', () => {
    expect(mimeTypeForFileName('a.png')).toBe('image/png')
    expect(mimeTypeForFileName('a.PNG')).toBe('image/png')
    expect(mimeTypeForFileName('a.jpg')).toBe('image/jpeg')
    expect(mimeTypeForFileName('a.jpeg')).toBe('image/jpeg')
    expect(mimeTypeForFileName('a.webp')).toBe('image/webp')
    expect(mimeTypeForFileName('a.gif')).toBe('image/gif')
  })
  it('returns empty for non-images', () => {
    expect(mimeTypeForFileName('a.txt')).toBe('')
    expect(mimeTypeForFileName('noext')).toBe('')
  })
})

describe('bytesToPromptImage', () => {
  it('builds a PromptImage from bytes with inferred mime + name', () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const image = bytesToPromptImage(bytes, 'id1', 'pic.png')
    expect(image.id).toBe('id1')
    expect(image.name).toBe('pic.png')
    expect(image.mimeType).toBe('image/png')
    expect(image.byteSize).toBe(4)
    // Round-trips through base64.
    expect(atob(image.dataBase64)).toHaveLength(4)
  })
})
