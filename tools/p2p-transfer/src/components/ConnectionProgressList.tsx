import type { ConnectionStepStatus, ConnectionStepView } from '../webrtc/connectionProgress.ts'

interface Props {
  steps: ConnectionStepView[]
  ariaLabel?: string
}

function stepMarker(status: ConnectionStepStatus): { symbol: string; badgeClass: string; labelClass: string } {
  switch (status) {
    case 'done':
      return {
        symbol: '✓',
        badgeClass: 'border-primary bg-primary text-surface',
        labelClass: 'text-ink',
      }
    case 'active':
      return {
        symbol: '●',
        badgeClass: 'border-primary bg-primary-soft text-primary-deep',
        labelClass: 'text-primary-deep',
      }
    case 'failed':
      return {
        symbol: '✕',
        badgeClass: 'border-clay bg-clay-soft text-danger',
        labelClass: 'text-danger',
      }
    case 'pending':
      return {
        symbol: '○',
        badgeClass: 'border-line bg-surface text-quiet',
        labelClass: 'text-muted',
      }
  }
}

export function ConnectionProgressList({ steps, ariaLabel = '连接进度' }: Props) {
  if (steps.length === 0) return null

  return (
    <ol
      className="grid w-full gap-2.5 rounded-inset border border-line-soft bg-surface-alt p-3.5 text-left"
      aria-label={ariaLabel}
    >
      {steps.map((step) => {
        const meta = stepMarker(step.status)
        return (
          <li
            key={step.id}
            className="flex items-start gap-2.5"
            aria-current={step.status === 'active' ? 'step' : undefined}
          >
            <span
              className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-label font-semibold ${meta.badgeClass}`}
              aria-hidden="true"
            >
              {meta.symbol}
            </span>
            <div className="min-w-0 flex-1">
              <p className={`text-value font-semibold ${meta.labelClass}`}>{step.label}</p>
              {step.detail && (
                <p className={`mt-0.5 text-ui ${step.status === 'failed' ? 'text-danger' : 'text-muted'}`}>
                  {step.detail}
                </p>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
