import { useState } from 'react'
import type { ConnectionPhase } from '../webrtc/peerConnectionManager.ts'

interface Props {
  phase: ConnectionPhase
  phaseDetail: string
  rttMs: number | null
  safetyCode: string | null
  roomCode: string | null
  onRetry: () => void
  onDisconnect: () => void
}

function phaseMeta(phase: ConnectionPhase): { label: string; dotClass: string; badgeClass: string } {
  switch (phase) {
    case 'connected':
      return { label: '已直连', dotClass: 'bg-primary', badgeClass: 'border-primary-muted bg-primary-soft text-primary-deep' }
    case 'reconnecting':
      return { label: '正在自动续连', dotClass: 'bg-brass', badgeClass: 'border-warn-line bg-warn-bg text-warn' }
    case 'connecting':
    case 'waiting-peer':
      return { label: '正在建立直连', dotClass: 'bg-brass', badgeClass: 'border-warn-line bg-warn-bg text-warn' }
    case 'failed':
      return { label: '直连受限', dotClass: 'bg-clay', badgeClass: 'border-clay bg-clay-soft text-danger' }
    default:
      return { label: '已断开', dotClass: 'bg-quiet', badgeClass: 'border-line bg-surface-alt text-muted' }
  }
}

export function SessionStatusBar({
  phase,
  phaseDetail,
  rttMs,
  safetyCode,
  roomCode,
  onRetry,
  onDisconnect,
}: Props) {
  const [showCodeInfo, setShowCodeInfo] = useState(false)
  const meta = phaseMeta(phase)

  return (
    <section className="rounded-panel border border-line bg-surface px-panel py-3.5 shadow-panel max-phone:px-4" aria-label="连接状态">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-label font-semibold ${meta.badgeClass}`}>
            <span className={`status-dot rounded-full ${meta.dotClass}`} aria-hidden="true" />
            {meta.label}
          </span>
          {rttMs !== null && phase === 'connected' && (
            <span className="font-mono text-ui text-muted">延迟 {rttMs} ms</span>
          )}
          {roomCode && (
            <span className="font-mono text-ui text-quiet">会话 {roomCode}</span>
          )}
          {safetyCode && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-badge border border-line bg-surface-alt px-2.5 py-1 font-mono text-label text-ink transition-colors enabled:hover:border-primary-muted enabled:hover:bg-primary-soft"
              title="双方设备基于 DTLS 加密证书指纹独立计算，核对一致即可确认没有中间人。"
              onClick={() => setShowCodeInfo((open) => !open)}
              aria-expanded={showCodeInfo}
            >
              <span className="font-sans text-muted">校验码</span>
              <span className="font-semibold text-primary-deep">{safetyCode}</span>
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(phase === 'failed' || phase === 'reconnecting') && roomCode && (
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-primary-soft px-3 py-1.5 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
              onClick={onRetry}
            >
              立即重试
            </button>
          )}
          <button
            type="button"
            className="min-h-control rounded-control border border-line bg-transparent px-3.5 py-1.5 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:bg-clay-soft enabled:hover:text-danger"
            onClick={onDisconnect}
          >
            断开连接
          </button>
        </div>
      </div>
      {phaseDetail && phase !== 'connected' && (
        <p className="mt-2 text-ui text-warn">{phaseDetail}</p>
      )}
      {showCodeInfo && safetyCode && (
        <p className="mt-2 rounded-inset border border-line-soft bg-surface-alt px-3 py-2 text-ui text-muted">
          安全校验码 <span className="font-mono font-semibold text-primary-deep">{safetyCode}</span> 由双方浏览器依据各自和对方的 DTLS 证书指纹独立哈希生成。传输敏感内容前，肉眼确认两台设备显示一致即可排除包括信令服务器在内的中间人风险。
        </p>
      )}
    </section>
  )
}
