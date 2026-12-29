/*---------------------------------------------------------------------------------------------
 *  Regression: a failed `resourceAccess.allowRoots` grant must end the loading
 *  state with a retryable error instead of leaving the editor stuck on the
 *  loading placeholder (and leaking an unhandled rejection).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  IConfigurationService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IEditorInput,
} from '@universe-editor/platform'
import { ServicesContext } from '../../useService.js'
import { IResourceAccessService } from '../../../../shared/ipc/resourceAccessService.js'
import { HtmlPreviewEditor } from '../HtmlPreviewEditor.js'

afterEach(() => cleanup())

function renderEditor(allowRoots: ReturnType<typeof vi.fn>): void {
  const services = new ServiceCollection()
  services.set(IConfigurationService, {
    _serviceBrand: undefined,
    get: () => undefined,
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  } as never)
  services.set(IResourceAccessService, {
    _serviceBrand: undefined,
    allowRoots,
  } as never)
  const sourceUri = URI.file('/workspace/doc.html')
  const input = {
    sourceUri,
    getName: () => 'Preview doc.html',
  } as unknown as IEditorInput
  render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <HtmlPreviewEditor input={input} />
    </ServicesContext.Provider>,
  )
}

describe('HtmlPreviewEditor — grant failure', () => {
  it('shows a retryable error and recovers after retry', async () => {
    const allowRoots = vi.fn().mockRejectedValue(new Error('permission denied'))
    renderEditor(allowRoots)

    const error = await screen.findByTestId('error-placeholder')
    expect(error.textContent).toContain('Unable to open preview')
    expect(error.textContent).toContain('permission denied')
    expect(screen.queryByTestId('loading-placeholder')).toBeNull()

    allowRoots.mockResolvedValue(undefined)
    fireEvent.click(screen.getByTestId('error-placeholder-retry'))

    await waitFor(() => {
      const iframe = screen.getByTestId('html-preview').querySelector('iframe')
      expect(iframe).not.toBeNull()
      expect(iframe?.getAttribute('src')).toContain('doc.html')
    })
    expect(screen.queryByTestId('error-placeholder')).toBeNull()
    expect(allowRoots.mock.calls.length).toBeGreaterThan(1)
  })
})
