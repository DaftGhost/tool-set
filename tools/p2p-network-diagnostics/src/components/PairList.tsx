import { useState } from 'react'
import { computePairLatencyDisplay } from '../../shared/metrics.ts'
import { normalizePairKey, orderedMembers } from '../../shared/protocol.ts'
import type { MemberSnapshot, PairSnapshot } from '../../shared/protocol.ts'
import { PairDetailPanel } from './PairDetailPanel.tsx'

interface PairListProps {
  selfMemberId: string
  selectedMember: MemberSnapshot
  members: readonly MemberSnapshot[]
  pairs: readonly PairSnapshot[]
  onRetestPair: (peerMemberId: string) => void
}

export function PairList({ selfMemberId, selectedMember, members, pairs, onRetestPair }: PairListProps) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const pairMap = new Map(pairs.map((pair) => [pair.pairKey, pair]))
  const memberMap = new Map(members.map((member) => [member.memberId, member]))
  const peers = members.filter((member) => member.memberId !== selectedMember.memberId)
  const isViewingSelf = selectedMember.memberId === selfMemberId

  function togglePair(pairKey: string) {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(pairKey)) next.delete(pairKey)
      else next.add(pairKey)
      return next
    })
  }

  return (
    <section className="rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-4" aria-label="成员配对延迟范围">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-section text-ink">{selectedMember.displayName} 的连接配对</h2>
      </div>

      {peers.length === 0 ? (
        <p className="mt-4 text-body text-muted">暂无其他成员</p>
      ) : (
        <ul className="mt-4 grid gap-2.5 p-0" style={{ listStyle: 'none' }}>
          {peers.map((peer) => {
            const pairKey = normalizePairKey(selectedMember.memberId, peer.memberId)
            const [memberAId, memberBId] = orderedMembers(selectedMember.memberId, peer.memberId)
            const memberA = memberMap.get(memberAId) ?? selectedMember
            const memberB = memberMap.get(memberBId) ?? peer
            const paths = pairMap.get(pairKey)?.paths ?? []
            const display = computePairLatencyDisplay(paths)
            const expanded = expandedKeys.has(pairKey)

            return (
              <li key={pairKey} className="overflow-hidden rounded-inset border border-line bg-surface">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={`pair-detail-${pairKey}`}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-alt"
                  onClick={() => togglePair(pairKey)}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className="truncate text-heading text-ink">{peer.displayName}</span>
                    {!peer.cliConnected && (
                      <span className="rounded-badge bg-surface-alt px-2 py-1 text-meta text-muted">探测端离线</span>
                    )}
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <span className={`font-mono text-value metric-tabular ${display.status === 'has-range' ? 'font-bold text-primary-deep' : 'text-muted'}`}>
                      {display.label}
                    </span>
                    <span className="text-meta text-quiet">{expanded ? '收起' : '详情'}</span>
                  </span>
                </button>
                {expanded && (
                  <div id={`pair-detail-${pairKey}`}>
                    <PairDetailPanel
                      memberA={memberA}
                      memberB={memberB}
                      paths={paths}
                      onRetestPair={isViewingSelf ? () => onRetestPair(peer.memberId) : undefined}
                      retestDisabled={!selectedMember.cliConnected || !peer.cliConnected}
                    />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
