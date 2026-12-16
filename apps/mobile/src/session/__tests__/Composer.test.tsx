import type {
  MobileAttachmentKind,
  MobileAttachmentUploadResult,
  MobilePromptRefSuggestion,
  ResolvePromptRefResult,
} from '@universe-editor/mobile-protocol'
import {
  MAX_IMAGE_ATTACHMENTS_PER_PROMPT,
  MAX_IMAGE_ORIGINAL_BYTES,
} from '@universe-editor/mobile-protocol'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { strings } from '../../strings.js'
import { Composer, draftKey, legacyDraftKey, readDraft, writeDraft } from '../Composer.js'
import type { ComposerProps } from '../Composer.js'
import { SLASH_USAGE_STORAGE_KEY } from '../slashUsage.js'

const downscaleMock = vi.hoisted(() => vi.fn<(blob: Blob) => Promise<Blob>>(async (blob) => blob))
vi.mock('../imageCompression.js', () => ({ downscaleImage: downscaleMock }))

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  downscaleMock.mockReset()
  downscaleMock.mockImplementation(async (blob) => blob)
})

function renderComposer(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn(async () => undefined)
  const onStop = vi.fn(async () => undefined)
  const onUploadAttachment = vi.fn(
    async (_file: File, _kind: MobileAttachmentKind): Promise<MobileAttachmentUploadResult> => ({
      id: 'att-1',
      kind: 'image' as const,
      name: 'shot.png',
      mimeType: 'image/png',
      size: 3,
      createdAt: 1,
    }),
  )
  const onNotice = vi.fn()
  const onDraftChange = vi.fn()
  const searchPromptRefs = vi.fn(async () => [])
  const resolvePromptRef = vi.fn(
    async (kind: 'commit' | 'chatContext'): Promise<ResolvePromptRefResult> =>
      kind === 'commit' ? { kind: 'commit', entries: [] } : { kind: 'chatContext' },
  )
  const props: ComposerProps = {
    sessionKey: '1:s1',
    readOnly: false,
    running: false,
    online: true,
    imageSupported: true,
    fileSupported: true,
    commands: [],
    onUploadAttachment,
    fetchDraftImage: vi.fn(async () => new Blob()),
    searchPromptRefs,
    resolvePromptRef,
    onDraftChange,
    onSend,
    onStop,
    onNotice,
    ...overrides,
  }
  const view = render(<Composer {...props} />)
  return {
    onSend,
    onStop,
    onUploadAttachment,
    onNotice,
    onDraftChange,
    searchPromptRefs,
    resolvePromptRef,
    unmount: view.unmount,
  }
}

function pickFile(name: string, type: string): void {
  fireEvent.change(screen.getByTestId('composer-attachment-input'), {
    target: { files: [new File(['abc'], name, { type })] },
  })
}

function pickFiles(...files: File[]): void {
  fireEvent.change(screen.getByTestId('composer-attachment-input'), {
    target: { files },
  })
}

function makeSizedFile(name: string, type: string, size: number): File {
  const file = new File(['abc'], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

async function previewSrc(): Promise<string> {
  const button = await waitFor(() => screen.getByTestId('composer-attachment-image-button'))
  return button.querySelector('img')?.getAttribute('src') ?? ''
}

describe('Composer', () => {
  it('sends a typed prompt and clears the draft', async () => {
    const { onSend } = renderComposer()
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'hello phone' } })

    const send = screen.getByTestId('composer-send')
    fireEvent.click(send)

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello phone', [], [], [], []))
    await waitFor(() => expect(input.value).toBe(''))
    expect(sessionStorage.getItem(draftKey('1:s1'))).toBeNull()
  })

  it('shows stop while running and still allows a queued send', async () => {
    const { onStop } = renderComposer({ running: true })
    expect(screen.getByTestId('composer-stop')).toBeTruthy()
    expect(screen.queryByTestId('composer-send')).toBeNull()

    fireEvent.click(screen.getByTestId('composer-stop'))
    await waitFor(() => expect(onStop).toHaveBeenCalled())

    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'steer' } })
    expect(screen.getByTestId('composer-send')).toBeTruthy()
  })

  it('disables input and send for a read-only session', () => {
    renderComposer({ readOnly: true })
    expect(screen.getByText(strings.composerReadOnly)).toBeTruthy()
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(true)
  })

  it('disables input and explains the PC is offline', () => {
    renderComposer({ online: false })
    expect(screen.getByText(strings.composerOffline)).toBeTruthy()
    expect((screen.getByTestId('composer-input') as HTMLTextAreaElement).disabled).toBe(true)
  })

  describe('keyboard submit', () => {
    const pressEnter = (input: HTMLTextAreaElement, init: KeyboardEventInit = {}): boolean =>
      fireEvent.keyDown(input, { key: 'Enter', ...init })

    it('sends on Enter and clears the draft', async () => {
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: 'hello phone' } })

      // false = defaultPrevented: the textarea must not insert a newline.
      expect(pressEnter(input)).toBe(false)

      await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello phone', [], [], [], []))
      await waitFor(() => expect(input.value).toBe(''))
      expect(sessionStorage.getItem(draftKey('1:s1'))).toBeNull()
    })

    it('keeps modified Enter for a newline', () => {
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: 'line one' } })

      for (const modifier of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const) {
        expect(pressEnter(input, { [modifier]: true })).toBe(true)
      }
      expect(onSend).not.toHaveBeenCalled()
      expect(input.value).toBe('line one')
    })

    it('consumes Enter without sending an empty draft', () => {
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

      expect(pressEnter(input)).toBe(false)
      expect(onSend).not.toHaveBeenCalled()
      expect(input.value).toBe('')
    })

    it('does not send while an attachment is still uploading', async () => {
      const onUploadAttachment = vi.fn(() => new Promise<MobileAttachmentUploadResult>(() => {}))
      const { onSend } = renderComposer({ onUploadAttachment })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: 'hello' } })
      pickFile('shot.png', 'image/png')
      await waitFor(() => expect(onUploadAttachment).toHaveBeenCalled())

      expect(pressEnter(input)).toBe(false)
      expect(onSend).not.toHaveBeenCalled()
    })

    it('sends an attachment-only draft on Enter', async () => {
      const { onSend } = renderComposer()
      pickFile('shot.png', 'image/png')
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() =>
        expect((screen.getByTestId('composer-send') as HTMLButtonElement).disabled).toBe(false),
      )

      expect(pressEnter(input)).toBe(false)

      await waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['att-1'], [], [], []))
    })

    it('does not send the Enter that confirms an IME composition', () => {
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: '你好' } })

      expect(pressEnter(input, { isComposing: true })).toBe(true)
      expect(pressEnter(input, { keyCode: 229 })).toBe(true)
      expect(onSend).not.toHaveBeenCalled()
    })

    it('does not send while the ref panel is loading, then sends after Escape', async () => {
      const searchPromptRefs = vi.fn(
        () => new Promise<readonly MobilePromptRefSuggestion[]>(() => {}),
      )
      const { onSend } = renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: 'hello @src' } })
      await waitFor(() => expect(screen.getByTestId('composer-ref-loading')).toBeTruthy())

      expect(pressEnter(input)).toBe(false)
      expect(onSend).not.toHaveBeenCalled()
      expect(input.value).toBe('hello @src')

      fireEvent.keyDown(input, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('composer-ref-panel')).toBeNull())

      expect(pressEnter(input)).toBe(false)
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('hello @src', [], [], [], []))
    })
  })

  it('uploads a picked photo and sends it without text', async () => {
    const { onSend, onUploadAttachment } = renderComposer()
    const input = screen.getByTestId('composer-attachment-input')
    fireEvent.change(input, {
      target: { files: [new File(['abc'], 'shot.png', { type: 'image/png' })] },
    })

    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledWith(expect.any(File), 'image'))
    const send = screen.getByTestId('composer-send') as HTMLButtonElement
    await waitFor(() => expect(send.disabled).toBe(false))
    fireEvent.click(send)
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['att-1'], [], [], []))
    expect(screen.queryByTestId('composer-attachments')).toBeNull()
  })

  it('treats photos as ordinary files when the agent has no image support', async () => {
    const { onUploadAttachment } = renderComposer({ imageSupported: false })
    const input = screen.getByTestId('composer-attachment-input')
    fireEvent.change(input, {
      target: { files: [new File(['abc'], 'shot.png', { type: 'image/png' })] },
    })

    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledWith(expect.any(File), 'file'))
  })

  it('accepts up to 20 images and rejects the 21st', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    const input = screen.getByTestId('composer-attachment-input')
    const files = Array.from(
      { length: MAX_IMAGE_ATTACHMENTS_PER_PROMPT + 1 },
      (_, index) => new File(['abc'], `shot-${index}.png`, { type: 'image/png' }),
    )
    fireEvent.change(input, { target: { files } })

    await waitFor(() =>
      expect(onUploadAttachment).toHaveBeenCalledTimes(MAX_IMAGE_ATTACHMENTS_PER_PROMPT),
    )
    expect(onNotice).toHaveBeenCalledWith(strings.attachmentTooManyImages)
  })

  it('compresses an over-5MB image before uploading', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    const compressed = new Blob([new Uint8Array(200 * 1024)], { type: 'image/webp' })
    downscaleMock.mockImplementationOnce(async () => compressed)
    pickFiles(makeSizedFile('big.png', 'image/png', 8 * 1024 * 1024))

    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledTimes(1))
    const [file, kind] = onUploadAttachment.mock.calls[0]!
    expect(kind).toBe('image')
    expect(file.type).toBe('image/webp')
    expect(file.size).toBe(200 * 1024)
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('rejects an original over 50 MB without compressing or uploading it', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    pickFiles(makeSizedFile('huge.png', 'image/png', MAX_IMAGE_ORIGINAL_BYTES + 1))

    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(strings.attachmentImageSourceTooLarge),
    )
    expect(downscaleMock).not.toHaveBeenCalled()
    expect(onUploadAttachment).not.toHaveBeenCalled()
  })

  it('rejects when the compressed image still exceeds the limit', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    const compressed = new Blob([new Uint8Array(6 * 1024 * 1024)], { type: 'image/webp' })
    downscaleMock.mockImplementationOnce(async () => compressed)
    pickFiles(makeSizedFile('big.png', 'image/png', 8 * 1024 * 1024))

    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(strings.attachmentImageTooLarge))
    expect(onUploadAttachment).not.toHaveBeenCalled()
  })

  it('rejects a >5MB GIF because GIFs are not compressed', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    pickFiles(makeSizedFile('anim.gif', 'image/gif', 8 * 1024 * 1024))

    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(strings.attachmentImageTooLarge))
    expect(onUploadAttachment).not.toHaveBeenCalled()
  })

  it('rejects a >50MB pasted image', async () => {
    const { onUploadAttachment, onNotice } = renderComposer()
    const file = makeSizedFile('huge.png', 'image/png', MAX_IMAGE_ORIGINAL_BYTES + 1)
    fireEvent.paste(screen.getByTestId('composer-input'), {
      clipboardData: { items: [], files: [file] },
    })

    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(strings.attachmentImageSourceTooLarge),
    )
    expect(downscaleMock).not.toHaveBeenCalled()
    expect(onUploadAttachment).not.toHaveBeenCalled()
  })

  it('counts compressed size toward the per-prompt total', async () => {
    let seq = 0
    const onUploadAttachment = vi.fn(
      async (_file: File, _kind: MobileAttachmentKind): Promise<MobileAttachmentUploadResult> => ({
        id: `att-${++seq}`,
        kind: 'image' as const,
        name: 'shot.png',
        mimeType: 'image/png',
        size: 24.5 * 1024 * 1024,
        createdAt: 1,
      }),
    )
    const { onNotice } = renderComposer({ onUploadAttachment })
    const compressed = new Blob([new Uint8Array(512 * 1024)], { type: 'image/webp' })
    downscaleMock.mockImplementation(async () => compressed)

    pickFiles(makeSizedFile('first.png', 'image/png', 128))
    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getAllByTestId('composer-attachment-image')).toHaveLength(1))
    pickFiles(makeSizedFile('second.png', 'image/png', 128))
    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getAllByTestId('composer-attachment-image')).toHaveLength(2))

    // 49 MB already used; the 8 MB original compresses to 512 KB and fits.
    pickFiles(makeSizedFile('third.png', 'image/png', 8 * 1024 * 1024))
    await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledTimes(3))
    expect(onNotice).not.toHaveBeenCalledWith(strings.attachmentTotalTooLarge)
  })

  it('limits remote sessions to images and rejects other files', () => {
    const { onUploadAttachment, onNotice } = renderComposer({ fileSupported: false })
    const input = screen.getByTestId('composer-attachment-input') as HTMLInputElement
    expect(input.accept).toBe('image/*')

    fireEvent.change(input, {
      target: { files: [new File(['abc'], 'notes.txt', { type: 'text/plain' })] },
    })
    expect(onNotice).toHaveBeenCalledWith(strings.attachmentUnsupportedImage)
    expect(onUploadAttachment).not.toHaveBeenCalled()
  })

  describe('pasting images', () => {
    function pasteImage(type = 'image/png'): boolean {
      const file = new File(['abc'], 'shot.png', { type })
      return fireEvent.paste(screen.getByTestId('composer-input'), {
        clipboardData: {
          items: [{ kind: 'file', type, getAsFile: () => file }],
          files: [file],
        },
      })
    }

    it('uploads a pasted image through the picker path', async () => {
      const { onSend, onUploadAttachment } = renderComposer()

      expect(pasteImage()).toBe(false)
      await waitFor(() =>
        expect(onUploadAttachment).toHaveBeenCalledWith(expect.any(File), 'image'),
      )

      const send = screen.getByTestId('composer-send') as HTMLButtonElement
      await waitFor(() => expect(send.disabled).toBe(false))
      fireEvent.click(send)
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['att-1'], [], [], []))
    })

    it('uploads from files when items expose no image', async () => {
      const { onUploadAttachment } = renderComposer()
      const file = new File(['abc'], 'shot.png', { type: 'image/png' })

      fireEvent.paste(screen.getByTestId('composer-input'), {
        clipboardData: { items: [], files: [file] },
      })

      await waitFor(() =>
        expect(onUploadAttachment).toHaveBeenCalledWith(expect.any(File), 'image'),
      )
    })

    it('leaves a plain text paste to the textarea', () => {
      const { onUploadAttachment } = renderComposer()

      const prevented = fireEvent.paste(screen.getByTestId('composer-input'), {
        clipboardData: {
          items: [{ kind: 'string', type: 'text/plain', getAsString: () => undefined }],
          files: [],
        },
      })

      expect(prevented).toBe(true)
      expect(onUploadAttachment).not.toHaveBeenCalled()
    })

    it('ignores pasted non-image files', () => {
      const { onUploadAttachment } = renderComposer()
      const file = new File(['abc'], 'notes.txt', { type: 'text/plain' })

      const prevented = fireEvent.paste(screen.getByTestId('composer-input'), {
        clipboardData: {
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
          files: [file],
        },
      })

      expect(prevented).toBe(true)
      expect(onUploadAttachment).not.toHaveBeenCalled()
    })

    it('treats a pasted photo as a file when the agent has no image support', async () => {
      const { onUploadAttachment } = renderComposer({ imageSupported: false })

      pasteImage()

      await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledWith(expect.any(File), 'file'))
    })

    it('does not intercept paste when attachments are unavailable', () => {
      const { onUploadAttachment } = renderComposer({
        imageSupported: false,
        fileSupported: false,
      })

      expect(pasteImage()).toBe(true)
      expect(onUploadAttachment).not.toHaveBeenCalled()
    })
  })

  it('keeps a failed upload visible and blocks sending until it is removed', async () => {
    const onUploadAttachment = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'network' })
    })
    const { onNotice } = renderComposer({ onUploadAttachment })
    const input = screen.getByTestId('composer-attachment-input')
    fireEvent.change(input, {
      target: { files: [new File(['abc'], 'notes.txt', { type: 'text/plain' })] },
    })

    await waitFor(() => expect(screen.getByText(strings.attachmentUploadFailed)).toBeTruthy())
    expect(onNotice).toHaveBeenCalledTimes(1)
    expect((screen.getByTestId('composer-send') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText(strings.attachmentRemove))
    expect(screen.queryByTestId('composer-attachments')).toBeNull()
  })

  it('opens and closes the full-screen preview from an image thumbnail', async () => {
    renderComposer()
    pickFile('shot.png', 'image/png')

    const src = await previewSrc()
    expect(src).toMatch(/^blob:/)
    const button = screen.getByTestId('composer-attachment-image-button')
    expect(button.getAttribute('aria-label')).toBe(strings.imagePreviewOpen('shot.png'))

    fireEvent.click(button)
    expect(screen.getByTestId('image-preview')).toBeTruthy()
    expect(screen.getByTestId('image-preview-image').getAttribute('src')).toBe(src)
    expect(document.documentElement.classList.contains('is-scroll-locked')).toBe(true)

    fireEvent.click(screen.getByTestId('image-preview-close'))
    expect(screen.queryByTestId('image-preview')).toBeNull()
    expect(document.documentElement.classList.contains('is-scroll-locked')).toBe(false)
  })

  it('does not make file attachments previewable', async () => {
    renderComposer()
    pickFile('notes.txt', 'text/plain')

    const chip = await waitFor(() => screen.getByTestId('composer-attachment-file'))
    expect(within(chip).queryByTestId('composer-attachment-image-button')).toBeNull()
  })

  it('previews an image while its upload is still pending', async () => {
    const onUploadAttachment = vi.fn(
      () => new Promise<MobileAttachmentUploadResult>(() => undefined),
    )
    renderComposer({ onUploadAttachment })
    pickFile('shot.png', 'image/png')

    const chip = await waitFor(() => screen.getByTestId('composer-attachment-image'))
    expect(chip.className).toContain('composer__chip--uploading')
    fireEvent.click(screen.getByTestId('composer-attachment-image-button'))
    expect(screen.getByTestId('image-preview')).toBeTruthy()
  })

  it('previews an image after its upload failed', async () => {
    const onUploadAttachment = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'network' })
    })
    renderComposer({ onUploadAttachment })
    pickFile('shot.png', 'image/png')

    await waitFor(() => expect(screen.getByText(strings.attachmentUploadFailed)).toBeTruthy())
    fireEvent.click(screen.getByTestId('composer-attachment-image-button'))
    expect(screen.getByTestId('image-preview')).toBeTruthy()
  })

  it('revokes the local preview URL when the attachment is removed', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    renderComposer()
    pickFile('shot.png', 'image/png')
    const src = await previewSrc()
    await waitFor(() =>
      expect(screen.getByTestId('composer-attachment-image').className).toContain(
        'composer__chip--uploaded',
      ),
    )

    fireEvent.click(screen.getByLabelText(strings.attachmentRemove))
    expect(revoke).toHaveBeenCalledWith(src)
    expect(screen.queryByTestId('composer-attachments')).toBeNull()
  })

  it('revokes local preview URLs after a successful send', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const { onSend } = renderComposer()
    pickFile('shot.png', 'image/png')
    const src = await previewSrc()

    const send = screen.getByTestId('composer-send') as HTMLButtonElement
    await waitFor(() => expect(send.disabled).toBe(false))
    fireEvent.click(send)

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['att-1'], [], [], []))
    expect(revoke).toHaveBeenCalledWith(src)
  })

  it('revokes local preview URLs on unmount', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const { unmount } = renderComposer()
    pickFile('shot.png', 'image/png')
    const src = await previewSrc()
    unmount()

    expect(revoke).toHaveBeenCalledWith(src)
  })

  it('hides the attachment entry when neither capability is available', () => {
    renderComposer({ imageSupported: false, fileSupported: false })
    expect(screen.queryByTestId('composer-attach')).toBeNull()
    expect(screen.queryByTestId('composer-attachment-input')).toBeNull()
  })

  it('opens the system picker directly from the attach button', () => {
    renderComposer()
    const input = screen.getByTestId('composer-attachment-input') as HTMLInputElement
    expect(input.hasAttribute('accept')).toBe(false)
    expect(input.multiple).toBe(true)

    const click = vi.spyOn(input, 'click')
    fireEvent.click(screen.getByTestId('composer-attach'))
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('auto-grows with the content and shrinks back', () => {
    renderComposer()
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 400 })
    fireEvent.change(input, { target: { value: 'one\ntwo\nthree\nfour\nfive\nsix' } })
    expect(input.style.height).toBe('132px')

    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 60 })
    fireEvent.change(input, { target: { value: 'one' } })
    expect(input.style.height).toBe('60px')
  })

  it('restores and saves the per-session draft', () => {
    sessionStorage.setItem(legacyDraftKey('1:s1'), 'unfinished')
    renderComposer()
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
    expect(input.value).toBe('unfinished')

    fireEvent.change(input, { target: { value: 'updated' } })
    expect(readDraft('1:s1').text).toBe('updated')
    expect(sessionStorage.getItem(draftKey('2:s2'))).toBeNull()
  })

  it('migrates a legacy per-session draft into the v2 store', () => {
    sessionStorage.setItem(legacyDraftKey('1:s1'), 'legacy text')
    renderComposer()
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

    expect(input.value).toBe('legacy text')
    expect(sessionStorage.getItem(legacyDraftKey('1:s1'))).toBeNull()
    expect(readDraft('1:s1').text).toBe('legacy text')
  })

  it('prunes the least recently written drafts beyond the storage cap', () => {
    for (let index = 0; index < 20; index += 1) {
      writeDraft(`sk-${index}`, `text ${index}`, 0, index)
    }
    writeDraft('sk-new', 'fresh', 0, 100)

    expect(sessionStorage.getItem(draftKey('sk-0'))).toBeNull()
    expect(readDraft('sk-1').text).toBe('text 1')
    expect(readDraft('sk-new').text).toBe('fresh')
  })

  it('applies a backfill over the stored draft and refocuses the input', () => {
    sessionStorage.setItem(legacyDraftKey('1:s1'), 'old draft')
    renderComposer({ prefill: { token: 1, sessionKey: '1:s1', text: '> quoted\n\n' } })
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

    expect(input.value).toBe('> quoted\n\n')
    expect(document.activeElement).toBe(input)
    expect(readDraft('1:s1').text).toBe('> quoted\n\n')
  })

  it('ignores a backfill that belongs to another session', () => {
    sessionStorage.setItem(legacyDraftKey('1:s1'), 'old draft')
    renderComposer({ prefill: { token: 1, sessionKey: '2:s2', text: 'leaked prompt' } })
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

    expect(input.value).toBe('old draft')
    expect(readDraft('1:s1').text).toBe('old draft')
  })

  it('reapplies the same text when the token changes', () => {
    const { rerender } = renderPrefillComposer()

    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
    expect(input.value).toBe('original prompt')

    fireEvent.change(input, { target: { value: 'edited' } })
    rerender(
      <Composer
        {...composerProps({ prefill: { token: 2, sessionKey: '1:s1', text: 'original prompt' } })}
      />,
    )
    expect(input.value).toBe('original prompt')
  })

  describe('slash commands', () => {
    const commands = [
      { name: 'diff', description: 'Review the working tree', inputHint: 'path' },
      { name: 'compact', description: 'Compact the conversation' },
    ]

    const type = (input: HTMLTextAreaElement, value: string): void => {
      fireEvent.change(input, { target: { value } })
    }

    it('opens on / and filters as the user types', () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '/')
      expect(screen.getAllByTestId('composer-command-option')).toHaveLength(2)

      type(input, '/co')
      const options = screen.getAllByTestId('composer-command-option')
      expect(options).toHaveLength(1)
      expect(options[0]?.textContent).toContain('/compact')
    })

    it('does not open when the agent advertises no commands', () => {
      renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '/')
      expect(screen.queryByTestId('composer-command-panel')).toBeNull()
      expect(screen.queryByTestId('composer-quick-entry')).toBeNull()
    })

    it('inserts the picked command and leaves the caret ready for arguments', async () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/di')

      fireEvent.click(screen.getAllByTestId('composer-command-option')[0]!)

      await waitFor(() => expect(input.value).toBe('/diff '))
      expect(input.selectionStart).toBe(6)
      expect(screen.queryByTestId('composer-command-panel')).toBeNull()
      expect(document.activeElement).toBe(input)
    })

    it('closes once the caret leaves the command token', () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/diff hello')

      expect(screen.queryByTestId('composer-command-panel')).toBeNull()
    })

    it('supports arrow keys, Enter and Escape', async () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/')

      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input.value).toBe('/compact '))

      type(input, '/')
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(screen.queryByTestId('composer-command-panel')).toBeNull()
    })

    it('offers the quick entry only for an empty composer', () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      const entry = screen.getByTestId('composer-quick-entry')
      expect(entry.getAttribute('aria-label')).toBe(strings.composerQuickEntry)

      fireEvent.click(entry)
      expect(input.value).toBe('/')
      expect(screen.getByTestId('composer-command-panel')).toBeTruthy()

      type(input, '/di')
      expect(screen.queryByTestId('composer-quick-entry')).toBeNull()
    })

    it('does not pop the list for a restored draft until the user edits', () => {
      sessionStorage.setItem(legacyDraftKey('1:s1'), '/diff')
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      expect(screen.queryByTestId('composer-command-panel')).toBeNull()

      type(input, '/diff ')
      expect(screen.queryByTestId('composer-command-panel')).toBeNull()
      type(input, '/dif')
      expect(screen.getByTestId('composer-command-panel')).toBeTruthy()
    })
  })

  describe('slash command recency', () => {
    const commands = [
      { name: 'diff', description: 'Review the working tree' },
      { name: 'compact', description: 'Compact the conversation' },
    ]

    const type = (input: HTMLTextAreaElement, value: string): void => {
      fireEvent.change(input, { target: { value } })
    }

    it('does not record a command that was only inserted', async () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/di')

      fireEvent.click(screen.getAllByTestId('composer-command-option')[0]!)
      await waitFor(() => expect(input.value).toBe('/diff '))
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBeNull()
    })

    it('moves a sent command to the front of the list', async () => {
      const { onSend } = renderComposer({ commands })
      const composer = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(composer)
      type(composer, '/compact now')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('/compact now', [], [], [], []))
      await waitFor(() => expect(composer.value).toBe(''))
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBe('["compact"]')

      type(composer, '/')
      const options = screen.getAllByTestId('composer-command-option')
      expect(options[0]?.textContent).toContain('/compact')
      expect(options[1]?.textContent).toContain('/diff')
    })

    it('persists the order across a remount', async () => {
      const { onSend, unmount } = renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/compact now')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalled())
      await waitFor(() => expect(input.value).toBe(''))
      unmount()

      renderComposer({ commands })
      const next = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(next)
      type(next, '/')
      expect(screen.getAllByTestId('composer-command-option')[0]?.textContent).toContain('/compact')
    })

    it('does not record plain prompts or unknown commands', async () => {
      const { onSend } = renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, 'hello phone')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(input.value).toBe(''))
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBeNull()

      type(input, '/zzz')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(input.value).toBe(''))
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBeNull()
    })

    it('does not record a failed send', async () => {
      const onNotice = vi.fn()
      const onSend = vi.fn(async () => {
        throw new Error('send failed')
      })
      renderComposer({ commands, onSend, onNotice })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/compact now')
      fireEvent.click(screen.getByTestId('composer-send'))

      await waitFor(() => expect(onNotice).toHaveBeenCalled())
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBeNull()
    })

    it('records a $ skill and ranks it first', async () => {
      const skills = [
        { name: 'diff', description: 'Review the working tree' },
        { name: '$build', description: 'Build the project' },
      ]
      const { onSend } = renderComposer({ commands: skills })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/$build now')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalled())
      await waitFor(() => expect(input.value).toBe(''))
      expect(localStorage.getItem(SLASH_USAGE_STORAGE_KEY)).toBe('["$build"]')

      type(input, '/')
      expect(screen.getAllByTestId('composer-command-option')[0]?.textContent).toContain('/$build')
    })

    it('breaks filter ties by recency', async () => {
      const tied = [
        { name: 'review', description: '' },
        { name: 'rewind', description: '' },
      ]
      const { onSend } = renderComposer({ commands: tied })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/rewind now')
      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalled())
      await waitFor(() => expect(input.value).toBe(''))

      type(input, '/re')
      const options = screen.getAllByTestId('composer-command-option')
      expect(options[0]?.textContent).toContain('/rewind')
      expect(options[1]?.textContent).toContain('/review')
    })

    it('reads an existing usage order at mount', () => {
      localStorage.setItem(SLASH_USAGE_STORAGE_KEY, JSON.stringify(['compact']))
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/')
      expect(screen.getAllByTestId('composer-command-option')[0]?.textContent).toContain('/compact')
    })
  })

  describe('quick entry modes', () => {
    const commands = [
      { name: 'diff', description: 'Review the working tree', inputHint: 'path' },
      { name: 'compact', description: 'Compact the conversation' },
    ]
    const fileRef = {
      kind: 'file' as const,
      label: 'src/a.ts',
      uri: 'file:///workspace/src/a.ts',
    }
    const commitSearchEntry = { kind: 'commit' as const, label: 'Git Commit…', uri: '' }
    const commitEntry = {
      kind: 'commit' as const,
      label: 'a1b2c3d Fix tests',
      uri: 'file:///repo',
      commitHash: 'a'.repeat(40),
      text: 'Fix tests',
    }

    const type = (input: HTMLTextAreaElement, value: string): void => {
      fireEvent.change(input, { target: { value } })
    }

    const openEntry = (): HTMLTextAreaElement => {
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      fireEvent.click(screen.getByTestId('composer-quick-entry'))
      return input
    }

    it('shows the three modes above the slash list and keeps focus on mousedown', () => {
      renderComposer({ commands })
      const input = openEntry()

      expect(input.value).toBe('/')
      expect(screen.getByTestId('composer-quick-tabs')).toBeTruthy()
      expect(screen.getByTestId('composer-quick-tab-command').getAttribute('aria-pressed')).toBe(
        'true',
      )
      expect(screen.getByTestId('composer-quick-tab-file').getAttribute('aria-pressed')).toBe(
        'false',
      )
      expect(screen.getByTestId('composer-quick-tab-context').getAttribute('aria-pressed')).toBe(
        'false',
      )
      expect(fireEvent.mouseDown(screen.getByTestId('composer-quick-tab-file'))).toBe(false)
    })

    it('switches a bare / to @ and # and searches with an empty query', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ commands, searchPromptRefs })
      const input = openEntry()

      fireEvent.click(screen.getByTestId('composer-quick-tab-file'))
      expect(input.value).toBe('@')
      expect(input.selectionStart).toBe(1)
      expect(screen.getByTestId('composer-quick-tab-file').getAttribute('aria-pressed')).toBe(
        'true',
      )
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('@', ''))

      fireEvent.click(screen.getByTestId('composer-quick-tab-context'))
      expect(input.value).toBe('#')
      expect(input.selectionStart).toBe(1)
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('#', ''))
    })

    it('keeps the query and caret while cycling through all three modes', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ commands, searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/co')

      fireEvent.click(screen.getByTestId('composer-quick-tab-file'))
      expect(input.value).toBe('@co')
      expect(input.selectionStart).toBe(3)
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('@', 'co'))

      fireEvent.click(screen.getByTestId('composer-quick-tab-context'))
      expect(input.value).toBe('#co')
      expect(input.selectionStart).toBe(3)
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('#', 'co'))

      fireEvent.click(screen.getByTestId('composer-quick-tab-command'))
      expect(input.value).toBe('/co')
      expect(input.selectionStart).toBe(3)
      const options = screen.getAllByTestId('composer-command-option')
      expect(options).toHaveLength(1)
      expect(options[0]?.textContent).toContain('/compact')
    })

    it('inserts the picked file after switching to @', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ commands, searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)
      type(input, '/src')

      fireEvent.click(screen.getByTestId('composer-quick-tab-file'))
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('@', 'src'))
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))

      await waitFor(() => expect(input.value).toBe('@src/a.ts'))
      expect(input.selectionStart).toBe('@src/a.ts'.length)
      expect(screen.queryByTestId('composer-ref-panel')).toBeNull()
    })

    it('hides the modes for a token that does not start the prompt', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ commands, searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, 'look @src')
      await waitFor(() => expect(screen.getByTestId('composer-ref-panel')).toBeTruthy())
      expect(screen.queryByTestId('composer-quick-tabs')).toBeNull()
    })

    it('hides the modes during the commit second step and restores them on back', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      const resolvePromptRef = vi.fn(
        async (): Promise<ResolvePromptRefResult> => ({ kind: 'commit', entries: [commitEntry] }),
      )
      renderComposer({ commands, searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      await waitFor(() => expect(screen.getByTestId('composer-quick-tabs')).toBeTruthy())
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      expect(await waitFor(() => screen.getByText(strings.promptRefPickCommit))).toBeTruthy()
      expect(screen.queryByTestId('composer-quick-tabs')).toBeNull()

      fireEvent.click(screen.getByTestId('composer-ref-back'))
      await waitFor(() => expect(screen.getByTestId('composer-quick-tabs')).toBeTruthy())
    })

    it('keeps the context mode available without advertised commands', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '@src')
      await waitFor(() => expect(screen.getByTestId('composer-quick-tabs')).toBeTruthy())
      const commandTab = screen.getByTestId('composer-quick-tab-command') as HTMLButtonElement
      expect(commandTab.disabled).toBe(true)
      expect(screen.getByTestId('composer-quick-tab-file').getAttribute('aria-pressed')).toBe(
        'true',
      )

      fireEvent.click(commandTab)
      expect(input.value).toBe('@src')
    })

    it('keeps the modes reachable when the slash query matches nothing', () => {
      renderComposer({ commands })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '/zzz')
      expect(screen.getByTestId('composer-command-panel')).toBeTruthy()
      expect(screen.getByTestId('composer-command-empty').textContent).toContain(
        strings.composerCommandEmpty,
      )
      expect(screen.getByTestId('composer-quick-tabs')).toBeTruthy()

      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input.value).toBe('/zzz')

      fireEvent.click(screen.getByTestId('composer-quick-tab-file'))
      expect(input.value).toBe('@zzz')
    })
  })

  describe('prompt refs', () => {
    const fileRef = {
      kind: 'file' as const,
      label: 'src/a.ts',
      uri: 'file:///workspace/src/a.ts',
    }
    const docsRef = {
      kind: 'docs' as const,
      label: 'Editor User Guide',
      uri: 'file:///docs/user/zh-CN',
      dirPath: '/docs/user/zh-CN',
    }

    const type = (input: HTMLTextAreaElement, value: string): void => {
      fireEvent.change(input, { target: { value } })
    }

    it('queries @ completion and inserts the picked file as a ref', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      const { onSend } = renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, 'look @src')
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('@', 'src'))
      await waitFor(() => expect(screen.getByTestId('composer-ref-option')))

      fireEvent.click(screen.getAllByTestId('composer-ref-option')[0]!)
      await waitFor(() => expect(input.value).toBe('look @src/a.ts'))
      expect(input.selectionStart).toBe('look @src/a.ts'.length)
      expect(screen.queryByTestId('composer-ref-panel')).toBeNull()

      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith(
          'look @src/a.ts',
          [],
          [],
          [],
          [{ ...fileRef, start: 5, end: 14 }],
        ),
      )
    })

    it('queries # completion with its kind label and supports labels with spaces', async () => {
      const searchPromptRefs = vi.fn(async () => [docsRef])
      renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#doc')
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('#', 'doc'))
      const option = await waitFor(() => screen.getByTestId('composer-ref-option'))
      expect(option.textContent).toContain(strings.promptRefKindDocs)

      fireEvent.click(option)
      await waitFor(() => expect(input.value).toBe('#Editor User Guide'))
      expect(input.selectionStart).toBe('#Editor User Guide'.length)
    })

    it('supports arrow keys, Enter and Escape', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef, { ...fileRef, label: 'src/b.ts' }])
      renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '@')
      await waitFor(() => expect(screen.getAllByTestId('composer-ref-option')).toHaveLength(2))

      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input.value).toBe('@src/b.ts'))

      type(input, '')
      await waitFor(() => expect(screen.queryByTestId('composer-ref-panel')).toBeNull())
      type(input, '@')
      await waitFor(() => expect(screen.getByTestId('composer-ref-panel')).toBeTruthy())
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(screen.queryByTestId('composer-ref-panel')).toBeNull()

      type(input, '')
      await waitFor(() => expect(screen.queryByTestId('composer-ref-panel')).toBeNull())
      type(input, '@a')
      await waitFor(() => expect(screen.getByTestId('composer-ref-panel')).toBeTruthy())
    })

    it('waits for composition to end before querying', async () => {
      const searchPromptRefs = vi.fn(async () => [fileRef])
      renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      fireEvent.compositionStart(input)
      type(input, '@a')
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(searchPromptRefs).not.toHaveBeenCalled()

      fireEvent.compositionEnd(input)
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('@', 'a'))
    })

    it('restores refs from storage and sends them', async () => {
      writeDraft('1:s1', 'see @src/a.ts', 14, 1, [{ ...fileRef, start: 4, end: 13 }])
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('see @src/a.ts'))
      expect(readDraft('1:s1').refs).toHaveLength(1)

      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith(
          'see @src/a.ts',
          [],
          [],
          [],
          [{ ...fileRef, start: 4, end: 13 }],
        ),
      )
    })

    it('discards stored refs with invalid identity fields', async () => {
      writeDraft('1:s1', '@', 1, 1, [{ kind: 'file', label: '', uri: '', start: 0, end: 1 }])
      const { onSend } = renderComposer()
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('@'))
      expect(readDraft('1:s1').refs).toBeUndefined()

      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() => expect(onSend).toHaveBeenCalledWith('@', [], [], [], []))
    })

    it('clears tracked refs when a remote draft replaces the text', async () => {
      writeDraft('1:s1', '@src/a.ts', 9, 1, [{ ...fileRef, start: 0, end: 9 }])
      render(
        <Composer
          {...composerProps({
            draft: { text: 'remote text', images: [], revision: 2, updatedAt: 2, source: 'pc' },
          })}
        />,
      )
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('remote text'))
      expect(readDraft('1:s1').refs).toBeUndefined()
    })

    const commitEntry = {
      kind: 'commit' as const,
      label: 'a1b2c3d Fix tests',
      uri: 'file:///repo',
      commitHash: 'a'.repeat(40),
      text: 'Fix tests',
    }
    const commitSearchEntry = { kind: 'commit' as const, label: 'Git Commit…', uri: '' }
    const chatEntry = {
      kind: 'chatContext' as const,
      label: 'CL 1',
      uri: '',
      text: 'body line',
    }

    it('opens the commit list and inserts the picked commit as a ref', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      const resolvePromptRef = vi.fn(
        async (): Promise<ResolvePromptRefResult> => ({
          kind: 'commit',
          entries: [
            commitEntry,
            { ...commitEntry, label: 'b2c3d4e Older', commitHash: 'b'.repeat(40) },
          ],
        }),
      )
      const { onSend } = renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      await waitFor(() => expect(searchPromptRefs).toHaveBeenCalledWith('#', 'Git'))
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))

      expect(resolvePromptRef).toHaveBeenCalledWith('commit', 'Git')
      expect(await waitFor(() => screen.getByText(strings.promptRefPickCommit))).toBeTruthy()
      const options = await waitFor(() => screen.getAllByTestId('composer-ref-option'))
      expect(options).toHaveLength(2)

      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(input.value).toBe('#b2c3d4e Older'))
      expect(screen.queryByTestId('composer-ref-panel')).toBeNull()

      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith(
          '#b2c3d4e Older',
          [],
          [],
          [],
          [
            {
              ...commitEntry,
              label: 'b2c3d4e Older',
              commitHash: 'b'.repeat(40),
              start: 0,
              end: 14,
            },
          ],
        ),
      )
    })

    it('reports an empty commit history and returns to the first list', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      renderComposer({ searchPromptRefs })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      expect(await waitFor(() => screen.getByTestId('composer-ref-empty').textContent)).toContain(
        strings.promptRefCommitEmpty,
      )

      fireEvent.click(screen.getByTestId('composer-ref-back'))
      await waitFor(() => expect(screen.queryByTestId('composer-ref-back')).toBeNull())
      expect(input.value).toBe('#Git')
    })

    it('shows a failure when the commit list cannot be loaded', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      const resolvePromptRef = vi.fn(async () => {
        throw new Error('offline')
      })
      renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      expect(await waitFor(() => screen.getByTestId('composer-ref-failed').textContent)).toContain(
        strings.promptRefFailed,
      )
      expect(input.value).toBe('#Git')
    })

    it('waits for the PC picker and inserts the extension chat context', async () => {
      const searchPromptRefs = vi.fn(async () => [
        { kind: 'chatContext' as const, label: 'Perforce CL', uri: '', chatContextHandle: 3 },
      ])
      let resolvePicker!: (value: ResolvePromptRefResult) => void
      const resolvePromptRef = vi.fn(
        () =>
          new Promise<ResolvePromptRefResult>((resolve) => {
            resolvePicker = resolve
          }),
      )
      const { onSend } = renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#P4')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))

      expect(resolvePromptRef).toHaveBeenCalledWith('chatContext', 'P4', {
        handle: 3,
        label: 'Perforce CL',
      })
      expect(screen.getByTestId('composer-ref-loading').textContent).toContain(
        strings.promptRefWaitForPc,
      )
      expect((screen.getByTestId('composer-send') as HTMLButtonElement).disabled).toBe(true)

      resolvePicker({ kind: 'chatContext', entry: chatEntry })
      await waitFor(() => expect(input.value).toBe('#CL 1'))
      expect(screen.queryByTestId('composer-ref-panel')).toBeNull()

      fireEvent.click(screen.getByTestId('composer-send'))
      await waitFor(() =>
        expect(onSend).toHaveBeenCalledWith(
          '#CL 1',
          [],
          [],
          [],
          [{ ...chatEntry, start: 0, end: 5 }],
        ),
      )
    })

    it('keeps the token when the PC picker is cancelled', async () => {
      const searchPromptRefs = vi.fn(async () => [
        { kind: 'chatContext' as const, label: 'Perforce CL', uri: '', chatContextHandle: 3 },
      ])
      const resolvePromptRef = vi.fn(
        async (): Promise<ResolvePromptRefResult> => ({ kind: 'chatContext' }),
      )
      renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#P4')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))

      // Cancel returns to the first list so the token can be retried without
      // retyping it.
      await waitFor(() => expect(screen.queryByTestId('composer-ref-back')).toBeNull())
      expect(await waitFor(() => screen.getByTestId('composer-ref-option'))).toBeTruthy()
      expect(input.value).toBe('#P4')
    })

    it('swallows Enter while the PC picker is still open', async () => {
      const searchPromptRefs = vi.fn(async () => [
        { kind: 'chatContext' as const, label: 'Perforce CL', uri: '', chatContextHandle: 3 },
      ])
      let resolvePicker!: (value: ResolvePromptRefResult) => void
      const resolvePromptRef = vi.fn(
        () =>
          new Promise<ResolvePromptRefResult>((resolve) => {
            resolvePicker = resolve
          }),
      )
      renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#P4')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      await waitFor(() => expect(screen.getByTestId('composer-ref-loading')))

      // false = defaultPrevented: no newline, no keydown-close of the step.
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
      expect(screen.getByTestId('composer-ref-loading')).toBeTruthy()
      expect(input.value).toBe('#P4')

      resolvePicker({ kind: 'chatContext' })
      await waitFor(() => expect(screen.queryByTestId('composer-ref-back')).toBeNull())
    })

    it('discards a second-step result after the text is edited', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      let resolveCommit!: (value: ResolvePromptRefResult) => void
      const resolvePromptRef = vi.fn(
        () =>
          new Promise<ResolvePromptRefResult>((resolve) => {
            resolveCommit = resolve
          }),
      )
      renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      type(input, '#Git ')
      expect(screen.queryByTestId('composer-ref-back')).toBeNull()

      resolveCommit({ kind: 'commit', entries: [commitEntry] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(input.value).toBe('#Git ')
    })

    it('returns to the first list with Escape instead of dismissing it', async () => {
      const searchPromptRefs = vi.fn(async () => [commitSearchEntry])
      const resolvePromptRef = vi.fn(
        async (): Promise<ResolvePromptRefResult> => ({ kind: 'commit', entries: [] }),
      )
      renderComposer({ searchPromptRefs, resolvePromptRef })
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.focus(input)

      type(input, '#Git')
      fireEvent.click(await waitFor(() => screen.getByTestId('composer-ref-option')))
      await waitFor(() => screen.getByTestId('composer-ref-back'))

      fireEvent.keyDown(input, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('composer-ref-back')).toBeNull())
      expect(input.value).toBe('#Git')
      expect(await waitFor(() => screen.getByTestId('composer-ref-option'))).toBeTruthy()
    })

    it('uses the right prefix for restored draft chips', async () => {
      render(
        <Composer
          {...composerProps({
            draft: {
              text: '',
              images: [],
              refs: [
                {
                  id: 'r1',
                  kind: 'commit',
                  label: 'a1b2c3d Fix tests',
                  start: 0,
                  end: 2,
                },
                { id: 'r2', kind: 'docs', label: 'Guide', start: 0, end: 2 },
              ],
              revision: 1,
              updatedAt: 1,
              source: 'pc',
            },
          })}
        />,
      )

      const chips = await waitFor(() => screen.getByTestId('composer-draft-refs'))
      expect(chips.textContent).toContain('#a1b2c3d Fix tests')
      expect(chips.textContent).toContain('#Guide')
    })
  })

  describe('draft sync', () => {
    const remote = (revision: number, text: string) => ({
      text,
      images: [],
      revision,
      updatedAt: revision,
      source: 'pc' as const,
    })
    const draftImage = {
      id: 'img-1',
      source: 'pc' as const,
      mimeType: 'image/png',
      byteSize: 3,
      name: 'shot.png',
    }

    it('applies a remote draft without publishing it back', async () => {
      const onDraftChange = vi.fn()
      render(<Composer {...composerProps({ draft: remote(4, 'from pc'), onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

      await waitFor(() => expect(input.value).toBe('from pc'))
      expect(onDraftChange).not.toHaveBeenCalled()
    })

    it('publishes a local edit after the debounce without remote fields', async () => {
      const onDraftChange = vi.fn()
      render(<Composer {...composerProps({ draft: remote(4, 'from pc'), onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('from pc'))

      fireEvent.change(input, { target: { value: 'typed here' } })

      await waitFor(() => expect(onDraftChange.mock.calls[0]?.[0]).toBe('typed here'))
      expect(onDraftChange.mock.calls[0]?.[1]).toEqual([])
      expect(onDraftChange.mock.calls[0]?.[2]).toEqual([])
    })

    it('publishes an empty draft when the user deletes everything', async () => {
      let seq = 0
      const onDraftChange = vi.fn<(text: string) => string>(() => `u${(seq += 1)}`)
      render(<Composer {...composerProps({ onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

      fireEvent.change(input, { target: { value: 'abc' } })
      await waitFor(() => expect(onDraftChange).toHaveBeenCalled())
      onDraftChange.mockClear()

      fireEvent.change(input, { target: { value: '' } })
      await waitFor(() => expect(onDraftChange.mock.calls[0]?.[0]).toBe(''))
    })

    it('does not publish or move the caret when the user moves the selection', async () => {
      const onDraftChange = vi.fn()
      render(<Composer {...composerProps({ draft: remote(4, 'hello'), onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('hello'))

      input.focus()
      input.setSelectionRange(2, 2)
      fireEvent.select(input)
      await new Promise((resolve) => setTimeout(resolve, 300))

      expect(input.selectionStart).toBe(2)
      expect(onDraftChange).not.toHaveBeenCalled()
    })

    it('keeps the local selection when remote text is applied', async () => {
      const onDraftChange = vi.fn()
      const { rerender } = render(
        <Composer {...composerProps({ draft: remote(1, 'abcdef'), onDraftChange })} />,
      )
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('abcdef'))

      input.focus()
      input.setSelectionRange(2, 2)
      rerender(<Composer {...composerProps({ draft: remote(2, 'abcdefghij'), onDraftChange })} />)

      await waitFor(() => expect(input.value).toBe('abcdefghij'))
      expect(input.selectionStart).toBe(2)
      expect(onDraftChange).not.toHaveBeenCalled()
    })

    it('places the caret at the end when remote text fills an empty composer', async () => {
      const { rerender } = render(<Composer {...composerProps()} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

      rerender(<Composer {...composerProps({ draft: remote(1, 'remote text') })} />)

      await waitFor(() => expect(input.value).toBe('remote text'))
      expect(input.selectionStart).toBe('remote text'.length)
    })

    it('defers remote text until the local publish is acknowledged', async () => {
      const onDraftChange = vi.fn(() => 'u1')
      const { rerender } = render(<Composer {...composerProps({ onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: 'mine' } })
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1))

      rerender(<Composer {...composerProps({ draft: remote(5, 'theirs'), onDraftChange })} />)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(input.value).toBe('mine')

      rerender(
        <Composer
          {...composerProps({
            draft: remote(5, 'theirs'),
            draftAck: { clientUpdateId: 'u1', revision: 4 },
            onDraftChange,
          })}
        />,
      )

      await waitFor(() => expect(input.value).toBe('theirs'))
      expect(onDraftChange).toHaveBeenCalledTimes(1)
    })

    it('applies remote text even when the remote attachment list changed', async () => {
      const onDraftChange = vi.fn()
      const { rerender } = render(
        <Composer
          {...composerProps({ draft: { ...remote(4, 'a'), images: [draftImage] }, onDraftChange })}
        />,
      )
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toBe('a'))

      rerender(
        <Composer
          {...composerProps({
            draft: { ...remote(5, 'b'), images: [draftImage, { ...draftImage, id: 'img-2' }] },
            onDraftChange,
          })}
        />,
      )

      await waitFor(() => expect(input.value).toBe('b'))
      expect(onDraftChange).not.toHaveBeenCalled()
    })

    it('waits for composition to end before applying remote text', async () => {
      const onDraftChange = vi.fn()
      const { rerender } = render(<Composer {...composerProps({ onDraftChange })} />)
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement

      fireEvent.compositionStart(input)
      rerender(<Composer {...composerProps({ draft: remote(3, '组合词'), onDraftChange })} />)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(input.value).toBe('')

      fireEvent.compositionEnd(input)
      await waitFor(() => expect(input.value).toBe('组合词'))
    })

    it('renders a PC draft picture and can withdraw it', async () => {
      const onDraftChange = vi.fn()
      const draft = { ...remote(4, ''), images: [draftImage] }
      render(<Composer {...composerProps({ draft, onDraftChange })} />)

      expect(screen.getByTestId('composer-draft-images')).toBeTruthy()
      fireEvent.click(screen.getByLabelText(strings.draftImageRemove))

      await waitFor(() => expect(onDraftChange.mock.calls[0]?.[1]).toEqual([]))
    })

    it('shows a draft file from another phone and can withdraw it', async () => {
      const onDraftChange = vi.fn()
      const draft = {
        ...remote(4, ''),
        files: [{ id: 'file-1', name: 'notes.txt', mimeType: 'text/plain', byteSize: 7 }],
      }
      render(<Composer {...composerProps({ draft, onDraftChange })} />)

      expect(screen.getByTestId('composer-draft-files')).toBeTruthy()
      fireEvent.click(screen.getByLabelText(strings.attachmentRemove))

      await waitFor(() => expect(onDraftChange.mock.calls[0]?.[2]).toEqual([]))
    })

    const uploadedDraftImage = {
      id: 'att-1',
      source: 'mobile' as const,
      mimeType: 'image/png',
      byteSize: 3,
      name: 'shot.png',
    }

    it('removes a locally uploaded picture without echoing it back as a remote draft', async () => {
      let seq = 0
      const onDraftChange = vi.fn<ComposerProps['onDraftChange']>(() => `u${(seq += 1)}`)
      const { rerender } = render(<Composer {...composerProps({ onDraftChange })} />)

      pickFile('shot.png', 'image/png')
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1))
      expect(onDraftChange.mock.calls[0]?.[1]).toEqual([
        expect.objectContaining({ id: 'att-1', source: 'mobile' }),
      ])

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            draft: { ...remote(1, ''), images: [uploadedDraftImage] },
            draftAck: { clientUpdateId: 'u1', revision: 1 },
          })}
        />,
      )
      expect(screen.getByTestId('composer-attachment-image')).toBeTruthy()
      expect(screen.queryByTestId('composer-draft-image')).toBeNull()

      fireEvent.click(screen.getByLabelText(strings.attachmentRemove))

      expect(screen.queryByTestId('composer-attachment-image')).toBeNull()
      expect(screen.queryByTestId('composer-draft-image')).toBeNull()
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(2))
      expect(onDraftChange.mock.calls[1]?.[1]).toEqual([])
    })

    it('removes a locally uploaded file without echoing it back as a remote draft', async () => {
      let seq = 0
      const onDraftChange = vi.fn<ComposerProps['onDraftChange']>(() => `u${(seq += 1)}`)
      const onUploadAttachment = vi.fn(async () => ({
        id: 'file-1',
        kind: 'file' as const,
        name: 'notes.txt',
        mimeType: 'text/plain',
        size: 3,
        createdAt: 1,
      }))
      const { rerender } = render(
        <Composer {...composerProps({ onDraftChange, onUploadAttachment })} />,
      )

      pickFile('notes.txt', 'text/plain')
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1))
      expect(onDraftChange.mock.calls[0]?.[2]).toEqual([expect.objectContaining({ id: 'file-1' })])

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            onUploadAttachment,
            draft: {
              ...remote(1, ''),
              files: [{ id: 'file-1', name: 'notes.txt', mimeType: 'text/plain', byteSize: 3 }],
            },
            draftAck: { clientUpdateId: 'u1', revision: 1 },
          })}
        />,
      )
      expect(screen.getByTestId('composer-attachment-file')).toBeTruthy()

      fireEvent.click(screen.getByLabelText(strings.attachmentRemove))

      expect(screen.queryByTestId('composer-attachment-file')).toBeNull()
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(2))
      expect(onDraftChange.mock.calls[1]?.[2]).toEqual([])
    })

    it('drops a confirmed local picture when the shared draft omits it', async () => {
      let seq = 0
      const onDraftChange = vi.fn<ComposerProps['onDraftChange']>(() => `u${(seq += 1)}`)
      const { rerender } = render(<Composer {...composerProps({ onDraftChange })} />)

      pickFile('shot.png', 'image/png')
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1))

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            draft: { ...remote(1, ''), images: [uploadedDraftImage] },
            draftAck: { clientUpdateId: 'u1', revision: 1 },
          })}
        />,
      )
      expect(screen.getByTestId('composer-attachment-image')).toBeTruthy()
      onDraftChange.mockClear()

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            draft: { ...remote(2, ''), images: [] },
            draftAck: { clientUpdateId: 'u1', revision: 1 },
          })}
        />,
      )

      await waitFor(() => expect(screen.queryByTestId('composer-attachment-image')).toBeNull())
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(onDraftChange).not.toHaveBeenCalled()
    })

    it('keeps an unacknowledged local picture until the gateway confirms it', async () => {
      let seq = 0
      const onDraftChange = vi.fn<ComposerProps['onDraftChange']>(() => `u${(seq += 1)}`)
      const { rerender } = render(<Composer {...composerProps({ onDraftChange })} />)

      pickFile('shot.png', 'image/png')
      await waitFor(() => expect(onDraftChange).toHaveBeenCalledTimes(1))
      onDraftChange.mockClear()

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            draft: { ...remote(5, ''), images: [] },
          })}
        />,
      )
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(screen.getByTestId('composer-attachment-image')).toBeTruthy()
      expect(onDraftChange).not.toHaveBeenCalled()

      rerender(
        <Composer
          {...composerProps({
            onDraftChange,
            draft: { ...remote(5, ''), images: [] },
            draftAck: { clientUpdateId: 'u1', revision: 1 },
          })}
        />,
      )
      await waitFor(() => expect(screen.queryByTestId('composer-attachment-image')).toBeNull())
    })
  })
})

function composerProps(overrides: Partial<Parameters<typeof Composer>[0]> = {}): ComposerProps {
  return {
    sessionKey: '1:s1',
    readOnly: false,
    running: false,
    online: true,
    imageSupported: true,
    fileSupported: true,
    commands: [],
    onUploadAttachment: vi.fn(async () => ({
      id: 'att-1',
      kind: 'image' as const,
      name: 'shot.png',
      mimeType: 'image/png',
      size: 3,
      createdAt: 1,
    })),
    fetchDraftImage: vi.fn(async () => new Blob()),
    searchPromptRefs: vi.fn(async () => []),
    resolvePromptRef: vi.fn(
      async (kind: 'commit' | 'chatContext'): Promise<ResolvePromptRefResult> =>
        kind === 'commit' ? { kind: 'commit', entries: [] } : { kind: 'chatContext' },
    ),
    onSend: vi.fn(async () => undefined),
    onStop: vi.fn(async () => undefined),
    onDraftChange: vi.fn(),
    onNotice: vi.fn(),
    ...overrides,
  }
}

function renderPrefillComposer() {
  const props = composerProps({
    prefill: { token: 1, sessionKey: '1:s1', text: 'original prompt' },
  })
  const { rerender } = render(<Composer {...props} />)
  return { rerender }
}
