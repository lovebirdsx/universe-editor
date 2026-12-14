/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/editor/DiffEditorInput.ts
 *
 *  Covers both the legacy structural behaviour (id / name / cross-file identity /
 *  serialize) and the new editable working-tree diff: `modifiedEditable` gating,
 *  shared-model acquire/release refcounting, dirty tracking against the on-disk
 *  baseline, and save() writing the edited buffer back through IFileService.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Range } from 'monaco-editor'
import {
  IFileService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IFileService as IFileServiceType,
} from '@universe-editor/platform'
import { DiffEditorInput } from '../DiffEditorInput.js'
import { SaveParticipant } from '../../extensions/SaveParticipant.js'
import { MonacoModelRegistry } from '../../../workbench/editor/monaco/MonacoModelRegistry.js'

function makeFs(initial: Record<string, string> = {}): IFileServiceType & {
  store: Record<string, string>
  writes: Array<{ path: string; content: string }>
} {
  const store = { ...initial }
  const writes: Array<{ path: string; content: string }> = []
  return {
    _serviceBrand: undefined,
    store,
    writes,
    async readFile() {
      throw new Error('not implemented')
    },
    async readFileHead() {
      throw new Error('not implemented')
    },
    async readFileText(resource: URI) {
      const v = store[resource.toString()]
      if (v === undefined) throw new Error('ENOENT')
      return v
    },
    async writeFile(resource: URI, content: Uint8Array | string) {
      const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
      store[resource.toString()] = text
      writes.push({ path: resource.toString(), content: text })
    },
    async exists() {
      return false
    },
    async stat() {
      throw new Error('not implemented')
    },
    async list() {
      return []
    },
    async createDirectory() {},
    async delete() {},
    async rename() {},
    async copy() {},
    async listRecursive() {
      return []
    },
  } as IFileServiceType & {
    store: Record<string, string>
    writes: Array<{ path: string; content: string }>
  }
}

function makeInstantiation(fs: IFileServiceType): InstantiationService {
  const services = new ServiceCollection()
  services.set(IFileService, fs)
  return new InstantiationService(services)
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('DiffEditorInput', () => {
  let fs: ReturnType<typeof makeFs>
  let inst: InstantiationService
  const uri = URI.file('/ws/a.ts')

  beforeEach(() => {
    fs = makeFs()
    inst = makeInstantiation(fs)
  })

  afterEach(() => {
    MonacoModelRegistry._resetForTests()
  })

  it('same-file diff keeps the legacy id / name / modifiedUri', () => {
    const input = inst.createInstance(
      DiffEditorInput,
      uri,
      'base',
      'current',
      undefined,
      undefined,
      false,
    )
    expect(input.id).toBe(`diff:${uri.toString()}`)
    expect(input.getName()).toBe('a.ts (Diff)')
    expect(input.modifiedUri.toString()).toBe(uri.toString())
    expect(input.resource.scheme).toBe('diff')
    expect(input.isCrossFile).toBe(false)
    input.dispose()
  })

  it('cross-file diff exposes both URIs and a distinct id / name', () => {
    const left = URI.file('/ws/a.ts')
    const right = URI.file('/ws/b.ts')
    const input = inst.createInstance(DiffEditorInput, left, 'A', 'B', right, undefined, false)
    expect(input.originalUri.toString()).toBe(left.toString())
    expect(input.modifiedUri.toString()).toBe(right.toString())
    expect(input.getName()).toBe('a.ts ↔ b.ts')
    expect(input.id).toBe(`diff:${left.toString()}↔${right.toString()}`)
    expect(input.isCrossFile).toBe(true)
    const reversed = inst.createInstance(DiffEditorInput, right, 'B', 'A', left, undefined, false)
    expect(reversed.id).not.toBe(input.id)
    input.dispose()
    reversed.dispose()
  })

  it('passing the same URI for both sides falls back to same-file semantics', () => {
    const input = inst.createInstance(
      DiffEditorInput,
      uri,
      'base',
      'current',
      uri,
      undefined,
      false,
    )
    expect(input.id).toBe(`diff:${uri.toString()}`)
    expect(input.getName()).toBe('a.ts (Diff)')
    expect(input.isCrossFile).toBe(false)
    input.dispose()
  })

  it('exposes openableResource only when provided', () => {
    expect(
      inst.createInstance(DiffEditorInput, uri, 'base', 'current', undefined, undefined, false)
        .openableResource,
    ).toBeUndefined()
    const openable = URI.file('/ws/a.ts')
    const input = inst.createInstance(
      DiffEditorInput,
      uri,
      'base',
      'current',
      undefined,
      openable,
      false,
    )
    expect(input.openableResource?.toString()).toBe(openable.toString())
    input.dispose()
  })

  describe('modifiedEditable', () => {
    it('is true for a live same-file diff and false for a snapshot', () => {
      const live = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'work',
        undefined,
        undefined,
        true,
      )
      const snapshot = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'work',
        undefined,
        undefined,
        false,
      )
      expect(live.modifiedEditable).toBe(true)
      expect(snapshot.modifiedEditable).toBe(false)
      live.dispose()
      snapshot.dispose()
    })

    it('is false for a cross-file compare even when liveModified is set', () => {
      const right = URI.file('/ws/b.ts')
      const input = inst.createInstance(DiffEditorInput, uri, 'A', 'B', right, undefined, true)
      expect(input.modifiedEditable).toBe(false)
      input.dispose()
    })
  })

  describe('shared modified model', () => {
    it('acquires the registry model and refcounts via paired release', () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      expect(MonacoModelRegistry.peek(uri)).toBe(model)
      expect(model.getValue()).toBe('disk')
      // Re-acquiring bumps the refcount; the entry stays until every holder releases.
      expect(input.acquireModifiedModel()).toBe(model)
      expect(MonacoModelRegistry.peek(uri)).toBe(model)
      expect(model.isDisposed()).toBe(false)

      input.releaseModifiedModel()
      expect(MonacoModelRegistry.peek(uri)).toBe(model)
      expect(model.isDisposed()).toBe(false)

      input.releaseModifiedModel()
      expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
      expect(model.isDisposed()).toBe(true)

      // dispose() holds no ref — releasing past the last holder is a no-op.
      input.releaseModifiedModel()
      input.dispose()
    })

    it('keeps the shared model alive across dispose (ownership is the component)', () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      input.dispose()
      expect(MonacoModelRegistry.peek(uri)).toBe(model)
      expect(model.isDisposed()).toBe(false)
      input.releaseModifiedModel()
      expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
      expect(model.isDisposed()).toBe(true)
    })

    it('stays clean when the file is not on disk (session-added file)', async () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'new-buffer',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      expect(input.isDirty).toBe(false)
      model.setValue('edited')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      input.dispose()
    })

    // 回归（OOM 的「写入侧」）：盘上行尾混写而缓冲区只有一种行尾，拿原始盘上文本当干净基线会
    // 把未动过的缓冲区报成脏——脏的 diff 又会被外部变更监听跳过，于是它同时卡在旧内容上。
    it('stays clean when the disk text mixes line endings', async () => {
      const diskText = 'one\r\ntwo\nthree\r\n'
      fs.store[uri.toString()] = diskText
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        diskText,
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      expect(model.getValue()).toBe('one\r\ntwo\r\nthree\r\n')
      expect(input.isDirty).toBe(false)

      model.setValue('one\r\ntwo\r\nEDITED\r\n')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      input.dispose()
    })

    it('clears dirty after an IME composition is cancelled (insert then delete)', async () => {
      fs.store[uri.toString()] = 'abc'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'abc',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      // Establish the saved baseline the same way a real save does.
      await input.save()
      expect(input.isDirty).toBe(false)

      model.pushEditOperations(null, [{ range: new Range(1, 2, 1, 2), text: 'n' }], () => null)
      expect(model.getValue()).toBe('anbc')
      expect(input.isDirty).toBe(true)

      model.pushEditOperations(null, [{ range: new Range(1, 2, 1, 3), text: '' }], () => null)
      expect(model.getValue()).toBe('abc')
      expect(input.isDirty).toBe(false)

      input.releaseModifiedModel()
      input.dispose()
    })
  })

  describe('remount keeps a mirrored unsaved buffer', () => {
    // 回归：live diff 修改侧未保存时切走再切回（组件卸载 → 模型引用计数归零被 dispose →
    // 重挂载以镜像的未保存文本为种子），异步读盘拿到的仍是旧磁盘文本。把种子当成「陈旧快照」
    // 提升会 setValue 回磁盘内容：用户的未保存编辑丢失，Monaco 的 flush 还会把光标打回 1:1。
    it('keeps the unsaved text and dirty state when the diff remounts', async () => {
      fs.store[uri.toString()] = 'disk-v1'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk-v1',
        undefined,
        undefined,
        true,
      )
      const first = input.acquireModifiedModel()
      await flush()
      expect(input.isDirty).toBe(false)

      first.setValue('unsaved-edit')
      expect(input.isDirty).toBe(true)
      // DiffLiveContentSyncContribution mirrors the live buffer into the input.
      input.update(input.originalContent, first.getValue())
      input.releaseModifiedModel()
      expect(first.isDisposed()).toBe(true)

      const second = input.acquireModifiedModel()
      expect(second.getValue()).toBe('unsaved-edit')
      await flush()

      expect(second.getValue()).toBe('unsaved-edit')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      input.dispose()
    })

    // 首次读盘的 promise 跨越「卸载 → 重挂载」才返回时，旧回调捕获的种子版本号会与
    // 新模型的版本号撞车（都从 1 开始）；不认模型实例就会把磁盘文本写进重挂载后的缓冲区。
    it('ignores a disk read that lands after the model was re-acquired', async () => {
      let resolveRead: (text: string) => void = () => undefined
      const pending = new Promise<string>((resolve) => {
        resolveRead = resolve
      })
      const pendingFs = makeFs()
      pendingFs.readFileText = () => pending
      const input = makeInstantiation(pendingFs).createInstance(
        DiffEditorInput,
        uri,
        'head',
        'stale-v1',
        undefined,
        undefined,
        true,
      )
      const first = input.acquireModifiedModel()
      first.setValue('unsaved-edit')
      input.update(input.originalContent, first.getValue())
      input.releaseModifiedModel()
      expect(first.isDisposed()).toBe(true)

      const second = input.acquireModifiedModel()
      expect(second.getValue()).toBe('unsaved-edit')

      resolveRead('stale-v1')
      await flush()

      expect(second.getValue()).toBe('unsaved-edit')
      input.releaseModifiedModel()
      input.dispose()
    })
  })

  describe('stale seeded modified content', () => {
    const staleInput = (targetInst = inst) =>
      targetInst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'stale-v1',
        undefined,
        undefined,
        true,
      )

    it('adopts the newer on-disk text for a freshly seeded model and stays clean', async () => {
      fs.store[uri.toString()] = 'disk-v2'
      const input = staleInput()
      const model = input.acquireModifiedModel()
      expect(model.getValue()).toBe('stale-v1')

      await flush()

      expect(model.getValue()).toBe('disk-v2')
      expect(input.isDirty).toBe(false)
      // Save All must write the refreshed text, never the stale seed.
      await input.save()
      expect(fs.writes).toEqual([{ path: uri.toString(), content: 'disk-v2' }])
      expect(fs.store[uri.toString()]).toBe('disk-v2')
      input.releaseModifiedModel()
      input.dispose()
    })

    it('never clobbers a pre-existing shared model and reports its dirty state', async () => {
      fs.store[uri.toString()] = 'disk-v2'
      const shared = MonacoModelRegistry.acquire(uri, 'unsaved-edit')
      const input = staleInput()
      const model = input.acquireModifiedModel()
      expect(model).toBe(shared)

      await flush()

      expect(model.getValue()).toBe('unsaved-edit')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      MonacoModelRegistry.release(uri)
      input.dispose()
    })

    it('preserves an edit made before the async disk read lands', async () => {
      let resolveRead: (text: string) => void = () => undefined
      const pending = new Promise<string>((resolve) => {
        resolveRead = resolve
      })
      const pendingFs = makeFs()
      pendingFs.readFileText = async () => pending
      const input = staleInput(makeInstantiation(pendingFs))
      const model = input.acquireModifiedModel()
      model.setValue('user-edit')

      resolveRead('disk-v2')
      await flush()

      expect(model.getValue()).toBe('user-edit')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      input.dispose()
    })
  })

  describe('save', () => {
    it('writes the edited shared model through IFileService and clears dirty', async () => {
      const uri = URI.file('/ws/a.txt')
      fs.store[uri.toString()] = 'disk'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      model.setValue('edited')
      expect(input.isDirty).toBe(true)

      const ok = await input.save()

      expect(ok).toBe(true)
      expect(fs.writes).toEqual([{ path: uri.toString(), content: 'edited' }])
      expect(input.isDirty).toBe(false)
      input.dispose()
    })

    it('forwards the save reason to save participants', async () => {
      const uri = URI.file('/ws/reason.txt')
      fs.store[uri.toString()] = 'disk'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      model.setValue('edited')
      const participate = vi.spyOn(SaveParticipant, 'participate')

      await input.save(3)

      expect(participate).toHaveBeenLastCalledWith(model, 3)
      participate.mockRestore()
      input.dispose()
    })

    it('preserves a leading BOM when writing the edited buffer', async () => {
      const bomUri = URI.file('/ws/bom.txt')
      fs.store[bomUri.toString()] = '﻿hello'
      const input = inst.createInstance(
        DiffEditorInput,
        bomUri,
        'head',
        'hello',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      model.setValue('hello!')
      expect(input.isDirty).toBe(true)

      await input.save()

      expect(fs.writes).toContainEqual({ path: bomUri.toString(), content: '﻿hello!' })
      expect(input.isDirty).toBe(false)
      input.dispose()
    })

    it('is a no-op for a snapshot diff', async () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'parent',
        'commit',
        undefined,
        undefined,
        false,
      )
      const ok = await input.save()
      expect(ok).toBe(true)
      expect(fs.writes).toEqual([])
      input.dispose()
    })

    it('is a no-op when the editable model was never acquired', async () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const ok = await input.save()
      expect(ok).toBe(true)
      expect(fs.writes).toEqual([])
      input.dispose()
    })

    it('persists the mirrored buffer when the editable diff has no live model (Save All)', async () => {
      const uri = URI.file('/ws/a.txt')
      fs.store[uri.toString()] = 'disk'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      model.setValue('edited')
      // DiffLiveContentSyncContribution mirrors the live file into the input's
      // buffer while the diff is open.
      input.update('head', 'edited')
      // The component released its ref on unmount and the model died — a
      // background tab hit by Save All has no live model to save from.
      input.releaseModifiedModel()
      expect(input.peekModifiedModel()).toBeUndefined()
      expect(input.isDirty).toBe(true)

      const ok = await input.save()

      expect(ok).toBe(true)
      expect(fs.writes).toEqual([{ path: uri.toString(), content: 'edited' }])
      expect(input.isDirty).toBe(false)
      input.dispose()
    })
  })

  describe('liveModified flip', () => {
    it('clears dirty on flip but leaves the shared model to the component release', async () => {
      const uri = URI.file('/ws/a.txt')
      fs.store[uri.toString()] = 'disk'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk',
        undefined,
        undefined,
        true,
      )
      const model = input.acquireModifiedModel()
      await flush()
      model.setValue('edited')
      expect(input.isDirty).toBe(true)

      input.update('head', 'commit-blob', false)

      expect(input.modifiedEditable).toBe(false)
      expect(input.isDirty).toBe(false)
      // The input no longer owns the ref — the model survives until the
      // component's set-model effect cleanup releases it.
      expect(MonacoModelRegistry.peek(uri)).toBe(model)
      expect(model.isDisposed()).toBe(false)

      input.releaseModifiedModel()
      expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
      expect(model.isDisposed()).toBe(true)
      input.dispose()
    })

    // A rebuilt input (rename / reopened tab) carries unsaved content and a dirty
    // mark but no disk baseline yet; the first acquire must not adopt disk over it.
    it('keeps unsaved content when an already-dirty input first acquires a model', async () => {
      fs.store[uri.toString()] = 'disk-v1'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'unsaved-edit',
        undefined,
        undefined,
        true,
      )
      input.setDirty(true)

      const model = input.acquireModifiedModel()
      await flush()

      expect(model.getValue()).toBe('unsaved-edit')
      expect(input.isDirty).toBe(true)
      input.releaseModifiedModel()
      input.dispose()
    })

    // A read started before the editable side went frozen must not touch the
    // buffer when it lands: the model is still live (the component still holds
    // it while the flip re-runs its set-model effect), so stale disk text would
    // overwrite the user's copy the live sync just mirrored into it.
    it('drops a disk read that lands while the editable side is frozen', async () => {
      const reads: Array<(text: string) => void> = []
      const pendingFs = makeFs()
      pendingFs.readFileText = () => new Promise<string>((resolve) => reads.push(resolve))
      const input = makeInstantiation(pendingFs).createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk-v1',
        undefined,
        undefined,
        true,
      )
      const first = input.acquireModifiedModel()

      input.update('head', 'commit-blob', false)
      reads[0]!('disk-v0')
      await flush()
      expect(first.getValue()).toBe('disk-v1')

      input.update('head', 'disk-v1', true)
      const model = input.acquireModifiedModel()
      reads[1]!('disk-v1')
      await flush()
      expect(model.getValue()).toBe('disk-v1')
      expect(input.isDirty).toBe(false)
      input.releaseModifiedModel()
      input.releaseModifiedModel()
      input.dispose()
    })

    // The component rebuilds the models on a flip, so the editable side comes
    // back as a brand-new seed — it must still adopt the on-disk text.
    it('re-seeds from disk when the editable side comes back after a flip', async () => {
      const uri = URI.file('/ws/a.txt')
      fs.store[uri.toString()] = 'disk-v1'
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'disk-v1',
        undefined,
        undefined,
        true,
      )
      input.acquireModifiedModel()
      await flush()
      input.update('head', 'commit-blob', false)
      input.releaseModifiedModel()

      fs.store[uri.toString()] = 'disk-v2'
      input.update('head', 'disk-v1', true)
      const model = input.acquireModifiedModel()
      await flush()

      expect(model.getValue()).toBe('disk-v2')
      expect(input.isDirty).toBe(false)
      input.releaseModifiedModel()
      input.dispose()
    })
  })

  describe('updateFrom (open de-duplication)', () => {
    it('adopts the incoming input origin', () => {
      const existing = inst.createInstance(
        DiffEditorInput,
        uri,
        'head',
        'worktree',
        undefined,
        undefined,
        true,
      )
      const session = inst.createInstance(
        DiffEditorInput,
        uri,
        'baseline',
        'current',
        undefined,
        undefined,
        true,
      )
      session.setTracksSessionChanges(true)

      existing.updateFrom(session)
      expect(existing.tracksSessionChanges).toBe(true)
      expect(existing.originalContent).toBe('baseline')

      const external = inst.createInstance(
        DiffEditorInput,
        uri,
        'head-2',
        'worktree-2',
        undefined,
        undefined,
        true,
      )
      existing.updateFrom(external)
      expect(existing.tracksSessionChanges).toBe(false)
      expect(existing.originalContent).toBe('head-2')

      existing.dispose()
      session.dispose()
      external.dispose()
    })
  })

  describe('serialize / deserialize (Ctrl+Shift+T, session restore)', () => {
    it('serializes the structural URIs AND both sides content', () => {
      const openable = URI.file('/ws/a.ts')
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        openable,
        false,
      )
      const data = input.serialize() as unknown as Record<string, unknown>
      expect(data['originalContent']).toBe('base')
      expect(data['modifiedContent']).toBe('current')
      expect(URI.revive(data['originalUri'] as never)?.toString()).toBe(uri.toString())
      expect(data['modifiedUri']).toBeUndefined()
      expect(URI.revive(data['openableResource'] as never)?.toString()).toBe(openable.toString())
      input.dispose()
    })

    it('serializes the modified URI for a cross-file compare', () => {
      const left = URI.file('/ws/a.ts')
      const right = URI.file('/ws/b.ts')
      const input = inst.createInstance(DiffEditorInput, left, 'A', 'B', right, undefined, false)
      const data = input.serialize() as unknown as Record<string, unknown>
      expect(URI.revive(data['modifiedUri'] as never)?.toString()).toBe(right.toString())
      input.dispose()
    })

    it('deserialize without an accessor returns null', () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        false,
      )
      expect(DiffEditorInput.deserialize(input.serialize())).toBeNull()
      input.dispose()
    })

    it('round-trips structure AND content through deserialize via accessor', () => {
      const openable = URI.file('/ws/a.ts')
      const original = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        openable,
        false,
      )
      const restored = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(original.serialize(), accessor),
      )
      expect(restored).not.toBeNull()
      expect(restored!.id).toBe(original.id)
      expect(restored!.isCrossFile).toBe(false)
      expect(restored!.openableResource?.toString()).toBe(openable.toString())
      expect(restored!.originalContent).toBe('base')
      expect(restored!.modifiedContent).toBe('current')
      expect(restored!.originalContent).not.toBe(restored!.modifiedContent)
      original.dispose()
      restored?.dispose()
    })

    it('round-trips a cross-file compare identity + content', () => {
      const left = URI.file('/ws/a.ts')
      const right = URI.file('/ws/b.ts')
      const original = inst.createInstance(DiffEditorInput, left, 'A', 'B', right, undefined, false)
      const restored = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(original.serialize(), accessor),
      )
      expect(restored!.isCrossFile).toBe(true)
      expect(restored!.id).toBe(`diff:${left.toString()}↔${right.toString()}`)
      expect(restored!.originalContent).toBe('A')
      expect(restored!.modifiedContent).toBe('B')
      original.dispose()
      restored?.dispose()
    })

    it('round-trips the liveModified flag', () => {
      const live = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        true,
      )
      const snapshot = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        false,
      )
      const restoredLive = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(live.serialize(), accessor),
      )
      const restoredSnapshot = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(snapshot.serialize(), accessor),
      )
      expect(live.liveModified).toBe(true)
      expect(snapshot.liveModified).toBe(false)
      expect(restoredLive!.liveModified).toBe(true)
      expect(restoredSnapshot!.liveModified).toBe(false)
      live.dispose()
      snapshot.dispose()
      restoredLive?.dispose()
      restoredSnapshot?.dispose()
    })

    it('round-trips the session-change origin flag', () => {
      const tracked = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        true,
      )
      tracked.setTracksSessionChanges(true)
      const restoredTracked = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(tracked.serialize(), accessor),
      )
      const trackedData = tracked.serialize() as unknown as Record<string, unknown>
      expect(trackedData['tracksSessionChanges']).toBe(true)
      expect(restoredTracked!.tracksSessionChanges).toBe(true)

      const external = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        true,
      )
      const restoredExternal = inst.invokeFunction((accessor) =>
        DiffEditorInput.deserialize(external.serialize(), accessor),
      )
      expect(external.serialize()).not.toHaveProperty('tracksSessionChanges')
      expect(restoredExternal!.tracksSessionChanges).toBe(false)

      tracked.dispose()
      external.dispose()
      restoredTracked?.dispose()
      restoredExternal?.dispose()
    })

    it('rejects malformed payloads', () => {
      expect(DiffEditorInput.deserialize(null)).toBeNull()
      expect(DiffEditorInput.deserialize({})).toBeNull()
    })

    it('serializeForPersistence keeps full content within budget', () => {
      const input = inst.createInstance(
        DiffEditorInput,
        uri,
        'base',
        'current',
        undefined,
        undefined,
        false,
      )
      expect(input.serializeForPersistence(1024)).toEqual(input.serialize())
      input.dispose()
    })

    it('serializeForPersistence drops content over budget and deserialize skips it', () => {
      const left = URI.file('/ws/a.ts')
      const right = URI.file('/ws/b.ts')
      const input = inst.createInstance(
        DiffEditorInput,
        left,
        'A'.repeat(100),
        'B'.repeat(100),
        right,
        undefined,
        false,
      )
      const data = input.serializeForPersistence(64) as unknown as Record<string, unknown>
      expect(data['contentDropped']).toBe(true)
      expect(data['originalContent']).toBe('')
      expect(data['modifiedContent']).toBe('')
      expect(URI.revive(data['modifiedUri'] as never)?.toString()).toBe(right.toString())
      expect(DiffEditorInput.deserialize(data)).toBeNull()
      input.dispose()
    })
  })
})
