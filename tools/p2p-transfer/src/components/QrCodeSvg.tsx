import { useMemo } from 'react'
import { encode } from 'uqr'

interface Props {
  value: string
  label: string
}

export function QrCodeSvg({ value, label }: Props) {
  const qr = useMemo(() => encode(value, { ecc: 'M', border: 2 }), [value])
  const size = qr.size

  return (
    <svg
      className="qr-box block rounded-inset border border-line bg-surface p-2 text-primary-deep"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
    >
      <rect width={size} height={size} fill="var(--color-surface)" />
      {qr.data.flatMap((row, y) =>
        row.map((dark, x) => (dark ? <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="currentColor" /> : null)),
      )}
    </svg>
  )
}
