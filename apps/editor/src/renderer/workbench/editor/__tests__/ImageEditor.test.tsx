/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ImageEditor interaction tests: wheel zoom, Vim-style local keys, toolbar,
 *  fit/actual-size math and status-bar entry lifecycle.
 *
 *  happy-dom does no layout, so the viewport's client size is injected through
 *  a controllable ResizeObserver stub; image natural dimensions are defined on
 *  the element before firing `load`.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  IEditorGroupsService,
  IEditorResolverService,
  IFileService,
  IStatusBarService,
  InstantiationService,
  ServiceCollection,
  URI,
  type EditorInput,
  type IEditorGroup,
  type IFileStat,
} from '@universe-editor/platform'
import { StatusBarService } from '../../../services/statusbar/StatusBarService.js'
import { ImageEditorInput } from '../../../services/editor/ImageEditorInput.js'
import { ImageEditorViewStateCache } from '../../../services/editor/ImageEditorViewStateCache.js'
import { EditorGroupContext } from '../EditorGroupContext.js'
import { ServicesContext } from '../../useService.js'
import { ImageEditor } from '../ImageEditor.js'

type ResizeCallback = ConstructorParameters<typeof ResizeObserver>[0]

class FakeResizeObserver {
  static readonly instances = new Set<FakeResizeObserver>()

  constructor(readonly callback: ResizeCallback) {
    FakeResizeObserver.instances.add(this)
  }

  observe(): void {}
  unobserve(): void {}

  disconnect(): void {
    FakeResizeObserver.instances.delete(this)
  }
}

let realResizeObserver: typeof ResizeObserver | undefined

beforeEach(() => {
  ImageEditorViewStateCache._resetForTests()
  realResizeObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
})

afterEach(() => {
  cleanup()
  FakeResizeObserver.instances.clear()
  if (realResizeObserver) globalThis.ResizeObserver = realResizeObserver
})

function fireResize(): void {
  for (const observer of [...FakeResizeObserver.instances]) {
    observer.callback([], observer as unknown as ResizeObserver)
  }
}

function makeInput(name: string): ImageEditorInput {
  return new ImageEditorInput(URI.file(`X:/workspace/${name}`))
}

function makeHarness(initial: ImageEditorInput, statImpl?: (resource: URI) => Promise<IFileStat>) {
  const statusBar = new StatusBarService()
  const stat = vi.fn(
    statImpl ??
      (async (resource: URI): Promise<IFileStat> => ({
        resource,
        isFile: true,
        isDirectory: false,
        size: 2048,
        mtime: 0,
      })),
  )
  const fileService = { stat } as unknown as IFileService
  const openEditor = vi.fn()
  const group = {
    id: 1,
    activeEditor: initial,
    activationId: 0,
    lastActivationPreservedFocus: false,
    openEditor,
  } as unknown as IEditorGroup
  const groupsService = { activeGroup: group } as unknown as IEditorGroupsService
  const createEditorInput = vi.fn(
    (_resource: URI) => ({ dispose: () => {} }) as unknown as EditorInput,
  )
  const resolverService = { createEditorInput } as unknown as IEditorResolverService

  const collection = new ServiceCollection()
  collection.set(IStatusBarService, statusBar)
  collection.set(IFileService, fileService)
  collection.set(IEditorGroupsService, groupsService)
  collection.set(IEditorResolverService, resolverService)
  const services = new InstantiationService(collection)

  const renderTree = (input: ImageEditorInput) => (
    <ServicesContext.Provider value={services}>
      <EditorGroupContext.Provider value={group}>
        <ImageEditor key={input.id} input={input} />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>
  )

  const utils = render(renderTree(initial))
  return { ...utils, statusBar, stat, group, openEditor, createEditorInput, renderTree }
}

/** Inject a viewport size and fire the captured ResizeObserver callback. */
function setViewportSize(width: number, height: number): void {
  const viewport = screen.getByTestId('image-viewport')
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: width })
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: height })
  act(() => fireResize())
}

/** Wait for the stat-gated <img>, stamp its natural size and fire load. */
async function loadImage(width: number, height: number): Promise<HTMLImageElement> {
  const image = await screen.findByTestId<HTMLImageElement>('image-content')
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width })
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height })
  fireEvent.load(image)
  return image
}

function transform(): { scale: number; x: number; y: number } {
  const image = screen.getByTestId('image-content')
  const match = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(
    image.style.transform,
  )
  if (!match) throw new Error(`unexpected transform: ${image.style.transform}`)
  return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) }
}

function wheel(target: Element, deltaY: number): boolean {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY })
  // happy-dom's WheelEvent is a UIEvent, so cursor coordinates are dropped.
  Object.assign(event, { clientX: 0, clientY: 0 })
  let prevented = false
  target.addEventListener('wheel', (e) => (prevented = e.defaultPrevented), { once: true })
  act(() => target.dispatchEvent(event))
  return prevented
}

function statusTexts(statusBar: StatusBarService): Map<string, string> {
  return new Map(
    statusBar.entries
      .get()
      .flatMap(({ entry }) => (entry.id === undefined ? [] : [[entry.id, entry.text] as const])),
  )
}

describe('ImageEditor zoom and pan', () => {
  it('zooms on a plain wheel without Ctrl and claims the event', async () => {
    makeHarness(makeInput('pixel.png'))
    await loadImage(100, 100)
    const viewport = screen.getByTestId('image-viewport')
    expect(transform().scale).toBe(1)
    expect(wheel(viewport, -100)).toBe(true)
    expect(transform().scale).toBeGreaterThan(1)
  })

  it('lays the bitmap out at fit size and reports natural-pixel zoom', async () => {
    const harness = makeHarness(makeInput('big.png'))
    setViewportSize(532, 332)
    const image = await loadImage(1000, 500)
    expect(image.style.width).toBe('500px')
    expect(image.style.height).toBe('250px')

    fireEvent.click(screen.getByTestId('image-actual-size'))
    expect(transform()).toEqual({ scale: 2, x: 0, y: 0 })
    expect(statusTexts(harness.statusBar).get('image.status.zoom')).toBe('100%')

    fireEvent.click(screen.getByTestId('image-fit'))
    expect(transform()).toEqual({ scale: 1, x: 0, y: 0 })
    expect(statusTexts(harness.statusBar).get('image.status.zoom')).toBe('Fit')
  })

  it('pans by drag and resets on double-click', async () => {
    makeHarness(makeInput('pixel.png'))
    await loadImage(100, 100)
    const viewport = screen.getByTestId('image-viewport')

    fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(document, { pointerId: 1 })
    expect(transform()).toMatchObject({ x: 10, y: 10 })

    fireEvent.doubleClick(viewport)
    expect(transform()).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('accepts the shared Vim-style keys while focused', async () => {
    makeHarness(makeInput('pixel.png'))
    setViewportSize(400, 600)
    await loadImage(100, 100)
    const root = screen.getByTestId('image-editor')

    fireEvent.keyDown(root, { key: 'i' })
    expect(transform().scale).toBeCloseTo(1.25, 5)

    fireEvent.keyDown(root, { key: '3' })
    fireEvent.keyDown(root, { key: 'i' })
    expect(transform().scale).toBeCloseTo(1.25 ** 4, 5)

    fireEvent.keyDown(root, { key: 'o' })
    expect(transform().scale).toBeCloseTo(1.25 ** 3, 5)

    fireEvent.keyDown(root, { key: 'r' })
    expect(transform()).toEqual({ scale: 1, x: 0, y: 0 })

    fireEvent.keyDown(root, { key: 'h' })
    expect(transform()).toMatchObject({ x: 40, y: 0 })
    fireEvent.keyDown(root, { key: 'l' })
    expect(transform()).toMatchObject({ x: 0, y: 0 })
    fireEvent.keyDown(root, { key: 'j' })
    expect(transform()).toMatchObject({ x: 0, y: -40 })
    fireEvent.keyDown(root, { key: 'k' })
    expect(transform()).toMatchObject({ x: 0, y: 0 })

    fireEvent.keyDown(root, { key: 'd' })
    expect(transform()).toMatchObject({ x: 0, y: -300 })
    fireEvent.keyDown(root, { key: 'u' })
    expect(transform()).toMatchObject({ x: 0, y: 0 })
  })

  it('supports count prefixes and ignores keys while inactive', async () => {
    const input = makeInput('pixel.png')
    const harness = makeHarness(input)
    setViewportSize(400, 600)
    await loadImage(100, 100)
    const root = screen.getByTestId('image-editor')

    fireEvent.keyDown(root, { key: '3' })
    fireEvent.keyDown(root, { key: 'j' })
    expect(transform()).toMatchObject({ x: 0, y: -120 })
    ;(harness.group as { activeEditor?: unknown }).activeEditor = undefined
    harness.rerender(harness.renderTree(input))
    fireEvent.keyDown(root, { key: 'j' })
    expect(transform()).toMatchObject({ x: 0, y: -120 })
  })

  it('keeps the shared toolbar buttons working and focuses on mount', async () => {
    const input = makeInput('pixel.png')
    makeHarness(input)
    await loadImage(100, 100)
    const root = screen.getByTestId('image-editor')
    expect(document.activeElement).toBe(root)

    // The editor-group focus pass reaches the preview through ImageEditorInput.
    ;(document.activeElement as HTMLElement).blur()
    expect(input.focus(1)).toBe(true)
    expect(document.activeElement).toBe(root)

    fireEvent.click(screen.getByTestId('image-zoom-in'))
    expect(transform().scale).toBeCloseTo(1.25, 5)
    fireEvent.click(screen.getByTestId('image-zoom-out'))
    expect(transform().scale).toBe(1)
  })

  it('publishes stable status entries and removes them when inactive', async () => {
    const input = makeInput('pixel.png')
    const harness = makeHarness(input)
    await loadImage(640, 480)

    expect([...statusTexts(harness.statusBar).keys()]).toEqual([
      'image.status.dimensions',
      'image.status.size',
      'image.status.zoom',
    ])
    expect(statusTexts(harness.statusBar).get('image.status.dimensions')).toBe('640x480')
    expect(statusTexts(harness.statusBar).get('image.status.size')).toBe('2.0 KB')
    ;(harness.group as { activeEditor?: unknown }).activeEditor = undefined
    harness.rerender(harness.renderTree(input))
    expect(harness.statusBar.entries.get()).toHaveLength(0)
  })

  it('resets zoom and reloads when the resource changes', async () => {
    const first = makeInput('first.png')
    const harness = makeHarness(first)
    await loadImage(100, 100)
    fireEvent.click(screen.getByTestId('image-zoom-in'))
    expect(transform().scale).toBeCloseTo(1.25, 5)

    const second = makeInput('second.png')
    ;(harness.group as { activeEditor?: unknown }).activeEditor = second
    harness.rerender(harness.renderTree(second))

    const image = await loadImage(800, 600)
    expect(harness.stat).toHaveBeenLastCalledWith(second.resource)
    expect(image.getAttribute('src')).toContain('second.png')
    expect(transform()).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('restores zoom and pan after switching tabs away and back', async () => {
    const first = makeInput('first.png')
    const harness = makeHarness(first)
    setViewportSize(400, 600)
    await loadImage(100, 100)
    const root = screen.getByTestId('image-editor')

    fireEvent.keyDown(root, { key: 'i' })
    fireEvent.keyDown(root, { key: 'j' })
    const saved = transform()
    expect(saved.scale).toBeCloseTo(1.25, 5)
    expect(saved.y).not.toBe(0)

    const second = makeInput('second.png')
    ;(harness.group as { activeEditor?: unknown }).activeEditor = second
    harness.rerender(harness.renderTree(second))
    await loadImage(100, 100)
    expect(transform()).toEqual({ scale: 1, x: 0, y: 0 })
    ;(harness.group as { activeEditor?: unknown }).activeEditor = first
    harness.rerender(harness.renderTree(first))
    await loadImage(100, 100)
    expect(transform()).toEqual(saved)
  })
})

describe('ImageEditor failure states', () => {
  it('reports a missing file separately from a decode failure', async () => {
    makeHarness(makeInput('gone.png'), async () => {
      throw new Error('ENOENT')
    })

    const error = await screen.findByTestId('image-error')
    expect(error.textContent).toContain('Cannot open this image.')
    expect(error.textContent).toContain('moved, renamed or deleted')
    expect(error.textContent).toContain('gone.png')
    // stat failed, so the <img> was never rendered.
    expect(screen.queryByTestId('image-content')).toBeNull()
  })

  it('explains an invalid image and offers to open the raw file as text', async () => {
    const input = makeInput('broken.svg')
    const harness = makeHarness(input)

    fireEvent.error(await screen.findByTestId('image-content'))

    const error = await screen.findByTestId('image-error')
    expect(error.textContent).toContain('Cannot display this image.')
    expect(error.textContent).toContain('not a valid image')

    fireEvent.click(screen.getByTestId('image-open-as-text'))
    expect(harness.createEditorInput).toHaveBeenCalledWith(input.resource, 'file')
    expect(harness.openEditor).toHaveBeenCalledTimes(1)
  })
})
