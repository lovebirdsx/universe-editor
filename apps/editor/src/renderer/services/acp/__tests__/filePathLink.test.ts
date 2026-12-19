/*---------------------------------------------------------------------------------------------
 *  Tests for filePathLink — bare file-path detection in rendered markdown. Covers
 *  absolute / relative paths, the directory-separator anti-false-positive rule,
 *  location suffixes, and explicit-href classification.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  findFilePaths,
  looksLikeFilePath,
  matchFilePathAt,
  matchFullFilePath,
  splitFilePathLocation,
  splitFilePathTarget,
  unwrapAngleDestination,
} from '../filePathLink.js'

describe('matchFilePathAt', () => {
  it('matches a relative path with a dir component', () => {
    expect(matchFilePathAt('src/foo/bar.ts', 0)).toEqual({
      full: 'src/foo/bar.ts',
      path: 'src/foo/bar.ts',
      line: undefined,
      col: undefined,
    })
  })

  it('matches a Windows absolute path', () => {
    const m = matchFilePathAt('C:\\repo\\a.ts', 0)
    expect(m?.path).toBe('C:\\repo\\a.ts')
  })

  it('matches a Unix absolute path', () => {
    expect(matchFilePathAt('/etc/app/config.yaml', 0)?.path).toBe('/etc/app/config.yaml')
  })

  it('matches ./ and ../ prefixes', () => {
    expect(matchFilePathAt('./a/b.ts', 0)?.path).toBe('./a/b.ts')
    expect(matchFilePathAt('../a/b.ts', 0)?.path).toBe('../a/b.ts')
  })

  it('strips an @ marker from explicit file mentions', () => {
    expect(matchFilePathAt('@src/a.ts', 0)).toEqual({
      full: '@src/a.ts',
      path: 'src/a.ts',
      line: undefined,
      col: undefined,
    })
    expect(matchFilePathAt('@path/to/file', 0)?.path).toBe('path/to/file')
  })

  it('keeps CJK segments inside an @ file mention (does not truncate)', () => {
    // Regression: explicit `@` mentions are deliberate file references and may
    // carry CJK directory/file names. The bare-path grammar excludes non-ASCII
    // to avoid Chinese-prose false positives, but that must NOT clip `@` paths —
    // `@project/depot/项目文档/2026q1.md` was truncated at `@project/depot`.
    expect(matchFilePathAt('@project/depot/项目文档/2026q1.md', 0)?.path).toBe(
      'project/depot/项目文档/2026q1.md',
    )
    expect(matchFilePathAt('@project/depot/项目文档/2026q2', 0)?.path).toBe(
      'project/depot/项目文档/2026q2',
    )
    // Full-width punctuation still bounds an @ mention (it is not \p{L}/\p{N}).
    expect(matchFilePathAt('@project/depot（备注）', 0)?.path).toBe('project/depot')
  })

  it('captures :line:col location', () => {
    expect(matchFilePathAt('src/a.ts:10:5', 0)).toEqual({
      full: 'src/a.ts:10:5',
      path: 'src/a.ts',
      line: 10,
      col: 5,
    })
  })

  it('captures (line,col) location', () => {
    const m = matchFilePathAt('src/a.ts(10,5)', 0)
    expect(m).toEqual({ full: 'src/a.ts(10,5)', path: 'src/a.ts', line: 10, col: 5 })
  })

  it('captures a :line-endLine range', () => {
    expect(matchFilePathAt('src/a.ts:9-17', 0)).toEqual({
      full: 'src/a.ts:9-17',
      path: 'src/a.ts',
      line: 9,
      col: undefined,
      endLine: 17,
    })
  })

  it('does NOT treat (line,col) as a range', () => {
    expect(matchFilePathAt('src/a.ts(9,17)', 0)).toEqual({
      full: 'src/a.ts(9,17)',
      path: 'src/a.ts',
      line: 9,
      col: 17,
      endLine: undefined,
    })
  })

  it('matches a bare Windows directory path without a known extension', () => {
    // A drive prefix is unambiguous filesystem intent and the target may be a
    // directory, so no known extension is required (mirrors looksLikeFilePath).
    expect(matchFilePathAt('E:\\workspace\\task1\\apps\\editor\\release', 0)?.path).toBe(
      'E:\\workspace\\task1\\apps\\editor\\release',
    )
    expect(matchFilePathAt('E:/workspace/task1/release', 0)?.path).toBe(
      'E:/workspace/task1/release',
    )
  })

  it('stops a bare Windows directory path at full-width punctuation', () => {
    expect(matchFilePathAt('E:\\repo\\auth（publish API；token）', 0)?.path).toBe('E:\\repo\\auth')
    expect(matchFilePathAt('E:\\repo\\release 目录', 0)?.path).toBe('E:\\repo\\release')
  })

  it('links a directory whole when a segment looks like an extension', () => {
    // `b.md` is a directory name here; the drive-dir grammar must not truncate
    // at the pseudo-extension.
    expect(matchFilePathAt('E:\\a\\b.md\\release', 0)?.path).toBe('E:\\a\\b.md\\release')
  })

  it('still resolves a :line suffix on a drive path', () => {
    expect(matchFilePathAt('E:\\a\\b.txt:10', 0)).toEqual({
      full: 'E:\\a\\b.txt:10',
      path: 'E:\\a\\b.txt',
      line: 10,
      col: undefined,
    })
  })

  it('still rejects extension-less relative paths', () => {
    expect(matchFilePathAt('src/foo/bar', 0)).toBeNull()
    expect(matchFilePathAt('项目文档/2026q2', 0)).toBeNull()
  })

  it('matches a Unix absolute directory path without a known extension', () => {
    expect(matchFilePathAt('/etc/app/config', 0)?.path).toBe('/etc/app/config')
  })

  it('does NOT start a path right after `<` (XML closing tag)', () => {
    // Regression: in `<task-notification>…</task-notification>`-style text the
    // '/' of a closing tag is tag syntax, not the root of an absolute path.
    expect(matchFilePathAt('</summary>', 1)).toBeNull()
    expect(matchFilePathAt('</task-notification>', 1)).toBeNull()
    expect(matchFilePathAt('</etc/app/config>', 1)).toBeNull()
    expect(matchFilePathAt('</a/b.ts>', 1)).toBeNull()
  })

  it('still matches a single-segment absolute name when NOT adjacent to `<`', () => {
    // Pins the trade-off boundary: only the `<`+`/` shape is guarded; a bare
    // `/summary` in prose keeps matching as an absolute directory path.
    expect(matchFilePathAt('/summary', 0)?.path).toBe('/summary')
  })

  it('does NOT match a bare filename without a dir separator or location', () => {
    expect(matchFilePathAt('package.json', 0)).toBeNull()
    expect(matchFilePathAt('index.ts', 0)).toBeNull()
    expect(matchFilePathAt('StructCodec.ts', 0)).toBeNull()
  })

  it('matches a bare filename that carries a location suffix', () => {
    expect(matchFilePathAt('StructCodec.ts:166-186', 0)).toEqual({
      full: 'StructCodec.ts:166-186',
      path: 'StructCodec.ts',
      line: 166,
      col: undefined,
      endLine: 186,
    })
    expect(matchFilePathAt('a.ts:12', 0)?.line).toBe(12)
    expect(matchFilePathAt('a.ts:12:5', 0)).toMatchObject({ line: 12, col: 5 })
    expect(matchFilePathAt('a.ts(12,5)', 0)).toMatchObject({ line: 12, col: 5 })
    expect(matchFilePathAt('foo.test.ts:9-17', 0)).toMatchObject({
      path: 'foo.test.ts',
      line: 9,
      endLine: 17,
    })
  })

  it('matches an @-prefixed bare filename with a location', () => {
    expect(matchFilePathAt('@Foo.ts:12', 0)).toEqual({
      full: '@Foo.ts:12',
      path: 'Foo.ts',
      line: 12,
      col: undefined,
      endLine: undefined,
    })
  })

  it('matches a slash-separated line list and takes the first line', () => {
    expect(matchFilePathAt('P4ClientDataManager.ts:841/843/899', 0)).toEqual({
      full: 'P4ClientDataManager.ts:841/843/899',
      path: 'P4ClientDataManager.ts',
      line: 841,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFilePathAt('src/a.ts:10/20', 0)).toMatchObject({
      full: 'src/a.ts:10/20',
      path: 'src/a.ts',
      line: 10,
    })
  })

  it('matches a comma-separated line list and takes the first line', () => {
    expect(matchFilePathAt('src/a.ts:212,230,245', 0)).toEqual({
      full: 'src/a.ts:212,230,245',
      path: 'src/a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFilePathAt('src/a.ts:10, 20', 0)?.full).toBe('src/a.ts:10')
    // Slash and comma lists do not mix: the mixed tail stays outside the match.
    expect(matchFilePathAt('src/a.ts:1/2,3', 0)?.full).toBe('src/a.ts:1/2')
  })

  it('captures an @ref version suffix after a location without changing the location', () => {
    expect(matchFilePathAt('Common/Misc/EngineCapabilityClient.ts:212@base', 0)).toEqual({
      full: 'Common/Misc/EngineCapabilityClient.ts:212@base',
      path: 'Common/Misc/EngineCapabilityClient.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFilePathAt('src/a.ts:10:5@base', 0)).toEqual({
      full: 'src/a.ts:10:5@base',
      path: 'src/a.ts',
      line: 10,
      col: 5,
      endLine: undefined,
    })
    expect(matchFilePathAt('src/a.ts:9-17@base', 0)).toEqual({
      full: 'src/a.ts:9-17@base',
      path: 'src/a.ts',
      line: 9,
      col: undefined,
      endLine: 17,
    })
    expect(matchFilePathAt('src/a.ts:212/230@base', 0)?.full).toBe('src/a.ts:212/230@base')
    expect(matchFilePathAt('src/a.ts:212,230@base', 0)?.full).toBe('src/a.ts:212,230@base')
    expect(matchFilePathAt('src/a.ts(10,5)@base', 0)).toEqual({
      full: 'src/a.ts(10,5)@base',
      path: 'src/a.ts',
      line: 10,
      col: 5,
      endLine: undefined,
    })
    expect(matchFilePathAt('src/a.ts:212@origin/main', 0)?.full).toBe('src/a.ts:212@origin/main')
    expect(matchFilePathAt('src/a.ts:212@v1.2.3', 0)?.full).toBe('src/a.ts:212@v1.2.3')
    expect(matchFilePathAt('src/a.ts:212@3f2a1b', 0)?.full).toBe('src/a.ts:212@3f2a1b')
    expect(matchFilePathAt('EngineCapabilityClient.ts:212@base', 0)).toEqual({
      full: 'EngineCapabilityClient.ts:212@base',
      path: 'EngineCapabilityClient.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFilePathAt('@src/a.ts:212@base', 0)).toEqual({
      full: '@src/a.ts:212@base',
      path: 'src/a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
  })

  it('bounds @ref to version characters and keeps real @ in file names', () => {
    // Trailing sentence punctuation / CJK prose / unsupported ref chars stop the ref.
    expect(matchFilePathAt('src/a.ts:212@base.', 0)?.full).toBe('src/a.ts:212@base')
    expect(matchFilePathAt('src/a.ts:212@base/', 0)?.full).toBe('src/a.ts:212@base')
    expect(matchFilePathAt('src/a.ts:212@base中文', 0)?.full).toBe('src/a.ts:212@base')
    expect(matchFilePathAt('src/a.ts:212@HEAD~1', 0)?.full).toBe('src/a.ts:212@HEAD')
    expect(matchFilePathAt('src/a.ts:212@foo_', 0)?.full).toBe('src/a.ts:212@foo_')
    expect(matchFilePathAt('src/a.ts:212@release-', 0)?.full).toBe('src/a.ts:212@release-')
    expect(matchFilePathAt('src/a.ts:212@origin/_wip', 0)?.full).toBe('src/a.ts:212@origin/_wip')
    // No location → no @ref suffix; the path itself still matches (without the tail).
    expect(matchFilePathAt('src/a.ts@base', 0)?.full).toBe('src/a.ts')
    expect(matchFilePathAt('a.ts@base', 0)).toBeNull()
    expect(matchFilePathAt('src/a.ts:212@', 0)?.full).toBe('src/a.ts:212')
    // Real `@` inside path segments is untouched.
    expect(matchFilePathAt('src/@scope/a.ts:10', 0)?.path).toBe('src/@scope/a.ts')
    expect(matchFilePathAt('src/foo@bar.ts:10', 0)?.path).toBe('src/foo@bar.ts')
  })

  it('does not start a bare filename inside CJK prose or a URL', () => {
    // The bare-filename branch requires an ASCII first character and the normal
    // preceding-word guards, so a CJK prefix is never swallowed.
    expect(matchFilePathAt('见StructCodec.ts:12', 0)).toBeNull()
    expect(matchFilePathAt('见StructCodec.ts:12', 1)).toBeNull()
    expect(matchFilePathAt('https://host/Foo.ts:12', 0)).toBeNull()
    expect(matchFilePathAt('https://host/Foo.ts:12', 'https://host/'.length)).toBeNull()
  })

  it('does NOT match an unknown extension', () => {
    expect(matchFilePathAt('src/a.exe', 0)).toBeNull()
  })

  it('matches the full multi-char extension, not a shorter prefix', () => {
    // Regression: `.jsonl` must not truncate to `.js`, `.css` not to `.cs`.
    expect(matchFilePathAt('logs/data.jsonl', 0)?.path).toBe('logs/data.jsonl')
    expect(matchFilePathAt('ui/theme.css', 0)?.path).toBe('ui/theme.css')
    expect(matchFilePathAt('src/Tree.tsx', 0)?.path).toBe('src/Tree.tsx')
    expect(matchFilePathAt('a/b.scss', 0)?.path).toBe('a/b.scss')
    expect(matchFilePathAt('cfg/app.yaml', 0)?.path).toBe('cfg/app.yaml')
  })

  it('does NOT match a known extension that is only a prefix of the real one', () => {
    // `.jsonx` is not a known ext; `js`/`json` prefixes must not partial-match.
    expect(matchFilePathAt('src/a.jsonx', 0)).toBeNull()
  })

  it('does NOT match mid-token', () => {
    // The path starts at index 1 ("src/..."), but index 0 ("x") precedes it.
    expect(matchFilePathAt('xsrc/a.ts', 1)).toBeNull()
  })

  it('does NOT cross an inline-code boundary (backtick)', () => {
    // Regression: a bare path must stop at a backtick, not swallow adjacent code
    // spans / prose. `（` opens a full-width paren; the old grammar matched from
    // there straight through `ExplorerView.tsx`, eating two backtick-fenced spans.
    expect(matchFilePathAt('`workbench-ui/src/tree/`', 0)).toBeNull()
    const inner = matchFilePathAt('workbench-ui/src/tree/Tree.tsx`', 0)
    expect(inner?.path).toBe('workbench-ui/src/tree/Tree.tsx')
  })

  it('stops a path at full-width punctuation and inline-code boundaries', () => {
    // Full-width brackets/middle-dots/dashes are NOT \p{L}/\p{N}, so they still
    // bound a path even though CJK letters are now allowed inside segments.
    expect(matchFilePathAt('（`workbench-ui/src/tree/`）内置虚拟化', 0)).toBeNull()
    expect(matchFilePathAt('02·P0/P1）——acpSession.ts', 0)).toBeNull()
    // A clean path immediately followed by CJK stops at the extension boundary.
    expect(matchFilePathAt('src/a.ts内置', 0)?.path).toBe('src/a.ts')
  })

  it('recognizes CJK segments in a bare relative path', () => {
    // A relative path with a known extension keeps its CJK directory names —
    // one separator is enough because the extension already signals a file.
    expect(matchFilePathAt('project/depot/项目文档/2026q1.md', 0)?.path).toBe(
      'project/depot/项目文档/2026q1.md',
    )
    expect(matchFilePathAt('项目文档/2026q1.md', 0)?.path).toBe('项目文档/2026q1.md')
  })

  it('does NOT treat extension-less prose as a directory path', () => {
    expect(matchFilePathAt('and/or', 0)).toBeNull()
    expect(matchFilePathAt('2024/01/02', 0)).toBeNull()
    expect(matchFilePathAt('input/output/foo', 0)).toBeNull()
    expect(matchFilePathAt('中文/中文/中文', 0)).toBeNull()
    expect(matchFilePathAt('项目/子级/结构/更多', 0)).toBeNull()
  })

  it('does NOT treat a single-separator CJK phrase as a directory path', () => {
    expect(matchFilePathAt('我的读/写', 0)).toBeNull()
    expect(matchFilePathAt('输入/输出', 0)).toBeNull()
    expect(matchFilePathAt('项目文档/2026q2', 0)).toBeNull()
  })

  it('does NOT start a bare path mid-CJK-word', () => {
    // A deep CJK dir embedded after a CJK word must not start at the inner char:
    // the preceding CJK char guards `见项目/子级/结构` from beginning at `项`.
    expect(matchFilePathAt('见项目/子级/结构', 1)).toBeNull()
  })

  it('leaves a file:/// URI to the URL matcher, not the path grammar', () => {
    // Why matchBareUrl must consume a bare `file://` first: the path grammar
    // only sees the URI's tail (`/x/a.md`) — the drive-letter start is blocked
    // by the preceding-'/' guard — so a character-by-character scan (the code
    // block / terminal consumers) would link a fragment of the URI instead.
    const uri = 'file:///E:/x/a.md'
    expect(matchFilePathAt(uri, 0)).toBeNull()
    expect(matchFilePathAt(uri, uri.indexOf('E'))).toBeNull()
    expect(matchFilePathAt(uri, uri.indexOf('/x/a.md'))?.full).toBe('/x/a.md')
  })

  it('does not catastrophically backtrack on a slash-dense data: URL (freeze repro)', () => {
    // Regression: restoring a session with an image lands the image as a
    // `[@image](data:image/png;base64,<~8KB>)` markdown text block. The inline
    // parser probes matchFilePathAt at every position; the base64 body is dense
    // with '/' and '+' and ends without a valid extension. When the path
    // segment class could itself contain '/', the `(?:SEG+/)*SEG+` groups
    // degenerated into `(a+)+` and backtracked exponentially — a single 8KB URL
    // froze the renderer for tens of seconds. This must stay linear.
    const base64 = Array.from({ length: 4000 }, (_, i) => 'ab/cd+ef'[i % 8]).join('')
    const url = `data:image/png;base64,${base64}`
    const start = Date.now()
    for (let i = 0; i < url.length; i++) matchFilePathAt(url, i)
    // Comfortably linear; the buggy version never returned within the vitest
    // timeout. A generous ceiling avoids CI-machine flakiness.
    expect(Date.now() - start).toBeLessThan(1000)
  })

  it('bounds the bare-filename probe on dot-dense tokens', () => {
    // Every `.` is a token start that passes the preceding-word guard, so the
    // bare-filename branch is probed ~n times. The 255-char stem cap keeps each
    // probe bounded instead of scanning to the end of the token.
    const text = 'a.'.repeat(4096)
    const start = Date.now()
    for (let i = 0; i < text.length; i++) matchFilePathAt(text, i)
    expect(Date.now() - start).toBeLessThan(1000)
  })
})

describe('matchFilePathAt — conservative spaces', () => {
  it('links a Windows path with spaces in intermediate segments whole', () => {
    const path = String.raw`C:\Users\testuser\AppData\Roaming\Universe Editor\triggers\runs\dbe01ea7-5ea8-4e72-840b-96872a4fa6bd`
    expect(matchFilePathAt(path, 0)?.path).toBe(path)
  })

  it('links Program Files install paths whole', () => {
    const path = String.raw`C:\Program Files\Universe Editor\resources\docs\a.md`
    expect(matchFilePathAt(path, 0)?.path).toBe(path)
  })

  it('links POSIX paths with spaces in intermediate segments', () => {
    const path = '/Users/testuser/My Documents/notes/readme.md'
    expect(matchFilePathAt(path, 0)?.path).toBe(path)
  })

  it('links relative paths whose space word ends in a known extension', () => {
    expect(matchFilePathAt('assets/my pic.png', 0)?.path).toBe('assets/my pic.png')
    expect(matchFilePathAt('docs/My Folder/readme.md', 0)?.path).toBe('docs/My Folder/readme.md')
  })

  it('captures a location suffix after a spaced segment', () => {
    expect(matchFilePathAt(String.raw`C:\Program Files\a.ts:10:5`, 0)).toEqual({
      full: String.raw`C:\Program Files\a.ts:10:5`,
      path: String.raw`C:\Program Files\a.ts`,
      line: 10,
      col: 5,
      endLine: undefined,
    })
    expect(matchFilePathAt(String.raw`C:\Program Files:12`, 0)).toEqual({
      full: String.raw`C:\Program Files:12`,
      path: String.raw`C:\Program Files`,
      line: 12,
      col: undefined,
      endLine: undefined,
    })
  })

  it('does not swallow prose after a path', () => {
    expect(matchFilePathAt(String.raw`E:\repo\release 目录`, 0)?.path).toBe(
      String.raw`E:\repo\release`,
    )
    expect(matchFilePathAt(String.raw`C:\repo is great`, 0)?.path).toBe(String.raw`C:\repo`)
    expect(matchFilePathAt(String.raw`C:\repo is\ great`, 0)?.path).toBe(String.raw`C:\repo`)
  })

  it('does not join a file-shaped strict prefix across a space', () => {
    expect(matchFilePathAt(String.raw`C:\a\b.md c/d.ts`, 0)?.path).toBe(String.raw`C:\a\b.md`)
  })

  it('pins the single trailing segment ambiguity', () => {
    // Conservative policy: an isolated final segment with spaces is ambiguous
    // with prose, so use backticks/angle brackets/an explicit link for these.
    expect(matchFilePathAt(String.raw`C:\Program Files`, 0)?.path).toBe(String.raw`C:\Program`)
    expect(matchFilePathAt(String.raw`C:\Program Files\Universe Editor`, 0)?.path).toBe(
      String.raw`C:\Program Files\Universe`,
    )
  })
})

describe('matchFullFilePath', () => {
  it('matches when the whole string is a path (backtick-wrapped case)', () => {
    expect(matchFullFilePath('packages/workbench-ui/src/tree/Tree.tsx')?.path).toBe(
      'packages/workbench-ui/src/tree/Tree.tsx',
    )
    expect(matchFullFilePath('src/a.ts:10')?.line).toBe(10)
  })

  it('returns null when there is surrounding text', () => {
    expect(matchFullFilePath('see src/a.ts here')).toBeNull()
  })

  it('matches a whole-span bare filename with a known extension', () => {
    expect(matchFullFilePath('package.json')?.path).toBe('package.json')
    expect(matchFullFilePath('a.ts')?.path).toBe('a.ts')
    expect(matchFullFilePath('a.ts:196')).toEqual({
      full: 'a.ts:196',
      path: 'a.ts',
      line: 196,
      col: undefined,
      endLine: undefined,
    })
  })

  it('rejects prose and unknown extensions even when whole-span', () => {
    expect(matchFullFilePath('my file.md')).toBeNull()
    expect(matchFullFilePath('a.exe')).toBeNull()
    expect(matchFullFilePath('README')).toBeNull()
  })

  it('accepts bounded paths with spaces and parens', () => {
    expect(matchFullFilePath('./my file.md')?.path).toBe('./my file.md')
    expect(matchFullFilePath('assets/my pic.png')?.path).toBe('assets/my pic.png')
    expect(matchFullFilePath(String.raw`C:\Program Files`)?.path).toBe(String.raw`C:\Program Files`)
    expect(matchFullFilePath(String.raw`C:\Program Files (x86)\a.md`)?.path).toBe(
      String.raw`C:\Program Files (x86)\a.md`,
    )
  })

  it('unwraps an angle-wrapped whole path', () => {
    expect(matchFullFilePath('<./my file.md>')?.path).toBe('./my file.md')
  })

  it('rejects prose that merely contains path-like words', () => {
    expect(matchFullFilePath('see src/a.ts')).toBeNull()
    expect(matchFullFilePath('My Folder/file.md')).toBeNull()
  })

  it('rejects a bare spaced filename even with a known extension', () => {
    // Inline code can be prose; same-directory spaced files must use an explicit
    // href (`[x](<my doc.md>)`) or a directory separator.
    expect(matchFullFilePath('my file.md')).toBeNull()
  })

  it('accepts slash-separated line lists anywhere in a whole-span path', () => {
    expect(matchFullFilePath('FragmentPlaceholderPanel.tsx:389/392')).toEqual({
      full: 'FragmentPlaceholderPanel.tsx:389/392',
      path: 'FragmentPlaceholderPanel.tsx',
      line: 389,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFullFilePath('P4ClientDataManager.ts:841/843/899')).toEqual({
      full: 'P4ClientDataManager.ts:841/843/899',
      path: 'P4ClientDataManager.ts',
      line: 841,
      col: undefined,
      endLine: undefined,
    })
  })

  it('rejects malformed slash line lists', () => {
    expect(matchFullFilePath('a.ts:1/x')).toBeNull()
    expect(matchFullFilePath('a.ts:1/2:3')).toBeNull()
    expect(matchFullFilePath('a.ts:1/2-3')).toBeNull()
    expect(matchFullFilePath('a.ts:389/392/')).toBeNull()
  })

  it('accepts comma line lists and @ref version suffixes in a whole-span path', () => {
    expect(matchFullFilePath('a.ts:212,230')).toEqual({
      full: 'a.ts:212,230',
      path: 'a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFullFilePath('Common/Misc/EngineCapabilityClient.ts:212@base')).toEqual({
      full: 'Common/Misc/EngineCapabilityClient.ts:212@base',
      path: 'Common/Misc/EngineCapabilityClient.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFullFilePath('a.ts:212@origin/main')).toEqual({
      full: 'a.ts:212@origin/main',
      path: 'a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFullFilePath('a.ts:212@base')?.path).toBe('a.ts')
    expect(matchFullFilePath('a.ts:212@base')?.line).toBe(212)
    expect(matchFullFilePath('a.ts:212@foo_')).toEqual({
      full: 'a.ts:212@foo_',
      path: 'a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(matchFullFilePath('a.ts:212@origin/_wip')?.path).toBe('a.ts')
  })

  it('rejects malformed comma lists and bare @ref without a location', () => {
    expect(matchFullFilePath('a.ts:1/2,3')).toBeNull()
    expect(matchFullFilePath('a.ts@base')).toBeNull()
    expect(matchFullFilePath('a.ts:212@')).toBeNull()
    expect(matchFullFilePath('a.ts:212@base.')).toBeNull()
  })
})

describe('looksLikeFilePath', () => {
  it('accepts relative and bare-filename hrefs', () => {
    expect(looksLikeFilePath('../foo.md')).toBe(true)
    expect(looksLikeFilePath('src/a.ts')).toBe(true)
    expect(looksLikeFilePath('index.ts')).toBe(true)
  })

  it('accepts a bare filename whose location makes it look like a scheme', () => {
    // Explicit-link hrefs are intent; don't let `a.ts:` read as a URL scheme.
    expect(looksLikeFilePath('a.ts:196')).toBe(true)
    expect(looksLikeFilePath('a.ts:196:8')).toBe(true)
    expect(looksLikeFilePath('a.ts#L196')).toBe(true)
  })

  it('accepts a bare filename with a slash-separated line list', () => {
    expect(looksLikeFilePath('FragmentPlaceholderPanel.tsx:389/392')).toBe(true)
    expect(looksLikeFilePath('P4ClientDataManager.ts:841/843/899')).toBe(true)
    expect(looksLikeFilePath('a.ts:1/x')).toBe(false)
    expect(looksLikeFilePath('a.ts:1/2:3')).toBe(false)
  })

  it('accepts comma line lists and @ref version suffixes', () => {
    expect(looksLikeFilePath('Common/Misc/EngineCapabilityClient.ts:212@base')).toBe(true)
    expect(looksLikeFilePath('a.ts:212,230')).toBe(true)
    expect(looksLikeFilePath('a.ts:212@origin/main')).toBe(true)
    expect(looksLikeFilePath('a.ts#L212@base')).toBe(true)
    expect(looksLikeFilePath('a.ts@base')).toBe(false)
    expect(looksLikeFilePath('a.ts:212@')).toBe(false)
    expect(looksLikeFilePath('a.ts:1/2,3')).toBe(false)
  })

  it('accepts cross-file markdown fragments and @ file mentions', () => {
    expect(looksLikeFilePath('./foo.md#hello')).toBe(true)
    expect(looksLikeFilePath('@src/a.ts')).toBe(true)
    expect(looksLikeFilePath('@path/to/file')).toBe(true)
    expect(looksLikeFilePath('@./foo.md#hello')).toBe(true)
    expect(looksLikeFilePath('@project/depot/项目文档/2026q1.md')).toBe(true)
    expect(looksLikeFilePath('@project/depot/项目文档/2026q2')).toBe(true)
  })

  it('accepts absolute paths without an extension (directory targets)', () => {
    // Drive-absolute and POSIX-absolute paths are filesystem paths even without a
    // known extension — they may point at a directory (`[vscode](D:/…/vscode)`).
    expect(looksLikeFilePath('D:/workspace/vscode')).toBe(true)
    expect(looksLikeFilePath('D:\\workspace\\vscode')).toBe(true)
    expect(looksLikeFilePath('C:/Users/foo')).toBe(true)
    expect(looksLikeFilePath('/usr/local/lib')).toBe(true)
  })

  it('accepts drive-absolute file paths despite the `D:` looking like a scheme', () => {
    expect(looksLikeFilePath('D:/a/b.md')).toBe(true)
    expect(looksLikeFilePath('C:\\a\\b.ts')).toBe(true)
  })

  it('rejects URL schemes', () => {
    expect(looksLikeFilePath('https://example.com')).toBe(false)
    expect(looksLikeFilePath('file:///a.ts')).toBe(false)
    expect(looksLikeFilePath('mailto:x@y.com')).toBe(false)
  })

  it('rejects non-path text', () => {
    expect(looksLikeFilePath('just some words')).toBe(false)
  })

  it('accepts angle-wrapped spaced paths in explicit hrefs', () => {
    expect(looksLikeFilePath('<./my file.md>')).toBe(true)
    expect(looksLikeFilePath('<assets/my pic.png>')).toBe(true)
    expect(looksLikeFilePath(String.raw`<C:\Program Files (x86)\a.md>`)).toBe(true)
  })

  it('accepts a same-directory spaced filename in an explicit href', () => {
    // Paste/drop emits `[x](<my doc.md>)` for a file right next to the target doc.
    expect(looksLikeFilePath('<my doc.md>')).toBe(true)
    expect(looksLikeFilePath('my doc.md')).toBe(true)
    // Prose-like words without a known extension stay out.
    expect(looksLikeFilePath('my folder')).toBe(false)
  })

  it('rejects dangerous schemes after unwrapping angle brackets', () => {
    expect(looksLikeFilePath('<javascript:alert(1)>')).toBe(false)
    expect(looksLikeFilePath('<data:text/html,x>')).toBe(false)
  })
})

describe('splitFilePathLocation', () => {
  it('splits :line:col', () => {
    expect(splitFilePathLocation('src/a.ts:10:5')).toEqual({ path: 'src/a.ts', line: 10, col: 5 })
  })

  it('splits a :line-endLine range', () => {
    expect(splitFilePathLocation('src/a.ts:9-17')).toEqual({
      path: 'src/a.ts',
      line: 9,
      col: undefined,
      endLine: 17,
    })
  })

  it('splits a slash-separated line list to its first line', () => {
    expect(splitFilePathLocation('FragmentPlaceholderPanel.tsx:389/392')).toEqual({
      path: 'FragmentPlaceholderPanel.tsx',
      line: 389,
      col: undefined,
      endLine: undefined,
    })
    expect(splitFilePathLocation('P4ClientDataManager.ts:841/843/899')).toEqual({
      path: 'P4ClientDataManager.ts',
      line: 841,
      col: undefined,
      endLine: undefined,
    })
  })

  it('splits comma line lists and drops an @ref version suffix', () => {
    expect(splitFilePathLocation('Common/Misc/EngineCapabilityClient.ts:212@base')).toEqual({
      path: 'Common/Misc/EngineCapabilityClient.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(splitFilePathLocation('src/a.ts:212,230@base')).toEqual({
      path: 'src/a.ts',
      line: 212,
      col: undefined,
      endLine: undefined,
    })
    expect(splitFilePathLocation('src/a.ts(212,5)@origin/main')).toEqual({
      path: 'src/a.ts',
      line: 212,
      col: 5,
      endLine: undefined,
    })
  })

  it('returns the path unchanged when no location', () => {
    expect(splitFilePathLocation('../foo.md')).toEqual({
      path: '../foo.md',
      line: undefined,
      col: undefined,
    })
  })
})

describe('splitFilePathTarget', () => {
  it('strips @ and separates a cross-file fragment', () => {
    expect(splitFilePathTarget('@./foo.md#hello')).toEqual({
      path: './foo.md',
      fragment: 'hello',
    })
  })

  it('keeps a line location before the fragment', () => {
    expect(splitFilePathTarget('@src/a.ts:10:5#hello')).toEqual({
      path: 'src/a.ts',
      line: 10,
      col: 5,
      fragment: 'hello',
    })
  })

  it('keeps a line range before the fragment', () => {
    expect(splitFilePathTarget('src/a.ts:9-17#hello')).toEqual({
      path: 'src/a.ts',
      line: 9,
      endLine: 17,
      fragment: 'hello',
    })
  })

  it('keeps the first line of a slash list before the fragment', () => {
    expect(splitFilePathTarget('src/a.ts:10/20#hello')).toEqual({
      path: 'src/a.ts',
      line: 10,
      fragment: 'hello',
    })
  })

  it('keeps an @ref location and strips a trailing ref from a #L selection fragment', () => {
    expect(splitFilePathTarget('Common/Misc/EngineCapabilityClient.ts:212@base')).toEqual({
      path: 'Common/Misc/EngineCapabilityClient.ts',
      line: 212,
    })
    expect(splitFilePathTarget('@src/a.ts:212@base')).toEqual({
      path: 'src/a.ts',
      line: 212,
    })
    expect(splitFilePathTarget('src/a.ts#L212@base')).toEqual({
      path: 'src/a.ts',
      fragment: 'L212',
    })
    expect(splitFilePathTarget('src/a.ts:212@base#L212')).toEqual({
      path: 'src/a.ts',
      line: 212,
      fragment: 'L212',
    })
    // Non-location fragments keep their raw text (`@` can be part of an anchor id).
    expect(splitFilePathTarget('./foo.md#section@base')).toEqual({
      path: './foo.md',
      fragment: 'section@base',
    })
    // Markdown `#L…` fragments are anchors, so they keep the trailing @ref too.
    expect(splitFilePathTarget('./notes.md#2026@base')).toEqual({
      path: './notes.md',
      fragment: '2026@base',
    })
    expect(splitFilePathTarget('./notes.md#L212@base')).toEqual({
      path: './notes.md',
      fragment: 'L212@base',
    })
    expect(splitFilePathTarget('./notes.markdown#L212@base')).toEqual({
      path: './notes.markdown',
      fragment: 'L212@base',
    })
    expect(splitFilePathTarget('./notes.mdx#L212@base')).toEqual({
      path: './notes.mdx',
      fragment: 'L212@base',
    })
  })

  it('unwraps angle destinations before splitting', () => {
    expect(splitFilePathTarget('<./my file.md>')).toEqual({ path: './my file.md' })
    expect(splitFilePathTarget(String.raw`<C:\Program Files\a.md:10>`)).toEqual({
      path: String.raw`C:\Program Files\a.md`,
      line: 10,
    })
  })
})

describe('unwrapAngleDestination', () => {
  it('strips one outer pair only', () => {
    expect(unwrapAngleDestination('<./my file.md>')).toBe('./my file.md')
    expect(unwrapAngleDestination(' ./my file.md ')).toBe(' ./my file.md ')
    expect(unwrapAngleDestination('<<a>>')).toBe('<a>')
  })
})

describe('findFilePaths', () => {
  it('finds a spaced Windows path inside surrounding prose', () => {
    const path = String.raw`C:\Users\testuser\AppData\Roaming\Universe Editor\triggers\runs\dbe01ea7-5ea8-4e72-840b-96872a4fa6bd`
    const text = `运行目录：${path} 完成`
    expect(findFilePaths(text)).toEqual([
      expect.objectContaining({ index: 5, end: 5 + path.length, full: path, path }),
    ])
  })

  it('finds two independent paths', () => {
    const first = 'src/a.ts'
    const second = String.raw`C:\Program Files\b.md`
    expect(findFilePaths(`${first} and ${second}`).map((m) => m.full)).toEqual([first, second])
  })

  it('does not link a URL tail or an XML closing tag', () => {
    expect(findFilePaths('see https://host/src/a.ts now')).toEqual([])
    expect(findFilePaths('</etc/app/config>')).toEqual([])
  })

  it('keeps bare filenames plain by default', () => {
    expect(findFilePaths('see Foo.ts:12 now')).toEqual([])
    expect(findFilePaths('Foo.ts')).toEqual([])
  })

  it('recognizes a bare filename with a location when opted in', () => {
    expect(findFilePaths('see Foo.ts:12 now', { allowBareFileLocation: true })).toEqual([
      expect.objectContaining({ full: 'Foo.ts:12', path: 'Foo.ts', line: 12, index: 4 }),
    ])
    expect(
      findFilePaths('Foo.ts:12:5 and Foo.ts:12-34', { allowBareFileLocation: true }).map((m) => ({
        full: m.full,
        line: m.line,
        col: m.col,
        endLine: m.endLine,
      })),
    ).toEqual([
      { full: 'Foo.ts:12:5', line: 12, col: 5, endLine: undefined },
      { full: 'Foo.ts:12-34', line: 12, col: undefined, endLine: 34 },
    ])
  })

  it('recognizes a slash-separated line list in prose and bare filenames', () => {
    expect(findFilePaths('see src/a.ts:10/20 now').map((m) => m.full)).toEqual(['src/a.ts:10/20'])
    expect(
      findFilePaths('see Foo.ts:12/34/56 now', { allowBareFileLocation: true }).map((m) => ({
        full: m.full,
        path: m.path,
        line: m.line,
        col: m.col,
        endLine: m.endLine,
      })),
    ).toEqual([
      {
        full: 'Foo.ts:12/34/56',
        path: 'Foo.ts',
        line: 12,
        col: undefined,
        endLine: undefined,
      },
    ])
  })

  it('recognizes comma line lists and @ref suffixes in prose and bare filenames', () => {
    expect(findFilePaths('see src/a.ts:10,20 now').map((m) => m.full)).toEqual(['src/a.ts:10,20'])
    expect(
      findFilePaths('see Common/Misc/EngineCapabilityClient.ts:212@base now').map((m) => ({
        full: m.full,
        path: m.path,
        line: m.line,
      })),
    ).toEqual([
      {
        full: 'Common/Misc/EngineCapabilityClient.ts:212@base',
        path: 'Common/Misc/EngineCapabilityClient.ts',
        line: 212,
      },
    ])
    expect(
      findFilePaths('see Foo.ts:212@base now', { allowBareFileLocation: true }).map((m) => ({
        full: m.full,
        path: m.path,
        line: m.line,
      })),
    ).toEqual([{ full: 'Foo.ts:212@base', path: 'Foo.ts', line: 212 }])
    expect(
      findFilePaths(String.raw`C:\Program Files\a.ts:10@base`).map((m) => ({
        full: m.full,
        path: m.path,
        line: m.line,
      })),
    ).toEqual([
      {
        full: String.raw`C:\Program Files\a.ts:10@base`,
        path: String.raw`C:\Program Files\a.ts`,
        line: 10,
      },
    ])
  })

  it('applies the prose bare-filename boundaries when opted in', () => {
    // Same ASCII-first / word-boundary rules as matchFilePathAt, so a scanner
    // surface never links a different path than rendered prose.
    expect(findFilePaths('见StructCodec.ts:12', { allowBareFileLocation: true })).toEqual([])
    expect(
      findFilePaths('+StructCodec.ts:12', { allowBareFileLocation: true }).map((m) => ({
        full: m.full,
        path: m.path,
      })),
    ).toEqual([{ full: 'StructCodec.ts:12', path: 'StructCodec.ts' }])
    expect(
      findFilePaths('@Foo.ts:12', { allowBareFileLocation: true }).map((m) => ({
        full: m.full,
        path: m.path,
      })),
    ).toEqual([{ full: 'Foo.ts:12', path: 'Foo.ts' }])
    expect(findFilePaths(`${'a'.repeat(300)}.ts:12`, { allowBareFileLocation: true })).toEqual([])
  })

  it('stays fast on long tokens with and without bare-filename scanning', () => {
    // The scanner's start guard must gate the regex itself: with bare names
    // enabled, an unbounded retry from every character of a 64KB tool/MCP text
    // used to take tens of seconds.
    const token = 'a'.repeat(65536)
    const defaultStart = Date.now()
    expect(findFilePaths(token)).toEqual([])
    expect(Date.now() - defaultStart).toBeLessThan(1000)
    const bareStart = Date.now()
    expect(findFilePaths(token, { allowBareFileLocation: true })).toEqual([])
    expect(Date.now() - bareStart).toBeLessThan(1000)
  })

  it('does not recognize a location-bearing bare name without the location opt-in', () => {
    expect(findFilePaths('Foo.ts:12', { allowBareFileName: true })).toEqual([])
  })

  it('recognizes a whole-text bare filename when opted in', () => {
    expect(findFilePaths('  Foo.ts\n', { allowBareFileName: true })).toEqual([
      expect.objectContaining({ full: 'Foo.ts', path: 'Foo.ts', index: 2, end: 8 }),
    ])
    expect(findFilePaths('see Foo.ts now', { allowBareFileName: true })).toEqual([])
    expect(findFilePaths('Foo.ts:12', { allowBareFileName: true })).toEqual([])
  })

  it('does not duplicate a directory path when bare recognition is on', () => {
    const matches = findFilePaths('src/Foo.ts:12', {
      allowBareFileLocation: true,
      allowBareFileName: true,
    })
    expect(matches).toHaveLength(1)
    expect(matches[0]).toMatchObject({ full: 'src/Foo.ts:12', path: 'src/Foo.ts', line: 12 })
  })

  it('does not link a bare filename at a URL tail', () => {
    expect(
      findFilePaths('https://host/Foo.ts:12', {
        allowBareFileLocation: true,
        allowBareFileName: true,
      }),
    ).toEqual([])
  })

  it('finds the path inside angle brackets without consuming them', () => {
    const path = String.raw`C:\Program Files\a.md`
    expect(findFilePaths(`<${path}>`).map((m) => m.full)).toEqual([path])
  })

  it('does not emit overlapping matches inside an extended path', () => {
    const path = String.raw`C:\Program Files\Universe Editor\a.md`
    expect(findFilePaths(path).map((m) => m.full)).toEqual([path])
  })

  it('stays linear on adversarial inputs', () => {
    const base64 = Array.from({ length: 4000 }, (_, i) => 'ab/cd+ef'[i % 8]).join('')
    const spaced = `${String.raw`C:\repo is great `}`.repeat(450)
    for (const input of [`data:image/png;base64,${base64}`, spaced]) {
      const start = Date.now()
      findFilePaths(input)
      expect(Date.now() - start).toBeLessThan(1000)
    }
  })
})
