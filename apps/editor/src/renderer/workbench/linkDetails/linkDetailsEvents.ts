/** Cross-feature signal: another reader interaction (link hints, menus) takes over. */
export const LINK_DETAILS_DISMISS_EVENT = 'universe:link-details-dismiss'

export function dismissLinkDetails(doc: Document): void {
  const EventCtor = doc.defaultView?.Event ?? Event
  doc.dispatchEvent(new EventCtor(LINK_DETAILS_DISMISS_EVENT))
}
