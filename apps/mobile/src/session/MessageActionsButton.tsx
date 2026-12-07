import { strings } from '../strings.js'

export function MessageActionsButton({
  testId,
  onClick,
}: {
  readonly testId: string
  readonly onClick: () => void
}) {
  return (
    <button
      type="button"
      className="message__actions"
      data-testid={testId}
      aria-label={strings.messageActionsTitle}
      onClick={onClick}
    >
      ⋯
    </button>
  )
}
