import { strings } from '../strings.js'

export function MessageActionsButton({
  testId,
  onClick,
  label,
}: {
  readonly testId: string
  readonly onClick: () => void
  readonly label?: string
}) {
  return (
    <button
      type="button"
      className="message__actions"
      data-testid={testId}
      aria-label={label ?? strings.messageActionsTitle}
      onClick={onClick}
    >
      ⋯
    </button>
  )
}
