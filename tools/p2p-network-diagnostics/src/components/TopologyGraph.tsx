import { computePairLatencyDisplay } from '../../shared/metrics.ts'
import { normalizePairKey } from '../../shared/protocol.ts'
import type { MemberSnapshot, PairSnapshot } from '../../shared/protocol.ts'

interface TopologyGraphProps {
  members: readonly MemberSnapshot[]
  pairs: readonly PairSnapshot[]
  selfMemberId: string
  selectedMemberId: string
  onSelectMember: (memberId: string) => void
}

interface TopologyLayout {
  width: number
  height: number
  compact: boolean
  positions: { x: number; y: number }[]
}

function buildLayout(total: number): TopologyLayout {
  if (total <= 1) {
    return {
      width: 420,
      height: 140,
      compact: true,
      positions: [{ x: 210, y: 58 }],
    }
  }
  if (total === 2) {
    return {
      width: 520,
      height: 140,
      compact: true,
      positions: [
        { x: 130, y: 58 },
        { x: 390, y: 58 },
      ],
    }
  }
  const width = 640
  const height = 300
  const cx = width / 2
  const cy = height / 2 - 6
  const rx = 220
  const ry = 92
  const positions = Array.from({ length: total }, (_, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / total
    return {
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
    }
  })
  return { width, height, compact: false, positions }
}

export function TopologyGraph({
  members,
  pairs,
  selfMemberId,
  selectedMemberId,
  onSelectMember,
}: TopologyGraphProps) {
  const pairMap = new Map(pairs.map((pair) => [pair.pairKey, pair]))
  const layout = buildLayout(members.length)
  const { positions } = layout

  return (
    <section className="min-w-0 rounded-panel border border-line bg-surface p-4 shadow-panel" aria-label="成员网状拓扑图">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-section text-ink">网状拓扑</h2>
      </div>

      <svg
        className={`topology-canvas mt-2 ${layout.compact ? 'topology-compact' : 'topology-mesh'}`}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="房间成员 P2P 连接拓扑"
      >
        {members.map((memberA, i) => (
          members.slice(i + 1).map((memberB, offset) => {
            const j = i + 1 + offset
            const posA = positions[i]!
            const posB = positions[j]!
            const pairKey = normalizePairKey(memberA.memberId, memberB.memberId)
            const pair = pairMap.get(pairKey)
            const display = computePairLatencyDisplay(pair?.paths ?? [])
            const isHighlighted = memberA.memberId === selectedMemberId || memberB.memberId === selectedMemberId
            const strokeColor = display.status === 'has-range'
              ? 'var(--color-primary)'
              : display.status === 'probing'
                ? 'var(--color-brass)'
                : display.status === 'timeout' || display.status === 'unreachable'
                  ? 'var(--color-clay)'
                  : 'var(--color-line)'
            const opacity = isHighlighted ? 0.92 : 0.22
            const width = isHighlighted ? 2.6 : 1.2
            const dash = display.status === 'probing' ? '6 4' : display.status === 'untested' ? '3 5' : undefined

            return (
              <line
                key={pairKey}
                x1={posA.x}
                y1={posA.y}
                x2={posB.x}
                y2={posB.y}
                stroke={strokeColor}
                strokeWidth={width}
                strokeOpacity={opacity}
                strokeDasharray={dash}
              />
            )
          })
        ))}

        {members.map((member, index) => {
          const pos = positions[index]!
          const isSelected = member.memberId === selectedMemberId
          const isSelf = member.memberId === selfMemberId
          const initial = member.displayName.slice(0, 1).toUpperCase()
          const avatarColor = `var(--color-scenario-${member.avatarColorIndex % 16})`

          return (
            <g
              key={member.memberId}
              transform={`translate(${pos.x}, ${pos.y})`}
              role="button"
              tabIndex={0}
              aria-pressed={isSelected}
              aria-label={`${member.displayName}${isSelf ? '（我）' : ''}${member.cliConnected ? '' : '，探测端离线'}`}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectMember(member.memberId)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelectMember(member.memberId)
                }
              }}
            >
              {isSelected && (
                <circle r={32} fill="var(--color-primary-soft)" stroke="var(--color-primary)" strokeWidth={2.5} />
              )}
              <circle r={24} fill={avatarColor} stroke="var(--color-surface)" strokeWidth={3} />
              <text
                y={5}
                textAnchor="middle"
                fill="var(--color-on-deep)"
                style={{ fontSize: 'var(--text-heading)', fontWeight: 700 }}
              >
                {initial}
              </text>
              <circle
                cx={18}
                cy={-18}
                r={6.5}
                fill={member.cliConnected ? 'var(--color-primary)' : 'var(--color-quiet)'}
                stroke="var(--color-surface)"
                strokeWidth={2}
              />
              <text
                y={44}
                textAnchor="middle"
                fill="var(--color-ink)"
                style={{ fontSize: 'var(--text-label)', fontWeight: isSelected ? 700 : 500 }}
              >
                {member.displayName}{isSelf ? '（我）' : ''}
              </text>
              {!member.cliConnected && (
                <text
                  y={58}
                  textAnchor="middle"
                  fill="var(--color-muted)"
                  style={{ fontSize: 'var(--text-meta)' }}
                >
                  探测端离线
                </text>
              )}
            </g>
          )
        })}
      </svg>
    </section>
  )
}
