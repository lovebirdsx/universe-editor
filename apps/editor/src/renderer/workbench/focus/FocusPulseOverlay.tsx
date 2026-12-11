/*---------------------------------------------------------------------------------------------
 *  FocusPulseOverlay — the element `FocusPulseContribution` animates when its
 *  container (editor group / view pane / view body) gains focus. It is always
 *  rendered at opacity 0 and only painted by WAAPI, so resting visuals never
 *  change and the overlay never takes layout space or pointer events.
 *--------------------------------------------------------------------------------------------*/

export function FocusPulseOverlay() {
  return <div data-focus-pulse="true" aria-hidden="true" />
}
