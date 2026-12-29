/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ExtensionEditor — the extension detail page (mirrors VSCode's Extension
 *  Editor). Header (icon / name / publisher / stats / install-uninstall action)
 *  plus tabs: README (from the gallery), and Contributions (read straight from
 *  the manifest — commands / configuration / keybindings the extension adds). All
 *  data comes through IExtensionsWorkbenchService; the page reads live, no state.
 *
 *  Honest-boundary note: the header shows a plain-language capability warning —
 *  external extensions run with near-native Node capabilities. We never imply a
 *  sandbox (see docs 05-security-and-trust).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { IEditorGroupsService, type IEditorInput, localize } from '@universe-editor/platform'
import {
  Button,
  ErrorPlaceholder,
  LoadingPlaceholder,
  Spinner,
  cx,
} from '@universe-editor/workbench-ui'
import { useService } from '../useService.js'
import {
  IExtensionsWorkbenchService,
  EnablementState,
  type IExtensionEntry,
} from '../../services/extensionsWorkbench/ExtensionsWorkbenchService.js'
import { ExtensionEditorInput } from '../../services/editor/ExtensionEditorInput.js'
import { MarkdownView } from '../markdown/MarkdownView.js'
import { useEditorGroup } from '../editor/EditorGroupContext.js'
import { useMarkdownReaderNav } from '../editor/useMarkdownReaderNav.js'
import { MarkdownReaderOverlays } from '../editor/MarkdownReaderOverlays.js'
import { MarkdownPreviewHelp } from '../editor/MarkdownPreviewHelp.js'
import { ExtensionIcon } from './ExtensionIcon.js'
import { InstallInRemoteButton } from './InstallInRemoteButton.js'
import styles from './ExtensionEditor.module.css'

type Tab = 'readme' | 'contributions'

export function ExtensionEditor({ input }: { input: IEditorInput }) {
  const service = useService(IExtensionsWorkbenchService)
  const extensionId = (input as ExtensionEditorInput).extensionId
  const group = useEditorGroup()
  const groups = useService(IEditorGroupsService)
  const activeGroup = groups.activeGroup
  const isActiveEditor = activeGroup === group && activeGroup.activeEditor === input

  const [tick, setTick] = useState(0)
  useEffect(() => {
    const sub = service.onDidChange(() => setTick((t) => t + 1))
    void service.refreshInstalled()
    return () => sub.dispose()
  }, [service])

  const entry = service.find(extensionId)
  const [tab, setTab] = useState<Tab>('readme')
  // The scroll container is shared by both tabs; link hints are only mounted by
  // the README tab, but they need the scroll element to compute the viewport.
  const bodyRef = useRef<HTMLDivElement>(null)

  if (!entry) {
    return (
      <div className={styles.container}>
        <div className={styles.missing}>
          {localize('extensions.detail.missing', 'Extension {id} is not available', {
            id: extensionId,
          })}
        </div>
      </div>
    )
  }

  return (
    <div className={styles.container} data-testid="extension-editor" data-tick={tick}>
      <Header entry={entry} service={service} />
      <div className={styles.tabs}>
        <TabButton active={tab === 'readme'} onClick={() => setTab('readme')}>
          {localize('extensions.detail.readme', 'Details')}
        </TabButton>
        <TabButton active={tab === 'contributions'} onClick={() => setTab('contributions')}>
          {localize('extensions.detail.contributions', 'Contributions')}
        </TabButton>
      </div>
      <div ref={bodyRef} className={styles.body} data-testid="extension-editor-body" tabIndex={0}>
        {tab === 'readme' ? (
          <ReadmePanel
            bodyRef={bodyRef}
            input={input as ExtensionEditorInput}
            isActiveEditor={isActiveEditor}
            entry={entry}
            service={service}
          />
        ) : (
          <ContributionsPanel entry={entry} />
        )}
      </div>
    </div>
  )
}

function Header({
  entry,
  service,
}: {
  entry: IExtensionEntry
  service: IExtensionsWorkbenchService
}) {
  const remoteLabel = service.remoteLabel
  return (
    <div className={styles.header}>
      <div className={styles.headerIcon}>
        <ExtensionIcon entry={entry} size={64} />
      </div>
      <div className={styles.headerMain}>
        <div className={styles.headerTitle}>
          <span className={styles.headerName}>{entry.displayName}</span>
          <span className={styles.headerVersion}>v{entry.version}</span>
          {entry.updateVersion !== undefined && (
            <span className={styles.headerVersion} data-testid="extension-update-version">
              → v{entry.updateVersion}
            </span>
          )}
        </div>
        <div className={styles.headerMeta}>
          <span>{entry.publisherDisplayName ?? entry.publisher}</span>
          {entry.installCount !== undefined && (
            <span>
              {localize('extensions.detail.installs', '{count} installs', {
                count: entry.installCount,
              })}
            </span>
          )}
          {entry.rating !== undefined && <span>★ {entry.rating.toFixed(1)}</span>}
        </div>
        <div className={styles.headerActions}>
          {entry.installing ? (
            <Spinner size={16} />
          ) : entry.installableInRemote ? (
            <>
              <InstallInRemoteButton
                entry={entry}
                label={localize('extensions.installInRemote.label', 'Install in {label}', {
                  label: remoteLabel ?? '',
                })}
                variant="primary"
                badgeClassName={styles.badge}
              />
              {!entry.isBuiltin && (
                <Button variant="secondary" onClick={() => void service.uninstall(entry)}>
                  {localize('extensions.uninstall', 'Uninstall')}
                </Button>
              )}
            </>
          ) : entry.installed ? (
            <>
              {entry.updateVersion !== undefined && (
                <Button
                  onClick={() => void service.update(entry.id)}
                  data-testid="extension-update"
                >
                  {localize('extensions.updateTo', 'Update to v{version}', {
                    version: entry.updateVersion,
                  })}
                </Button>
              )}
              {!entry.isUnderDevelopment && !entry.isVersionIncompatible && (
                <EnablementActions entry={entry} service={service} />
              )}
              {!entry.isBuiltin && !entry.isUnderDevelopment && (
                <Button variant="secondary" onClick={() => void service.uninstall(entry)}>
                  {localize('extensions.uninstall', 'Uninstall')}
                </Button>
              )}
            </>
          ) : (
            <Button
              onClick={() => void service.install(entry)}
              disabled={entry.installIncompatible}
            >
              {localize('extensions.install', 'Install')}
            </Button>
          )}
        </div>
        {entry.installableInRemote && (
          <div className={styles.remoteHint}>
            {localize(
              'extensions.installInRemote.hint',
              'This extension is installed locally but must be installed on {label} to run in this workspace.',
              { label: remoteLabel ?? '' },
            )}
          </div>
        )}
        {entry.isVersionIncompatible && (
          <div className={styles.warning} data-testid="extension-version-incompatible-detail">
            {localize('extensions.versionIncompatible', 'Disabled (requires universe {reason})', {
              reason: entry.validationMessage ?? '',
            })}
          </div>
        )}
        {!entry.installed && entry.installIncompatible && (
          <div className={styles.warning} data-testid="extension-install-incompatible-detail">
            {localize('extensions.installIncompatible', 'Incompatible with current version')}
          </div>
        )}
        {!entry.installed && entry.installCompatibleVersion !== undefined && (
          <div className={styles.warning}>
            {localize('extensions.installCompatibleVersion', 'Will install version {version}', {
              version: entry.installCompatibleVersion,
            })}
          </div>
        )}
        <div className={styles.warning}>
          {localize(
            'extensions.detail.capabilityWarning',
            'This extension runs with near-native access to your files and network. Only install extensions from publishers you trust.',
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Enable / disable controls. A primary button toggles the global state; when a
 * workspace is open, a secondary button offers the workspace-scope override
 * (VSCode's "Disable (Workspace)" / "Enable (Workspace)").
 */
function EnablementActions({
  entry,
  service,
}: {
  entry: IExtensionEntry
  service: IExtensionsWorkbenchService
}) {
  const hasWorkspace = service.hasWorkspace()
  const set = (state: EnablementState) => void service.setEnablement(entry, state)
  return (
    <>
      {entry.enabled ? (
        <Button variant="secondary" onClick={() => set(EnablementState.DisabledGlobally)}>
          {localize('extensions.disable', 'Disable')}
        </Button>
      ) : (
        <Button variant="secondary" onClick={() => set(EnablementState.EnabledGlobally)}>
          {localize('extensions.enable', 'Enable')}
        </Button>
      )}
      {hasWorkspace &&
        (entry.enabled ? (
          <Button variant="secondary" onClick={() => set(EnablementState.DisabledWorkspace)}>
            {localize('extensions.disableWorkspace', 'Disable (Workspace)')}
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => set(EnablementState.EnabledWorkspace)}>
            {localize('extensions.enableWorkspace', 'Enable (Workspace)')}
          </Button>
        ))}
    </>
  )
}

function ReadmePanel({
  bodyRef,
  input,
  isActiveEditor,
  entry,
  service,
}: {
  bodyRef: MutableRefObject<HTMLDivElement | null>
  input: ExtensionEditorInput
  isActiveEditor: boolean
  entry: IExtensionEntry
  service: IExtensionsWorkbenchService
}) {
  const [readme, setReadme] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  useEffect(() => {
    let alive = true
    setReadme(undefined)
    setError(null)
    void service.getReadme(entry).then(
      (text) => {
        if (alive) setReadme(text)
      },
      (err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => {
      alive = false
    }
  }, [entry, service, retryNonce])

  if (error !== null) {
    return (
      <ErrorPlaceholder
        title={localize('extensions.detail.readmeFailed', 'Unable to load details')}
        detail={error}
        onRetry={() => setRetryNonce((n) => n + 1)}
      />
    )
  }
  if (readme === undefined) {
    return (
      <LoadingPlaceholder label={localize('extensions.detail.loadingReadme', 'Loading details…')} />
    )
  }
  if (!readme.trim()) {
    return (
      <div className={styles.empty}>
        {entry.description || localize('extensions.detail.noReadme', 'No details available')}
      </div>
    )
  }
  return (
    <ReadmeContent
      bodyRef={bodyRef}
      input={input}
      isActiveEditor={isActiveEditor}
      readme={readme}
    />
  )
}

function ReadmeContent({
  bodyRef,
  input,
  isActiveEditor,
  readme,
}: {
  bodyRef: MutableRefObject<HTMLDivElement | null>
  input: ExtensionEditorInput
  isActiveEditor: boolean
  readme: string
}) {
  const { find, linkHints, helpVisible, closeHelp } = useMarkdownReaderNav({
    rootRef: bodyRef,
    registryUri: input.resource,
    contentSignature: readme,
    isActiveEditor,
  })
  return (
    <>
      <MarkdownReaderOverlays find={find} linkHints={linkHints} rootRef={bodyRef} />
      <MarkdownView text={readme} commitLinks />
      {helpVisible && <MarkdownPreviewHelp onClose={closeHelp} />}
    </>
  )
}

function ContributionsPanel({ entry }: { entry: IExtensionEntry }) {
  const contributes = entry.local?.manifest.contributes
  const commands = useMemo(() => contributes?.commands ?? [], [contributes])
  const configuration = useMemo(() => {
    const config = contributes?.configuration
    if (!config) return []
    const props = Array.isArray(config)
      ? config.flatMap((c) => Object.keys(c.properties ?? {}))
      : Object.keys(config.properties ?? {})
    return props
  }, [contributes])
  const keybindings = useMemo(() => contributes?.keybindings ?? [], [contributes])

  if (!entry.installed) {
    return (
      <div className={styles.empty}>
        {localize(
          'extensions.detail.contributionsAfterInstall',
          'Install this extension to see what it contributes',
        )}
      </div>
    )
  }

  return (
    <div className={styles.contributions}>
      <ContributionSection
        title={localize('extensions.detail.commands', 'Commands')}
        rows={commands.map((c) => c.title ?? c.command)}
      />
      <ContributionSection
        title={localize('extensions.detail.settings', 'Settings')}
        rows={configuration}
      />
      <ContributionSection
        title={localize('extensions.detail.keybindings', 'Keybindings')}
        rows={keybindings.map((k) => `${k.key} → ${k.command}`)}
      />
    </div>
  )
}

function ContributionSection({ title, rows }: { title: string; rows: string[] }) {
  if (rows.length === 0) return null
  return (
    <div className={styles.contribSection}>
      <div className={styles.contribTitle}>{title}</div>
      <ul className={styles.contribList}>
        {rows.map((row, i) => (
          <li key={i}>{row}</li>
        ))}
      </ul>
    </div>
  )
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button className={cx(styles.tab, active && styles.tabActive)} onClick={onClick}>
      {children}
    </button>
  )
}
