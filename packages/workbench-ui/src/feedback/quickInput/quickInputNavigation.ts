/*---------------------------------------------------------------------------------------------
 *  QuickInput navigation contract — a host-driven read-only "navigation" mode plus
 *  the imperative handle the host maps its key gestures onto. Labels and hints are
 *  supplied by the caller so this package stays free of keymap/Vim concepts.
 *--------------------------------------------------------------------------------------------*/

export interface QuickInputNavigationOptions {
  readonly filterLabel: string
  readonly browseLabel: string
  readonly filterHint?: string | undefined
  readonly browseHint?: string | undefined
  /** 首次挂载时的导航状态，避免以 browse 起始时首帧短暂渲染为 FILTER。 */
  readonly initialNavigating?: boolean | undefined
}

export interface QuickInputNavigationHandle {
  /** 同步切换导航模式；true=只读浏览，false=聚焦输入框并允许输入。必须立即生效（ref），不能等 React 下次渲染。 */
  setNavigating(active: boolean): void
  isNavigating(): boolean
  /** 面板根元素，供 Vim surface 做焦点包含判断。 */
  getElement(): HTMLElement | null
  /** 可选行（跳过 separator）的数量，基于最新输入文本的实时过滤结果，不用 useDeferredValue 的旧结果。 */
  getSelectableCount(): number
  /** 当前高亮行在可选行中的序号（0 起），无可选行时为 -1。 */
  getActiveIndex(): number
  /** 按可选行序号设置高亮（越界 clamp），同步更新 focusedIdx 与后续渲染。 */
  setActiveIndex(index: number): void
  /** 与面板 PageDown/PageUp 相同的页大小常量。 */
  getPageSize(): number
  /** 按可选行相对移动 delta，越界停住（不循环），跳过 separator。 */
  moveActive(delta: number): void
  /** 聚焦输入框。 */
  focusInput(): void
  /** 执行与原生 Enter 完全相同的确认路径（多选确认集合、空集合保护、keepOpenOnAccept、实时过滤兜底）。必须同步、基于当前最新输入。 */
  accept(): void
  /** 通过面板 onClose 关闭。 */
  close(): void
}
