import { formatJitterMs, formatLatencyMs, formatLossRate } from '../../shared/metrics.ts'
import type { Candidate, DirectionMetrics, MemberSnapshot, PathState, ProbePathSnapshot } from '../../shared/protocol.ts'

interface PairDetailPanelProps {
  memberA: MemberSnapshot
  memberB: MemberSnapshot
  paths: readonly ProbePathSnapshot[]
  onRetestPair?: () => void
  retestDisabled?: boolean
}

function candidateKindLabel(kind: Candidate['kind']): string {
  if (kind === 'physical') return '物理网卡'
  if (kind === 'vpn') return 'VPN'
  if (kind === 'virtual-lan') return '虚拟组网'
  return 'STUN 公网映射'
}

function pathStateLabel(state: PathState): string {
  const labels: Record<PathState, string> = {
    pending: '待探测',
    queued: '排队中',
    running: '探测中',
    reachable: '已测通',
    unreachable: '不可达',
    timeout: '超时',
    cancelled: '已取消',
    error: '错误',
  }
  return labels[state]
}

function pathStateBadgeClass(state: PathState): string {
  if (state === 'reachable') return 'bg-primary-soft text-primary-deep'
  if (state === 'running' || state === 'queued') return 'bg-warn-bg text-warn'
  if (state === 'timeout' || state === 'unreachable' || state === 'error') return 'bg-clay-soft text-danger'
  return 'bg-surface text-muted'
}

function DirectionCell({ label, metrics }: { label: string; metrics: DirectionMetrics | null }) {
  if (!metrics) {
    return (
      <div className="min-w-0">
        <div className="text-meta font-semibold text-muted">{label}</div>
        <div className="text-meta text-quiet">待上报</div>
      </div>
    )
  }
  const rtt = metrics.rttP50Ms !== null ? formatLatencyMs(metrics.rttP50Ms) : '无样本'
  const loss = `${formatLossRate(metrics.lossRate)} (${metrics.receivedCount}/${metrics.sentCount || '—'})`
  const jitter = metrics.jitterSampleCount > 0
    ? `均 ${formatJitterMs(metrics.jitterAvgMs)} · P95 ${formatJitterMs(metrics.jitterP95Ms)} · 峰 ${formatJitterMs(metrics.jitterPeakMs)}`
    : '样本不足'

  return (
    <div className="grid min-w-0 gap-1 font-mono text-meta metric-tabular">
      <div className="font-sans font-semibold text-muted">{label}</div>
      <div className="text-ink">RTT P50：{rtt}</div>
      <div className="text-muted">丢包：{loss}</div>
      <div className="text-muted">抖动：{jitter}</div>
    </div>
  )
}

export function PairDetailPanel({ memberA, memberB, paths, onRetestPair, retestDisabled = false }: PairDetailPanelProps) {
  return (
    <div className="min-w-0 border-t border-line-soft bg-surface-alt px-4 py-3 max-phone:px-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-label font-semibold text-muted">
          候选路径（{paths.length}）
        </span>
        {onRetestPair && (
          <button
            type="button"
            disabled={retestDisabled}
            className="rounded-control border border-line bg-surface px-2.5 py-1 text-label font-semibold text-ink transition-colors hover:border-primary"
            onClick={onRetestPair}
          >
            重测此配对
          </button>
        )}
      </div>

      {paths.length === 0 ? (
        <p className="mt-3 text-ui text-muted">暂无路径</p>
      ) : (
        <div className="mt-3 grid gap-2.5">
          {paths.map((path) => {
            const candA = path.candidateA
            const candB = path.candidateB
            return (
              <div key={path.pathKey} className="path-row-grid min-w-0 rounded-inset border border-line-soft bg-surface p-3">
                <div className="min-w-0">
                  <div className="text-meta font-semibold text-muted">{memberA.displayName}</div>
                  <div className="text-label font-semibold text-ink">{candA ? candidateKindLabel(candA.kind) : '未知'}</div>
                  <div className="break-all text-meta text-muted">{candA?.networkLabel ?? path.candidateAId}</div>
                  {candA && <div className="break-all font-mono text-meta text-quiet">{candA.ip}:{candA.port}</div>}
                </div>
                <div className="min-w-0">
                  <div className="text-meta font-semibold text-muted">{memberB.displayName}</div>
                  <div className="text-label font-semibold text-ink">{candB ? candidateKindLabel(candB.kind) : '未知'}</div>
                  <div className="break-all text-meta text-muted">{candB?.networkLabel ?? path.candidateBId}</div>
                  {candB && <div className="break-all font-mono text-meta text-quiet">{candB.ip}:{candB.port}</div>}
                </div>
                <div className="min-w-0">
                  <span className={`inline-flex items-center rounded-badge px-2 py-1 text-meta font-semibold ${pathStateBadgeClass(path.state)}`}>
                    {pathStateLabel(path.state)}
                  </span>
                </div>
                <DirectionCell label={`${memberA.displayName} → ${memberB.displayName}`} metrics={path.aToB} />
                <DirectionCell label={`${memberB.displayName} → ${memberA.displayName}`} metrics={path.bToA} />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
