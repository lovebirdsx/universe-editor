/*---------------------------------------------------------------------------------------------
 *  Declaration project reuse regression (P1): opening a shared .d.ts from a
 *  tsconfig-less directory must reuse the warm child project without loading the
 *  parent; the first cross-project query then upgrades to the parent so a
 *  parent-only caller is found.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { URI } from 'vscode-uri'
import { test, expect } from '../fixtures/typescriptApp.js'

const SYMBOL = 'SharedAmbientMarker'
const SHARED_DTS = 'types/shared-globals.d.ts'
const CHILD_TS = 'Src/feature/child.ts'
const PARENT_ONLY_TS = 'Src/parentOnly.ts'
const CHILD_TSCONFIG = join('Src', 'feature', 'tsconfig.json')
const ROOT_TSCONFIG = 'tsconfig.json'
const SHARED_DECLARATION = 'declare function SharedAmbientMarker(value: string): number'
const CHILD_SOURCE = "export const childUsesShared = SharedAmbientMarker('child')"
const PARENT_SOURCE = "export const parentOnlyUsesShared = SharedAmbientMarker('parent')"
const SHARED_SYMBOL_COLUMN = SHARED_DECLARATION.indexOf(SYMBOL) + 1
const CHILD_SYMBOL_COLUMN = CHILD_SOURCE.indexOf(SYMBOL) + 1

type ProjectPhase = 'Starting' | 'Finishing'

function readTsServerLog(workspaceDir: string): string {
  const logRoot = join(workspaceDir, '.log')
  if (!existsSync(logRoot)) return ''
  let text = ''
  for (const entry of readdirSync(logRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('tsserver-log-')) continue
    const logPath = join(logRoot, entry.name, 'tsserver.log')
    if (existsSync(logPath)) text += readFileSync(logPath, 'utf8')
  }
  return text
}

function projectLogged(
  log: string,
  workspaceDir: string,
  configRelPath: string,
  phase: ProjectPhase,
): boolean {
  const marker = `${phase} updateGraphWorker: Project: `
  return log.split('\n').some((raw) => {
    const line = raw.trimEnd()
    const at = line.indexOf(marker)
    if (at < 0) return false
    let projectPath = line.slice(at + marker.length)
    if (phase === 'Finishing') {
      const end = projectPath.indexOf(' projectStateVersion:')
      if (end >= 0) projectPath = projectPath.slice(0, end)
    }
    return relative(workspaceDir, projectPath) === configRelPath
  })
}

test.describe('@p1 typescript declaration project reuse', () => {
  test.use({
    workspaceSeeder: {
      seed(dir) {
        mkdirSync(join(dir, 'Src', 'feature'), { recursive: true })
        mkdirSync(join(dir, 'types'), { recursive: true })
        mkdirSync(join(dir, '.universe-editor'), { recursive: true })
        writeFileSync(
          join(dir, '.universe-editor', 'settings.json'),
          JSON.stringify(
            {
              'js/ts.experimental.reuseDeclarationProjects': true,
              'js/ts.tsserver.log': 'verbose',
            },
            null,
            2,
          ),
        )
        writeFileSync(
          join(dir, ROOT_TSCONFIG),
          JSON.stringify(
            { compilerOptions: { strict: true }, include: ['Src/**/*', 'types/**/*'] },
            null,
            2,
          ),
        )
        writeFileSync(
          join(dir, CHILD_TSCONFIG),
          JSON.stringify(
            {
              compilerOptions: { strict: true },
              include: ['./**/*', '../../types/**/*'],
            },
            null,
            2,
          ),
        )
        writeFileSync(join(dir, SHARED_DTS), `${SHARED_DECLARATION}\n`)
        writeFileSync(join(dir, CHILD_TS), `${CHILD_SOURCE}\n`)
        writeFileSync(join(dir, PARENT_ONLY_TS), `${PARENT_SOURCE}\n`)
      },
    },
  })

  test('reuses warm child project for shared declaration then upgrades on references @regression', async ({
    page,
    workbench,
    launchWorkspace,
  }, testInfo) => {
    test.slow()
    if (!launchWorkspace) throw new Error('workspaceSeeder must provide launchWorkspace')
    const dir = launchWorkspace.dir
    const outputText = () =>
      page.evaluate(() => window.__E2E__!.getOutputChannelContent('TypeScript'))
    const openFile = async (relPath: string): Promise<string> => {
      await page.evaluate(
        (fsPath) => window.__E2E__!.openFileUri(fsPath),
        launchWorkspace.file(relPath),
      )
      await expect
        .poll(
          async () => {
            const uri = await workbench.getActiveEditorUri()
            return uri !== undefined && URI.parse(uri).path.endsWith(`/${relPath}`)
          },
          { timeout: 20_000 },
        )
        .toBe(true)
      await expect
        .poll(() => workbench.getContextKey<string>('activeEditorLanguageId'), { timeout: 20_000 })
        .toBe('typescript')
      const uri = await workbench.getActiveEditorUri()
      if (!uri) throw new Error(`${relPath} 未打开`)
      return uri
    }
    try {
      await workbench.waitForRestored()

      const childUri = await openFile(CHILD_TS)
      await expect
        .poll(() => projectLogged(readTsServerLog(dir), dir, CHILD_TSCONFIG, 'Finishing'), {
          timeout: 30_000,
          intervals: [250, 500, 1000, 2000],
        })
        .toBe(true)
      expect(projectLogged(readTsServerLog(dir), dir, ROOT_TSCONFIG, 'Starting')).toBe(false)

      const sharedUri = await openFile(SHARED_DTS)
      await expect
        .poll(
          async () => {
            const browse = await page.evaluate(
              async ({ u, line, column }) => {
                const semantic = await window.__E2E__!.getSemanticTokenDebug(u, line, column)
                const definitions = await window.__E2E__!.getDefinition(u, line, column)
                return {
                  tokens: (semantic.directTokenCount ?? 0) > 0,
                  definitions,
                }
              },
              { u: sharedUri, line: 1, column: SHARED_SYMBOL_COLUMN },
            )
            return (
              browse.tokens &&
              browse.definitions.some((uri) =>
                URI.parse(uri).path.endsWith('/types/shared-globals.d.ts'),
              )
            )
          },
          { timeout: 30_000, intervals: [250, 500, 1000, 2000] },
        )
        .toBe(true)

      const logAfterBrowse = readTsServerLog(dir)
      expect(
        projectLogged(logAfterBrowse, dir, CHILD_TSCONFIG, 'Finishing'),
        '子项目应保持已加载',
      ).toBe(true)
      expect(
        projectLogged(logAfterBrowse, dir, ROOT_TSCONFIG, 'Starting'),
        '浏览共享声明不应提前加载父项目',
      ).toBe(false)
      await expect
        .poll(async () => /declaration reuse active/i.test(await outputText()), {
          timeout: 20_000,
        })
        .toBe(true)
      expect(await outputText()).not.toMatch(/declaration reuse upgrade/i)

      await expect
        .poll(
          async () => {
            const refs = await page.evaluate(
              ({ u, line, column }) => window.__E2E__!.getReferences(u, line, column),
              { u: childUri, line: 1, column: CHILD_SYMBOL_COLUMN },
            )
            return refs.some((uri) => URI.parse(uri).path.endsWith('/Src/parentOnly.ts'))
          },
          { timeout: 30_000, intervals: [250, 500, 1000, 2000] },
        )
        .toBe(true)
      await expect
        .poll(async () => /declaration reuse upgrade/i.test(await outputText()), {
          timeout: 20_000,
        })
        .toBe(true)
      await expect
        .poll(() => projectLogged(readTsServerLog(dir), dir, ROOT_TSCONFIG, 'Finishing'), {
          timeout: 20_000,
        })
        .toBe(true)
    } finally {
      const output = await outputText().catch(() => '')
      await testInfo.attach('TypeScript', { body: output, contentType: 'text/plain' })
      await testInfo.attach('tsserver.log', {
        body: readTsServerLog(dir),
        contentType: 'text/plain',
      })
    }
  })
})
