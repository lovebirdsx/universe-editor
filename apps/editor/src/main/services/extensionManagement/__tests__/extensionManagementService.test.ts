import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { writeFile, mkdir, stat, readFile, readdir, utimes } from 'node:fs/promises'
import { generateKeyPairSync, sign } from 'node:crypto'
import * as path from 'node:path'
import AdmZip from 'adm-zip'
import { hashVsixFile } from '@universe-editor/extension-packaging'
import type {
  IGalleryExtension,
  IGalleryExtensionVersion,
} from '@universe-editor/extension-gallery'
import {
  ExtensionManagementMainService,
  type IManagementGallery,
} from '../extensionManagementService.js'
import { writeInstalledRecords } from '@universe-editor/node-services'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'

const HOST_API = '0.1.0'

const TEST_KEY_ID = 'market-test'
const TEST_KEY_PAIR = generateKeyPairSync('ed25519')
const TEST_PUBLIC_KEYS = {
  [TEST_KEY_ID]: TEST_KEY_PAIR.publicKey.export({ format: 'jwk' }).x as string,
}

/** Gallery-install signing metadata for a VSIX on disk (test key pair). */
async function signedByTestKey(vsixPath: string): Promise<{
  vsixHash: string
  vsixSignature: { algorithm: string; keyId: string; value: string }
}> {
  const bytes = await readFile(vsixPath)
  return {
    vsixHash: await hashVsixFile(vsixPath),
    vsixSignature: {
      algorithm: 'ed25519',
      keyId: TEST_KEY_ID,
      value: sign(null, bytes, TEST_KEY_PAIR.privateKey).toString('base64'),
    },
  }
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'sample',
    publisher: 'acme',
    version: '1.0.0',
    engines: { universe: '^0.1.0' },
    main: 'dist/extension.js',
    contributes: { commands: [{ command: 'sample.hello', title: 'Sample: Hello' }] },
    ...overrides,
  }
}

/** Write a VSIX file with the given manifest + an entry file, return its path. */
async function makeVsix(
  dir: string,
  name: string,
  m: Record<string, unknown>,
  entrySource = 'module.exports={}',
): Promise<string> {
  const zip = new AdmZip()
  zip.addFile('extension/package.json', Buffer.from(JSON.stringify(m)))
  zip.addFile('extension/dist/extension.js', Buffer.from(entrySource))
  const p = path.join(dir, name)
  await writeFile(p, zip.toBuffer())
  return p
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** Derive a one-element `versions` array from an extension's top-level fields (test stub convenience). */
function versionOf(ext: Record<string, unknown>): IGalleryExtensionVersion[] {
  return [
    {
      version: ext.version,
      vsixUrl: ext.vsixUrl,
      ...(ext.vsixHash !== undefined ? { vsixHash: ext.vsixHash } : {}),
      ...(ext.vsixSignature !== undefined ? { vsixSignature: ext.vsixSignature } : {}),
      ...(ext.engineConstraint !== undefined ? { engineConstraint: ext.engineConstraint } : {}),
    } as IGalleryExtensionVersion,
  ]
}

const ICON_A = Buffer.from('icon-a')
const ICON_B = Buffer.from('icon-b')
const iconDataUrl = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString('base64')}`

describe('ExtensionManagementMainService', () => {
  let root: string
  let extDir: string
  let svc: ExtensionManagementMainService

  beforeEach(async () => {
    root = mkTempDir('ext-mgmt-')
    extDir = path.join(root, 'extensions')
    svc = new ExtensionManagementMainService(() => extDir, HOST_API)
  })
  afterEach(async () => {
    svc.dispose()
    removeDirWithRetry(root)
  })

  it('installs a VSIX and lists it', async () => {
    const vsix = await makeVsix(root, 'sample.vsix', manifest())
    const local = await svc.installVSIX(vsix)

    expect(local.identifier).toBe('acme.sample')
    expect(local.version).toBe('1.0.0')
    expect(local.source).toBe('vsix')

    // On disk: <extDir>/acme.sample-1.0.0/package.json + dist/extension.js
    const installedDir = path.join(extDir, 'acme.sample-1.0.0')
    expect(await exists(path.join(installedDir, 'package.json'))).toBe(true)
    expect(await exists(path.join(installedDir, 'dist', 'extension.js'))).toBe(true)

    const list = await svc.getInstalled()
    expect(list).toHaveLength(1)
    expect(list[0]?.identifier).toBe('acme.sample')
  })

  it('fires onDidChangeExtensions on install and uninstall', async () => {
    let changes = 0
    svc.onDidChangeExtensions(() => changes++)

    const vsix = await makeVsix(root, 'sample.vsix', manifest())
    await svc.installVSIX(vsix)
    expect(changes).toBe(1)

    await svc.uninstall('acme.sample')
    expect(changes).toBe(2)
    expect(await svc.getInstalled()).toHaveLength(0)
    expect(await exists(path.join(extDir, 'acme.sample-1.0.0'))).toBe(false)
  })

  it('is idempotent when reinstalling the same id+version', async () => {
    const vsix = await makeVsix(root, 'sample.vsix', manifest())
    await svc.installVSIX(vsix)
    const again = await svc.installVSIX(vsix)
    expect(again.identifier).toBe('acme.sample')
    expect(await svc.getInstalled()).toHaveLength(1)
  })

  it('uninstall removes the folder from disk without leaving a .vsctmp residue', async () => {
    const vsix = await makeVsix(root, 'sample.vsix', manifest())
    await svc.installVSIX(vsix)
    await svc.uninstall('acme.sample')

    expect(await exists(path.join(extDir, 'acme.sample-1.0.0'))).toBe(false)
    // No leftover .obsolete mark and no half-deleted rename-target folder.
    expect(await exists(path.join(extDir, '.obsolete'))).toBe(false)
    const leftovers = (await readdir(extDir)).filter((n) => n.endsWith('.vsctmp'))
    expect(leftovers).toEqual([])
  })

  it('rejects an extension incompatible with the host API version', async () => {
    const vsix = await makeVsix(root, 'bad.vsix', manifest({ engines: { universe: '^9.0.0' } }))
    await expect(svc.installVSIX(vsix)).rejects.toThrow(/host API is/)
    expect(await svc.getInstalled()).toHaveLength(0)
  })

  it('fills isVersionCompatible + reason on the installed list', async () => {
    // An incompatible extension can't be installed through the gate, so seed an
    // installed record + folder directly — what a pre-existing install looks like
    // after the editor upgraded past its engines range.
    await mkdir(path.join(extDir, 'acme.future-1.0.0'), { recursive: true })
    await writeFile(
      path.join(extDir, 'acme.future-1.0.0', 'package.json'),
      JSON.stringify(manifest({ name: 'future', engines: { universe: '^9.0.0' } })),
    )
    await writeInstalledRecords(extDir, [
      {
        identifier: 'acme.future',
        version: '1.0.0',
        location: 'acme.future-1.0.0',
        source: 'vsix',
        installedAt: 0,
      },
    ])
    const list = await svc.getInstalled()
    expect(list).toHaveLength(1)
    expect(list[0]?.isVersionCompatible).toBe(false)
    expect(list[0]?.validationMessage).toBe('requires universe ^9.0.0, host is 0.1.0')
  })

  it('supports a publisher-less extension (id = name)', async () => {
    const m = manifest()
    delete m.publisher
    const vsix = await makeVsix(root, 'nopub.vsix', m)
    const local = await svc.installVSIX(vsix)
    expect(local.identifier).toBe('sample')
    expect(await exists(path.join(extDir, 'sample-1.0.0'))).toBe(true)
  })

  it('replaces the previous version instead of keeping both side by side', async () => {
    const v1 = await makeVsix(root, 'v1.vsix', manifest({ version: '1.0.0' }))
    const v2 = await makeVsix(root, 'v2.vsix', manifest({ version: '2.0.0' }))
    await svc.installVSIX(v1)
    await svc.installVSIX(v2)
    const list = await svc.getInstalled()
    // Two folders of one id would make activation depend on readdir order (the host
    // scanner has no id dedupe) and leave uninstall deleting only one of them.
    expect(list.map((l) => l.version)).toEqual(['2.0.0'])
    expect(await exists(path.join(extDir, 'acme.sample-1.0.0'))).toBe(false)
  })

  it('sweeps obsolete-marked folders on startup', async () => {
    // Simulate a prior uninstall that could not delete the folder (Windows lock):
    // the folder + an .obsolete mark are present.
    const stale = path.join(extDir, 'acme.sample-1.0.0')
    await mkdir(stale, { recursive: true })
    await writeFile(path.join(stale, 'package.json'), '{}')
    await writeFile(path.join(extDir, '.obsolete'), JSON.stringify({ 'acme.sample-1.0.0': true }))

    const svc2 = new ExtensionManagementMainService(() => extDir, HOST_API)
    await svc2.whenStartupSweepSettled
    expect(await exists(stale)).toBe(false)
    expect(await exists(path.join(extDir, '.obsolete'))).toBe(false)
    svc2.dispose()
  })
})

describe('ExtensionManagementMainService — gallery install', () => {
  let root: string
  let extDir: string
  let downloadSeq = 0

  function galleryExtension(
    overrides: Record<string, unknown> = {},
  ): Parameters<ExtensionManagementMainService['installFromGallery']>[0] {
    const base = {
      identifier: 'acme.sample',
      name: 'sample',
      publisher: 'acme',
      displayName: 'Sample',
      description: '',
      version: '1.0.0',
      vsixUrl: 'https://host/sample.vsix',
      publisherDisplayName: 'ACME Inc',
      installCount: 42,
      ...overrides,
    }
    return {
      ...base,
      versions: versionOf(base),
    } as Parameters<ExtensionManagementMainService['installFromGallery']>[0]
  }

  /** Build a VSIX, sign it with the test key, and stub a gallery serving it. */
  async function signedGallery(
    manifestForDownload: Record<string, unknown>,
    malicious: string[] = [],
    entrySource?: string,
  ): Promise<{
    gallery: IManagementGallery
    signing: Awaited<ReturnType<typeof signedByTestKey>>
    vsixPath: string
  }> {
    const vsixPath = await makeVsix(
      root,
      `download-${++downloadSeq}.vsix`,
      manifestForDownload,
      entrySource,
    )
    const signing = await signedByTestKey(vsixPath)
    const gallery: IManagementGallery = {
      download: async () => vsixPath,
      getControlManifest: async () => ({ malicious }),
      getExtensionsForUpdate: async () => ({ extensions: [] }),
    }
    return { gallery, signing, vsixPath }
  }

  /** A management service wired to the test signing keys. */
  function gallerySvc(gallery: IManagementGallery): ExtensionManagementMainService {
    return new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )
  }

  beforeEach(async () => {
    root = mkTempDir('ext-mgmt-gal-')
    extDir = path.join(root, 'extensions')
  })
  afterEach(async () => {
    removeDirWithRetry(root)
  })

  it('installs from the gallery and records gallery metadata', async () => {
    const { gallery, signing } = await signedGallery(manifest())
    const svc = gallerySvc(gallery)
    const local = await svc.installFromGallery(galleryExtension(signing))
    expect(local.source).toBe('gallery')
    expect(local.galleryMetadata?.publisherDisplayName).toBe('ACME Inc')
    expect(local.galleryMetadata?.installCount).toBe(42)
    expect(local.galleryMetadata?.vsixUrl).toBe('https://host/sample.vsix')
    expect(local.galleryMetadata?.vsixHash).toBe(signing.vsixHash)

    const list = await svc.getInstalled()
    expect(list[0]?.source).toBe('gallery')
    svc.dispose()
  })

  it('refuses a gallery entry without signing metadata (fail-closed)', async () => {
    const { gallery } = await signedGallery(manifest())
    const svc = gallerySvc(gallery)
    await expect(svc.installFromGallery(galleryExtension())).rejects.toThrow(/unsigned/)
    expect(await svc.getInstalled()).toHaveLength(0)
    svc.dispose()
  })

  it('refuses a package whose bytes do not match the advertised hash', async () => {
    const { gallery } = await signedGallery(manifest())
    // Advertise metadata for a package other than the one downloaded — the
    // classic tampered-download case. (Signing metadata is well-formed but for
    // a different manifest's bytes, so the real package fails the hash check.)
    const other = await makeVsix(root, 'other.vsix', manifest({ name: 'other' }))
    const wrongSigning = await signedByTestKey(other)
    const svc = gallerySvc(gallery)
    await expect(
      svc.installFromGallery(galleryExtension({ ...wrongSigning, version: '1.0.0' })),
    ).rejects.toThrow(/hash mismatch/)
    expect(await svc.getInstalled()).toHaveLength(0)
    svc.dispose()
  })

  it('refuses a signature from an unknown keyId', async () => {
    const { gallery, signing } = await signedGallery(manifest())
    const svc = gallerySvc(gallery)
    await expect(
      svc.installFromGallery(
        galleryExtension({
          vsixHash: signing.vsixHash,
          vsixSignature: { ...signing.vsixSignature, keyId: 'market-unknown' },
        }),
      ),
    ).rejects.toThrow(/unknown VSIX signing key/)
    svc.dispose()
  })

  it('reinstalling the same gallery version overwrites the on-disk contents', async () => {
    // A dev rebuild keeps the version number but changes dist/extension.js. The
    // user reinstalls from the gallery expecting the new bits — the old idempotent
    // short-circuit returned early and left the stale code on disk.
    const first = await signedGallery(manifest(), [], 'OLD-BITS')
    let current = first
    const gallery: IManagementGallery = {
      download: async () => current.vsixPath,
      getControlManifest: async () => ({ malicious: [] }),
      getExtensionsForUpdate: async () => ({ extensions: [] }),
    }
    const svc = gallerySvc(gallery)

    await svc.installFromGallery(galleryExtension(first.signing))
    const entryPath = path.join(extDir, 'acme.sample-1.0.0', 'dist', 'extension.js')
    expect(await readFile(entryPath, 'utf8')).toBe('OLD-BITS')

    const second = await signedGallery(manifest(), [], 'NEW-BITS')
    current = second
    await svc.installFromGallery(galleryExtension(second.signing))
    expect(await readFile(entryPath, 'utf8')).toBe('NEW-BITS')
    expect(await svc.getInstalled()).toHaveLength(1)
    svc.dispose()
  })

  it('refuses a downloaded package that does not match the gallery entry', async () => {
    // Gallery claims 1.0.0 but the downloaded VSIX is 2.0.0 — poisoning guard.
    // (Signed correctly for its own bytes; the id/version mismatch rejects it first.)
    const { gallery, signing } = await signedGallery(manifest({ version: '2.0.0' }))
    const svc = gallerySvc(gallery)
    await expect(
      svc.installFromGallery(galleryExtension({ ...signing, version: '1.0.0' })),
    ).rejects.toThrow(/does not match the marketplace entry/)
    expect(await svc.getInstalled()).toHaveLength(0)
    svc.dispose()
  })

  it('refuses to install an extension marked malicious', async () => {
    const { gallery, signing } = await signedGallery(manifest(), ['acme.sample'])
    const svc = gallerySvc(gallery)
    await expect(svc.installFromGallery(galleryExtension(signing))).rejects.toThrow(/malicious/)
    expect(await svc.getInstalled()).toHaveLength(0)
    svc.dispose()
  })

  it('also blocks a local VSIX whose id is marked malicious', async () => {
    const { gallery } = await signedGallery(manifest(), ['acme.sample'])
    const svc = gallerySvc(gallery)
    const vsix = await makeVsix(root, 'evil.vsix', manifest())
    await expect(svc.installVSIX(vsix)).rejects.toThrow(/malicious/)
    svc.dispose()
  })

  it('installs the newest compatible version when the latest is incompatible', async () => {
    // The downloaded VSIX is v1.0.0 (engines ^0.1.0, compatible); the gallery also
    // advertises a v2.0.0 that requires a future editor. Selection must fall back.
    const { gallery, signing } = await signedGallery(manifest())
    const svc = gallerySvc(gallery)
    const extension = {
      identifier: 'acme.sample',
      name: 'sample',
      publisher: 'acme',
      displayName: 'Sample',
      description: '',
      version: '2.0.0',
      vsixUrl: 'https://host/sample-2.vsix',
      ...signing,
      versions: [
        { version: '2.0.0', vsixUrl: 'https://host/sample-2.vsix', engineConstraint: '>=9.0.0' },
        { version: '1.0.0', vsixUrl: 'https://host/sample.vsix', ...signing },
      ],
    } as Parameters<ExtensionManagementMainService['installFromGallery']>[0]
    const local = await svc.installFromGallery(extension)
    expect(local.version).toBe('1.0.0')
    expect(local.galleryMetadata?.vsixHash).toBe(signing.vsixHash)
    svc.dispose()
  })

  it('refuses a gallery entry with no version compatible with the host', async () => {
    const { gallery, signing } = await signedGallery(manifest())
    const svc = gallerySvc(gallery)
    const extension = {
      ...galleryExtension(signing),
      versions: [
        { version: '2.0.0', vsixUrl: 'https://host/sample-2.vsix', engineConstraint: '>=9.0.0' },
        {
          version: '1.0.0',
          vsixUrl: 'https://host/sample.vsix',
          engineConstraint: '>=9.0.0',
          ...signing,
        },
      ],
    } as Parameters<ExtensionManagementMainService['installFromGallery']>[0]
    await expect(svc.installFromGallery(extension)).rejects.toThrow(/No compatible version/)
    expect(await svc.getInstalled()).toHaveLength(0)
    svc.dispose()
  })
})

describe('ExtensionManagementMainService — enablement, quarantine, updates', () => {
  let root: string
  let extDir: string

  beforeEach(async () => {
    root = mkTempDir('ext-mgmt-en-')
    extDir = path.join(root, 'extensions')
  })
  afterEach(async () => {
    removeDirWithRetry(root)
  })

  it('persists disabled state and reports disabled ids', async () => {
    const svc = new ExtensionManagementMainService(() => extDir, HOST_API)
    const vsix = await makeVsix(root, 'sample.vsix', manifest())
    await svc.installVSIX(vsix)

    await svc.setEnablement('acme.sample', false)
    expect(await svc.getDisabledIds()).toEqual(['acme.sample'])

    await svc.setEnablement('acme.sample', true)
    expect(await svc.getDisabledIds()).toEqual([])
    svc.dispose()
  })

  it('preserves disabled state across an unrelated install (writeInstalledRecords keeps enablement)', async () => {
    const svc = new ExtensionManagementMainService(() => extDir, HOST_API)
    await svc.installVSIX(await makeVsix(root, 'a.vsix', manifest({ name: 'a' })))
    await svc.setEnablement('acme.a', false)
    await svc.installVSIX(await makeVsix(root, 'b.vsix', manifest({ name: 'b' })))
    expect(await svc.getDisabledIds()).toEqual(['acme.a'])
    svc.dispose()
  })

  it('quarantines an installed extension that became malicious', async () => {
    let malicious: string[] = []
    const gallery = {
      download: async () => '',
      getControlManifest: async () => ({ malicious }),
      getExtensionsForUpdate: async () => ({ extensions: [] }),
    }
    const svc = new ExtensionManagementMainService(() => extDir, HOST_API, gallery)
    // Install while clean, then the control manifest later flags it malicious.
    await svc.installVSIX(await makeVsix(root, 'sample.vsix', manifest()))
    malicious = ['acme.sample']

    const disabled = await svc.quarantineMalicious()
    expect(disabled).toEqual(['acme.sample'])
    expect(await svc.getDisabledIds()).toEqual(['acme.sample'])
    svc.dispose()
  })

  it('reports available updates for gallery-sourced extensions', async () => {
    const vsixPath = await makeVsix(root, 'dl.vsix', manifest())
    const signing = await signedByTestKey(vsixPath)
    const galleryEntry = {
      identifier: 'acme.sample',
      name: 'sample',
      publisher: 'acme',
      displayName: 'Sample',
      description: '',
      version: '2.0.0',
      vsixUrl: 'https://host/sample.vsix',
      ...signing,
      versions: versionOf({ version: '2.0.0', vsixUrl: 'https://host/sample.vsix', ...signing }),
    }
    const gallery = {
      download: async () => vsixPath,
      getControlManifest: async () => ({ malicious: [] as string[] }),
      getExtensionsForUpdate: async () => ({ extensions: [galleryEntry] }),
    }
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )
    // Install a v1 gallery extension first.
    await svc.installFromGallery({
      ...galleryEntry,
      version: '1.0.0',
      versions: versionOf({ version: '1.0.0', vsixUrl: 'https://host/sample.vsix', ...signing }),
    })

    const { updates } = await svc.checkForUpdates()
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      identifier: 'acme.sample',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
    })
    svc.dispose()
  })

  it('does not push an incompatible newer gallery version as an update', async () => {
    const vsixPath = await makeVsix(root, 'dl.vsix', manifest())
    const signing = await signedByTestKey(vsixPath)
    const galleryEntry = {
      identifier: 'acme.sample',
      name: 'sample',
      publisher: 'acme',
      displayName: 'Sample',
      description: '',
      version: '2.0.0',
      vsixUrl: 'https://host/sample-2.vsix',
      ...signing,
      versions: [
        { version: '2.0.0', vsixUrl: 'https://host/sample-2.vsix', engineConstraint: '>=9.0.0' },
        { version: '1.0.0', vsixUrl: 'https://host/sample.vsix', ...signing },
      ],
    }
    const gallery = {
      download: async () => vsixPath,
      getControlManifest: async () => ({ malicious: [] as string[] }),
      getExtensionsForUpdate: async () => ({ extensions: [galleryEntry] }),
    }
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )
    // Install v1.0.0 (compatible); v2.0.0 requires a future editor.
    await svc.installFromGallery({
      ...galleryEntry,
      version: '1.0.0',
      versions: versionOf({ version: '1.0.0', vsixUrl: 'https://host/sample.vsix', ...signing }),
    })

    // The newest gallery version (2.0.0) is incompatible → no update offered.
    const { updates } = await svc.checkForUpdates()
    expect(updates).toHaveLength(0)
    svc.dispose()
  })

  it('lists built-in extensions from the built-in dir with source=builtin', async () => {
    const builtinDir = path.join(root, 'builtins')
    const gitDir = path.join(builtinDir, 'git')
    await mkdir(gitDir, { recursive: true })
    await writeFile(
      path.join(gitDir, 'package.json'),
      JSON.stringify(manifest({ name: 'git', publisher: 'universe', displayName: 'Git' })),
    )
    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => builtinDir,
    )
    const builtins = await svc2.listBuiltinExtensions()
    expect(builtins).toHaveLength(1)
    expect(builtins[0]).toMatchObject({ identifier: 'universe.git', source: 'builtin' })
    expect(builtins[0]?.isVersionCompatible).toBe(true)
    expect(builtins[0]?.validationMessage).toBeUndefined()
    svc2.dispose()
  })

  it('marks a version-incompatible built-in with isVersionCompatible:false', async () => {
    const builtinDir = path.join(root, 'builtins')
    const futureDir = path.join(builtinDir, 'future')
    await mkdir(futureDir, { recursive: true })
    await writeFile(
      path.join(futureDir, 'package.json'),
      JSON.stringify(
        manifest({ name: 'future', publisher: 'universe', engines: { universe: '^9.0.0' } }),
      ),
    )
    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => builtinDir,
    )
    const [future] = await svc2.listBuiltinExtensions()
    expect(future?.identifier).toBe('universe.future')
    expect(future?.isVersionCompatible).toBe(false)
    expect(future?.validationMessage).toBe('requires universe ^9.0.0, host is 0.1.0')
    svc2.dispose()
  })

  it('localizes %key% manifest placeholders against package.nls.json', async () => {
    const builtinDir = path.join(root, 'builtins')
    const themeDir = path.join(builtinDir, 'theme-x')
    await mkdir(themeDir, { recursive: true })
    await writeFile(
      path.join(themeDir, 'package.json'),
      JSON.stringify(
        manifest({
          name: 'theme-x',
          publisher: 'universe',
          displayName: '%displayName%',
          description: '%description%',
          main: undefined,
        }),
      ),
    )
    await writeFile(
      path.join(themeDir, 'package.nls.json'),
      JSON.stringify({ displayName: 'X Theme', description: 'The X theme' }),
    )
    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => builtinDir,
    )
    const builtins = await svc2.listBuiltinExtensions()
    expect(builtins).toHaveLength(1)
    expect(builtins[0]!.manifest.displayName).toBe('X Theme')
    expect(builtins[0]!.manifest.description).toBe('The X theme')
    svc2.dispose()
  })

  it('returns [] when the built-in dir is absent', async () => {
    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
    )
    expect(await svc2.listBuiltinExtensions()).toEqual([])
    svc2.dispose()
  })

  it('lists dev extensions from --extension-development-path roots with source=development', async () => {
    const devRoot = path.join(root, 'dev-ext')
    await mkdir(devRoot, { recursive: true })
    await writeFile(
      path.join(devRoot, 'package.json'),
      JSON.stringify(manifest({ name: 'iterating', publisher: 'acme' })),
    )
    const badRoot = path.join(root, 'dev-bad')
    await mkdir(badRoot, { recursive: true })
    await writeFile(path.join(badRoot, 'package.json'), '{ not json', 'utf8')

    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
      () => [devRoot, badRoot, path.join(root, 'dev-missing')],
    )
    const dev = await svc2.listDevExtensions()
    // A broken or missing root is skipped with a warning, never blocking the rest.
    expect(dev).toHaveLength(1)
    expect(dev[0]).toMatchObject({
      identifier: 'acme.iterating',
      source: 'development',
      location: devRoot,
    })
    svc2.dispose()
  })

  it('lists no dev extensions when no dev paths are configured', async () => {
    const svc2 = new ExtensionManagementMainService(() => extDir, HOST_API, undefined, undefined)
    expect(await svc2.listDevExtensions()).toEqual([])
    svc2.dispose()
  })

  it('resolves a dev extension icon to a data URL', async () => {
    const devRoot = path.join(root, 'dev-ext')
    await mkdir(devRoot, { recursive: true })
    await writeFile(
      path.join(devRoot, 'package.json'),
      JSON.stringify(manifest({ name: 'iterating', publisher: 'acme', icon: 'icon.png' })),
    )
    // 1×1 transparent PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(path.join(devRoot, 'icon.png'), png)

    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
      () => [devRoot],
    )
    const url = await svc2.getLocalIcon('acme.iterating')
    expect(url.startsWith('data:image/png;base64,')).toBe(true)
    svc2.dispose()
  })

  it('picks up an icon added to an installed extension outside the service', async () => {
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
    )
    const vsix = await makeVsix(root, 'no-icon.vsix', manifest())
    await svc.installVSIX(vsix)
    const installedDir = path.join(extDir, 'acme.sample-1.0.0')
    expect(await svc.getLocalIcon('acme.sample')).toBe('')

    await writeFile(
      path.join(installedDir, 'package.json'),
      JSON.stringify(manifest({ icon: 'icon.png' })),
    )
    await writeFile(path.join(installedDir, 'icon.png'), ICON_A)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_A))
    svc.dispose()
  })

  it('refreshes a cached icon when its file is replaced on disk', async () => {
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
    )
    const vsix = await makeVsix(root, 'icon.vsix', manifest({ icon: 'icon.png' }))
    await svc.installVSIX(vsix)
    const iconFile = path.join(extDir, 'acme.sample-1.0.0', 'icon.png')
    const first = new Date(1_700_000_000_000)
    const second = new Date(1_700_000_100_000)

    await writeFile(iconFile, ICON_A)
    await utimes(iconFile, first, first)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_A))

    await writeFile(iconFile, ICON_B)
    await utimes(iconFile, second, second)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_B))
    svc.dispose()
  })

  it('picks up an icon file that appears after an empty cached result', async () => {
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
    )
    const vsix = await makeVsix(root, 'missing-icon.vsix', manifest({ icon: 'icon.png' }))
    await svc.installVSIX(vsix)
    const iconFile = path.join(extDir, 'acme.sample-1.0.0', 'icon.png')

    expect(await svc.getLocalIcon('acme.sample')).toBe('')
    await writeFile(iconFile, ICON_A)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_A))
    svc.dispose()
  })

  it('refreshes a cached icon when its NLS mapping changes', async () => {
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
    )
    const vsix = await makeVsix(root, 'nls.vsix', manifest({ icon: '%iconFile%' }))
    await svc.installVSIX(vsix)
    const installedDir = path.join(extDir, 'acme.sample-1.0.0')
    await writeFile(path.join(installedDir, 'icon-a.png'), ICON_A)
    await writeFile(path.join(installedDir, 'icon-b.png'), ICON_B)
    const nlsFile = path.join(installedDir, 'package.nls.json')
    const first = new Date(1_700_000_000_000)
    const second = new Date(1_700_000_100_000)

    await writeFile(nlsFile, JSON.stringify({ iconFile: 'icon-a.png' }))
    await utimes(nlsFile, first, first)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_A))

    await writeFile(nlsFile, JSON.stringify({ iconFile: 'icon-b.png' }))
    await utimes(nlsFile, second, second)
    expect(await svc.getLocalIcon('acme.sample')).toBe(iconDataUrl(ICON_B))
    svc.dispose()
  })

  it('does not cache a missing extension id', async () => {
    const devRoot = path.join(root, 'late-dev')
    const svc2 = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      undefined,
      undefined,
      () => path.join(root, 'nonexistent'),
      () => [devRoot],
    )

    expect(await svc2.getLocalIcon('acme.late')).toBe('')
    await mkdir(devRoot, { recursive: true })
    await writeFile(
      path.join(devRoot, 'package.json'),
      JSON.stringify(manifest({ name: 'late', icon: 'icon.png' })),
    )
    await writeFile(path.join(devRoot, 'icon.png'), ICON_A)
    expect(await svc2.getLocalIcon('acme.late')).toBe(iconDataUrl(ICON_A))
    svc2.dispose()
  })

  it('reports a failure rather than an empty list when the marketplace is unreachable', async () => {
    const vsixPath = await makeVsix(root, 'dl.vsix', manifest())
    const entry = galleryEntryFor('sample', '1.0.0', await signedByTestKey(vsixPath))
    let reachable = true
    const gallery: IManagementGallery = {
      download: async () => vsixPath,
      getControlManifest: async () => ({ malicious: [] }),
      getExtensionsForUpdate: async () =>
        reachable ? { extensions: [entry] } : { extensions: [], failure: 'registry down' },
    }
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )
    await svc.installFromGallery(entry)

    reachable = false
    expect(await svc.checkForUpdates()).toEqual({ updates: [], failure: 'registry down' })
    svc.dispose()
  })

  it('updateExtensions installs every update and emits a single change event', async () => {
    const fixtures = new Map<string, { path: string; entry: IGalleryExtension }>()
    for (const name of ['a', 'b']) {
      const vsixPath = await makeVsix(root, `${name}.vsix`, manifest({ name, version: '2.0.0' }))
      fixtures.set(`acme.${name}`, {
        path: vsixPath,
        entry: galleryEntryFor(name, '2.0.0', await signedByTestKey(vsixPath)),
      })
    }
    const gallery: IManagementGallery = {
      download: async (extension) => fixtures.get(extension.identifier)!.path,
      getControlManifest: async () => ({ malicious: [] }),
      getExtensionsForUpdate: async () => ({ extensions: [] }),
    }
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )

    const updates = ['a', 'b'].map((name) => {
      const { entry } = fixtures.get(`acme.${name}`)!
      return {
        identifier: entry.identifier,
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        gallery: entry,
      }
    })

    let changes = 0
    svc.onDidChangeExtensions(() => changes++)

    expect(await svc.updateExtensions(updates)).toEqual([
      { identifier: 'acme.a', version: '2.0.0' },
      { identifier: 'acme.b', version: '2.0.0' },
    ])
    // One event for the whole batch: every install restarts the extension host.
    expect(changes).toBe(1)
    expect((await svc.getInstalled()).map((e) => e.identifier).sort()).toEqual(['acme.a', 'acme.b'])
    svc.dispose()
  })

  it('updateExtensions reports a per-identifier error without aborting the rest', async () => {
    const goodVsix = await makeVsix(root, 'good.vsix', manifest({ name: 'good', version: '2.0.0' }))
    const good = galleryEntryFor('good', '2.0.0', await signedByTestKey(goodVsix))
    const gallery: IManagementGallery = {
      download: async (extension) => {
        if (extension.identifier === 'acme.bad') throw new Error('download failed')
        return goodVsix
      },
      getControlManifest: async () => ({ malicious: [] }),
      getExtensionsForUpdate: async () => ({ extensions: [] }),
    }
    const svc = new ExtensionManagementMainService(
      () => extDir,
      HOST_API,
      gallery,
      undefined,
      undefined,
      undefined,
      TEST_PUBLIC_KEYS,
    )

    const outcomes = await svc.updateExtensions([
      {
        identifier: 'acme.bad',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        gallery: { ...good, identifier: 'acme.bad' },
      },
      { identifier: 'acme.good', fromVersion: '1.0.0', toVersion: '2.0.0', gallery: good },
    ])

    expect(outcomes[0]?.identifier).toBe('acme.bad')
    expect(outcomes[0]?.error).toBeTruthy()
    expect(outcomes[1]).toEqual({ identifier: 'acme.good', version: '2.0.0' })
    expect((await svc.getInstalled()).map((e) => e.identifier)).toEqual(['acme.good'])
    svc.dispose()
  })
})

/** A gallery entry for a test VSIX (uses the top-level signing fields the installer verifies). */
function galleryEntryFor(
  name: string,
  version: string,
  signing: Awaited<ReturnType<typeof signedByTestKey>>,
): IGalleryExtension {
  const vsixUrl = `https://host/${name}.vsix`
  return {
    identifier: `acme.${name}`,
    name,
    publisher: 'acme',
    displayName: name,
    description: '',
    version,
    vsixUrl,
    ...signing,
    versions: versionOf({ version, vsixUrl, ...signing }),
  } as IGalleryExtension
}
