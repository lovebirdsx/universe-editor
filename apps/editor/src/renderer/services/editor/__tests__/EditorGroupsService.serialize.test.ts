/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for EditorGroupsService.toJSON() / restore().
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EditorInput,
  EditorRegistry,
  GroupDirection,
  IFileService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IFileService as IFileServiceType,
} from '@universe-editor/platform'
import { EditorGroupsService, type ISerializedEditorGroupsState } from '../EditorGroupsService.js'
import { FileEditorInput } from '../FileEditorInput.js'
import { MonacoModelRegistry } from '../../../workbench/editor/monaco/MonacoModelRegistry.js'
import { UntitledEditorInput } from '../UntitledEditorInput.js'

class FakeEditorInput extends EditorInput {
  static readonly TYPE_ID = 'fake.test.editor'
  static deserialize(): FakeEditorInput {
    return new FakeEditorInput()
  }
  override get typeId(): string {
    return FakeEditorInput.TYPE_ID
  }
  override get resource(): URI {
    return URI.from({ scheme: 'fake', path: '/' + Math.random().toString(36).slice(2) })
  }
  override getName(): string {
    return 'Fake'
  }
}

class OtherEditorInput extends EditorInput {
  static readonly TYPE_ID = 'other.test.editor'
  static deserialize(): OtherEditorInput {
    return new OtherEditorInput()
  }
  override get typeId(): string {
    return OtherEditorInput.TYPE_ID
  }
  override get resource(): URI {
    return URI.from({ scheme: 'other', path: '/x' })
  }
  override getName(): string {
    return 'Other'
  }
}

describe('EditorGroupsService serialization', () => {
  let dispose: (() => void) | undefined

  beforeEach(() => {
    const d1 = EditorRegistry.registerEditorProvider({
      typeId: FakeEditorInput.TYPE_ID,
      componentKey: 'fake',
      deserialize: () => FakeEditorInput.deserialize(),
    })
    const d2 = EditorRegistry.registerEditorProvider({
      typeId: OtherEditorInput.TYPE_ID,
      componentKey: 'other',
      deserialize: () => OtherEditorInput.deserialize(),
    })
    dispose = () => {
      d1.dispose()
      d2.dispose()
    }
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
  })

  it('toJSON serialises a single group with a single editor', () => {
    const svc = new EditorGroupsService()
    svc.activeGroup.openEditor(new FakeEditorInput())
    const json = svc.toJSON()
    // The Grid always wraps in a branch root; a single group is its only leaf.
    expect(json.grid.root.type).toBe('branch')
    if (json.grid.root.type === 'branch') {
      expect(json.grid.root.children).toHaveLength(1)
      const leaf = json.grid.root.children?.[0]
      expect(leaf?.type).toBe('leaf')
      if (leaf?.type === 'leaf' && leaf.data) {
        expect(leaf.data.editors).toHaveLength(1)
        expect(leaf.data.editors[0]?.typeId).toBe(FakeEditorInput.TYPE_ID)
      }
    }
    svc.dispose()
  })

  it('toJSON prefers serializeForPersistence and falls back to serialize', () => {
    class BudgetedInput extends EditorInput {
      static readonly TYPE_ID = 'budgeted.test.editor'
      override get typeId(): string {
        return BudgetedInput.TYPE_ID
      }
      override get resource(): URI {
        return URI.from({ scheme: 'budgeted', path: '/x' })
      }
      override getName(): string {
        return 'Budgeted'
      }
      override serialize(): unknown {
        return { raw: true }
      }
      override serializeForPersistence(): unknown {
        return { budgeted: true }
      }
    }
    class RawOnlyInput extends EditorInput {
      static readonly TYPE_ID = 'raw.test.editor'
      override get typeId(): string {
        return RawOnlyInput.TYPE_ID
      }
      override get resource(): URI {
        return URI.from({ scheme: 'raw', path: '/x' })
      }
      override getName(): string {
        return 'Raw'
      }
      override serialize(): unknown {
        return { raw: true }
      }
    }

    class DroppedInput extends EditorInput {
      static readonly TYPE_ID = 'dropped.test.editor'
      override get typeId(): string {
        return DroppedInput.TYPE_ID
      }
      override get resource(): URI {
        return URI.from({ scheme: 'dropped', path: '/x' })
      }
      override getName(): string {
        return 'Dropped'
      }
      override serialize(): unknown {
        return { raw: true }
      }
      override serializeForPersistence(): unknown {
        return null
      }
    }

    const svc = new EditorGroupsService()
    svc.activeGroup.openEditor(new BudgetedInput())
    svc.activeGroup.openEditor(new RawOnlyInput())
    svc.activeGroup.openEditor(new DroppedInput())
    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        expect(leaf.data.editors.map((e) => e.data)).toEqual([
          { budgeted: true },
          { raw: true },
          null,
        ])
      }
    }
    svc.dispose()
  })

  it('toJSON captures activeIndex for multi-editor groups', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    const b = new OtherEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.openEditor(b)
    svc.activeGroup.setActive(a)
    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        expect(leaf.data.editors).toHaveLength(2)
        expect(leaf.data.activeIndex).toBe(0)
      }
    }
    svc.dispose()
  })

  it('toJSON encodes a horizontal split as a branch with two leaves', () => {
    const svc = new EditorGroupsService()
    svc.activeGroup.openEditor(new FakeEditorInput())
    const second = svc.addGroup(svc.activeGroup, GroupDirection.Right)
    second.openEditor(new OtherEditorInput())
    const json = svc.toJSON()
    expect(json.grid.root.type).toBe('branch')
    if (json.grid.root.type === 'branch') {
      expect(json.grid.root.children).toHaveLength(2)
    }
    svc.dispose()
  })

  it('restore rebuilds groups and editors from serialized state', () => {
    const src = new EditorGroupsService()
    src.activeGroup.openEditor(new FakeEditorInput())
    const second = src.addGroup(src.activeGroup, GroupDirection.Right)
    second.openEditor(new OtherEditorInput())
    const json = src.toJSON()
    src.dispose()

    const dst = new EditorGroupsService()
    dst.restore(json)
    expect(dst.groups).toHaveLength(2)
    expect(dst.groups[0]?.count).toBe(1)
    expect(dst.groups[1]?.count).toBe(1)
    expect(dst.groups[0]?.activeEditor?.typeId).toBe(FakeEditorInput.TYPE_ID)
    expect(dst.groups[1]?.activeEditor?.typeId).toBe(OtherEditorInput.TYPE_ID)
    dst.dispose()
  })

  it('restore skips editors with unknown typeId', () => {
    const state: ISerializedEditorGroupsState = {
      grid: {
        root: {
          type: 'branch',
          size: 1,
          children: [
            {
              type: 'leaf',
              size: 1,
              data: {
                editors: [
                  { typeId: 'unknown.type.never.registered', data: null },
                  { typeId: FakeEditorInput.TYPE_ID, data: null },
                ],
                activeIndex: 1,
              },
            },
          ],
        },
        orientation: 0, // Horizontal
        width: 800,
        height: 600,
      },
      activeGroupId: 0,
    }
    const dst = new EditorGroupsService()
    dst.restore(state)
    expect(dst.groups).toHaveLength(1)
    expect(dst.groups[0]?.count).toBe(1)
    expect(dst.groups[0]?.activeEditor?.typeId).toBe(FakeEditorInput.TYPE_ID)
    dst.dispose()
  })

  it('restore leaves a locked-but-empty leaf unlocked', () => {
    // A layout written before the empty-group auto-unlock (or one whose editors
    // all failed to deserialize) must not come back as a locked empty group: it
    // would route every open into a brand-new group.
    const state: ISerializedEditorGroupsState = {
      grid: {
        root: {
          type: 'branch',
          size: 1,
          children: [
            {
              type: 'leaf',
              size: 1,
              data: { editors: [], activeIndex: 0, locked: true },
            },
          ],
        },
        orientation: 0, // Horizontal
        width: 800,
        height: 600,
      },
      activeGroupId: 0,
    }
    const dst = new EditorGroupsService()
    dst.restore(state)
    expect(dst.groups).toHaveLength(1)
    expect(dst.groups[0]?.count).toBe(0)
    expect(dst.groups[0]?.isLocked).toBe(false)
    dst.dispose()
  })

  it('toJSON → restore round-trips the lock of a non-empty group', () => {
    const src = new EditorGroupsService()
    src.activeGroup.openEditor(new FakeEditorInput())
    const second = src.addGroup(src.activeGroup, GroupDirection.Right)
    second.openEditor(new OtherEditorInput())
    second.lock(true)

    const dst = new EditorGroupsService()
    dst.restore(src.toJSON())
    src.dispose()

    expect(dst.groups).toHaveLength(2)
    expect(dst.groups[1]?.isLocked).toBe(true)
    // The unlocked sibling must not pick the lock up on the way through.
    expect(dst.groups[0]?.isLocked).toBe(false)
    dst.dispose()
  })

  it('toJSON includes untitled editors and serialises their content', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    const u = new UntitledEditorInput()
    const b = new OtherEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.openEditor(u)
    svc.activeGroup.openEditor(b)
    svc.activeGroup.setActive(b)
    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        // All three editors should be serialised (UntitledEditorInput now has serialize())
        expect(leaf.data.editors).toHaveLength(3)
        const untitledEntry = leaf.data.editors.find((e) => e.typeId === 'untitled')
        expect(untitledEntry).toBeDefined()
        // b is active — it is at index 2 in the full list
        expect(leaf.data.activeIndex).toBe(2)
      }
    }
    svc.dispose()
  })

  it('toJSON includes untitled editor as active when it is the active editor', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    const u = new UntitledEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.openEditor(u)
    svc.activeGroup.setActive(u)
    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        // Both editors are now persisted
        expect(leaf.data.editors).toHaveLength(2)
        // u is at index 1, and it is the active editor
        expect(leaf.data.activeIndex).toBe(1)
        expect(leaf.data.editors[1]?.typeId).toBe('untitled')
      }
    }
    svc.dispose()
  })

  it('toJSON → restore → toJSON is shape-stable', () => {
    const src = new EditorGroupsService()
    src.activeGroup.openEditor(new FakeEditorInput())
    src.activeGroup.openEditor(new OtherEditorInput())
    const second = src.addGroup(src.activeGroup, GroupDirection.Down)
    second.openEditor(new FakeEditorInput())
    const json1 = src.toJSON()
    src.dispose()

    const dst = new EditorGroupsService()
    dst.restore(json1)
    const json2 = dst.toJSON()
    expect(json2.grid.root.type).toBe(json1.grid.root.type)
    if (json1.grid.root.type === 'branch' && json2.grid.root.type === 'branch') {
      expect(json2.grid.root.children?.length ?? 0).toBe(json1.grid.root.children?.length ?? 0)
    }
    dst.dispose()
  })

  // --- Sticky tabs -----------------------------------------------------------

  it('toJSON omits the sticky field when nothing is sticky', () => {
    const svc = new EditorGroupsService()
    svc.activeGroup.openEditor(new FakeEditorInput())
    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        expect('sticky' in leaf.data).toBe(false)
      }
    }
    svc.dispose()
  })

  it('toJSON records the sticky cursor (index of the last sticky editor)', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    const b = new OtherEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.openEditor(b)
    svc.activeGroup.openEditor(new FakeEditorInput())
    svc.activeGroup.stickEditor(b)

    const json = svc.toJSON()
    if (json.grid.root.type === 'branch') {
      const leaf = json.grid.root.children?.[0]
      if (leaf?.type === 'leaf' && leaf.data) {
        expect(leaf.data.sticky).toBe(0)
      }
    }
    svc.dispose()
  })

  it('restore round-trips sticky order and state', () => {
    const src = new EditorGroupsService()
    const a = new FakeEditorInput()
    const b = new OtherEditorInput()
    const c = new FakeEditorInput()
    src.activeGroup.openEditor(a)
    src.activeGroup.openEditor(b)
    src.activeGroup.openEditor(c)
    src.activeGroup.stickEditor(a)
    src.activeGroup.stickEditor(b)
    const json = src.toJSON()
    src.dispose()

    const dst = new EditorGroupsService()
    dst.restore(json)
    const g = dst.groups[0]!
    expect(g.stickyCount).toBe(2)
    expect(g.isSticky(g.editors[0]!)).toBe(true)
    expect(g.isSticky(g.editors[1]!)).toBe(true)
    expect(g.isSticky(g.editors[2]!)).toBe(false)
    dst.dispose()
  })

  it('restore shifts the sticky cursor when a sticky entry fails to deserialize', () => {
    const state: ISerializedEditorGroupsState = {
      grid: {
        root: {
          type: 'branch',
          size: 1,
          children: [
            {
              type: 'leaf',
              size: 1,
              data: {
                editors: [
                  { typeId: FakeEditorInput.TYPE_ID, data: null },
                  { typeId: 'unknown.type.never.registered', data: null },
                  { typeId: OtherEditorInput.TYPE_ID, data: null },
                ],
                activeIndex: 0,
                sticky: 1,
              },
            },
          ],
        },
        orientation: 0, // Horizontal
        width: 800,
        height: 600,
      },
      activeGroupId: 0,
    }
    const dst = new EditorGroupsService()
    dst.restore(state)
    const g = dst.groups[0]!
    expect(g.count).toBe(2)
    // The un-deserializable entry sat at sticky index 1; only the first survives sticky.
    expect(g.stickyCount).toBe(1)
    expect(g.isSticky(g.editors[0]!)).toBe(true)
    expect(g.isSticky(g.editors[1]!)).toBe(false)
    dst.dispose()
  })

  it('restore collapses the sticky region when consecutive sticky entries fail to deserialize', () => {
    const state: ISerializedEditorGroupsState = {
      grid: {
        root: {
          type: 'branch',
          size: 1,
          children: [
            {
              type: 'leaf',
              size: 1,
              data: {
                // Serialized form: Fake, a, b all sticky (sticky=2), Other not.
                editors: [
                  { typeId: FakeEditorInput.TYPE_ID, data: null },
                  { typeId: 'unknown.type.a', data: null },
                  { typeId: 'unknown.type.b', data: null },
                  { typeId: OtherEditorInput.TYPE_ID, data: null },
                ],
                activeIndex: 0,
                sticky: 2,
              },
            },
          ],
        },
        orientation: 0, // Horizontal
        width: 800,
        height: 600,
      },
      activeGroupId: 0,
    }
    const dst = new EditorGroupsService()
    dst.restore(state)
    const g = dst.groups[0]!
    expect(g.count).toBe(2)
    // Each skip inside the sticky region shifts the boundary once; comparing
    // against the serialized index (VSCode's own check) would only shift it
    // for the first skip and wrongly stick the trailing OtherEditorInput.
    expect(g.stickyCount).toBe(1)
    expect(g.isSticky(g.editors[0]!)).toBe(true)
    expect(g.isSticky(g.editors[1]!)).toBe(false)
    dst.dispose()
  })

  it('moveEditor carries sticky state across groups', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.stickEditor(a)
    const second = svc.addGroup(svc.activeGroup, GroupDirection.Right)

    svc.moveEditor(a, second)

    expect(svc.groups[0]?.count).toBe(0)
    expect(second.isSticky(a)).toBe(true)
    expect(second.stickyCount).toBe(1)
    svc.dispose()
  })

  it('copyEditor drops sticky state by default (VSCode #99035) and honors an override', () => {
    const svc = new EditorGroupsService()
    const a = new FakeEditorInput()
    const b = new FakeEditorInput()
    svc.activeGroup.openEditor(a)
    svc.activeGroup.openEditor(b)
    svc.activeGroup.stickEditor(a)
    const second = svc.addGroup(svc.activeGroup, GroupDirection.Right)

    svc.copyEditor(a, second)
    svc.copyEditor(b, second, { sticky: true })

    expect(second.isSticky(a)).toBe(false)
    expect(second.isSticky(b)).toBe(true)
    expect(second.editors[0]).toBe(b)
    svc.dispose()
  })

  // --- FileEditorInput round-trip via accessor ----------------------------

  describe('FileEditorInput round-trip', () => {
    function makeFs(): IFileServiceType {
      return {
        _serviceBrand: undefined,
        async readFile() {
          return new Uint8Array()
        },
        async readFileHead() {
          return new Uint8Array()
        },
        async readFileText() {
          return ''
        },
        async writeFile() {},
        async exists() {
          return true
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
      } as IFileServiceType
    }

    let cleanupProvider: (() => void) | undefined

    beforeEach(() => {
      const d = EditorRegistry.registerEditorProvider({
        typeId: FileEditorInput.TYPE_ID,
        componentKey: 'file',
        deserialize: (data, accessor) => FileEditorInput.deserialize(data, accessor),
      })
      cleanupProvider = () => d.dispose()
    })

    afterEach(() => {
      cleanupProvider?.()
      cleanupProvider = undefined
      MonacoModelRegistry._resetForTests()
    })

    it('toJSON serialises a FileEditorInput via its serialize() hook', () => {
      const services = new ServiceCollection()
      services.set(IFileService, makeFs())
      const inst = new InstantiationService(services)
      const svc = new EditorGroupsService()
      const input = inst.createInstance(FileEditorInput, URI.file('/tmp/a.json'))
      svc.activeGroup.openEditor(input)
      const json = svc.toJSON()
      if (json.grid.root.type === 'branch') {
        const leaf = json.grid.root.children?.[0]
        if (leaf?.type === 'leaf' && leaf.data) {
          expect(leaf.data.editors[0]?.typeId).toBe('file')
          expect(
            (leaf.data.editors[0]?.data as { resource: { scheme: string } }).resource.scheme,
          ).toBe('file')
        }
      }
      svc.dispose()
    })

    it('restore rehydrates a FileEditorInput when given an accessor', () => {
      const services = new ServiceCollection()
      services.set(IFileService, makeFs())
      const inst = new InstantiationService(services)
      const svc = new EditorGroupsService()
      const original = inst.createInstance(FileEditorInput, URI.file('/tmp/restore-me.json'))
      svc.activeGroup.openEditor(original)
      const state = svc.toJSON()
      svc.dispose()

      const dst = new EditorGroupsService()
      inst.invokeFunction((accessor) => dst.restore(state, accessor))
      expect(dst.groups[0]?.count).toBe(1)
      const restored = dst.groups[0]?.activeEditor
      expect(restored).toBeInstanceOf(FileEditorInput)
      expect(restored?.resource?.toString()).toBe(URI.file('/tmp/restore-me.json').toString())
      dst.dispose()
    })
  })

  it('restore preserves layout topology for a 3-group nested arrangement', () => {
    // Regression for the editor-group drag bug:
    // After dragging an editor to a new split in the top row the internal grid
    // becomes Root(Horizontal)[Vertical(Horizontal(G1,G3), G2)].
    // The previous sequential-addView restore reconstructed this incorrectly as
    // Root(Horizontal)[G1, Vertical(G3,G2)] — two columns, right has two rows —
    // which also broke the row sash (it moved the wrong split).
    const src = new EditorGroupsService()
    // G1 in top row
    src.activeGroup.openEditor(new FakeEditorInput())
    // G2 below G1
    const g2 = src.addGroup(src.activeGroup, GroupDirection.Down)
    g2.openEditor(new OtherEditorInput())
    // G3 to the right of G1 (creating a horizontal pair in the top row)
    const g3 = src.addGroup(src.activeGroup, GroupDirection.Right)
    g3.openEditor(new FakeEditorInput())
    expect(src.groups).toHaveLength(3)
    const json = src.toJSON()
    src.dispose()

    const dst = new EditorGroupsService()
    dst.restore(json)
    expect(dst.groups).toHaveLength(3)

    // Verify layout: the root should contain a single vertical branch whose
    // first child is a horizontal branch (top row with 2 groups) and whose
    // second child is a leaf (bottom row with 1 group).
    const root = dst.grid.root
    expect(root.children).toHaveLength(1)
    const outer = root.children[0]!
    expect(outer.kind).toBe('branch')
    if (outer.kind === 'branch') {
      expect(outer.orientation).toBe(1 /* Vertical */)
      expect(outer.children).toHaveLength(2)
      const topRow = outer.children[0]!
      expect(topRow.kind).toBe('branch')
      if (topRow.kind === 'branch') {
        expect(topRow.orientation).toBe(0 /* Horizontal */)
        expect(topRow.children).toHaveLength(2)
      }
      expect(outer.children[1]!.kind).toBe('leaf')
    }
    dst.dispose()
  })
})
