import { useEffect, useRef, useState } from 'react'
import type { ConnectionProgress } from '../webrtc/connectionProgress.ts'
import { ConnectionProgressList } from './ConnectionProgressList.tsx'
import { ManualPairingSection } from './ManualPairingSection.tsx'
import { QrCodeSvg } from './QrCodeSvg.tsx'

export type PairingMode = 'online' | 'manual'

export interface ActiveRoomView {
  code: string
  shareUrl: string
  expiresAt: number
}

interface Props {
  mode: PairingMode
  onModeChange: (mode: PairingMode) => void
  activeRoom: ActiveRoomView | null
  onlineStatus: 'idle' | 'waiting' | 'connecting' | 'failed'
  sessionRoomCode: string | null
  connectionProgress?: ConnectionProgress | null
  linkJoinCode: string
  onClearLinkJoinCode: () => void
  busy: boolean
  waitingMessage: string
  onCreateRoom: () => void
  onCancelRoom: () => void
  onRoomExpired: () => void
  onResetOnline: () => void
  onJoinRoom: (code: string) => void
  onCopyText: (text: string, label: string) => void
  manualOffer: string
  manualOfferShareUrl: string
  manualAnswer: string
  manualStatus: 'idle' | 'connecting' | 'failed'
  onCreateManualOffer: () => void
  onOpenScanner: (prompt: 'any' | 'answer') => void
  onSmartPayload: (raw: string) => void
  onResetManual: () => void
}

function formatCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function PairingPanel({
  mode,
  onModeChange,
  activeRoom,
  onlineStatus,
  sessionRoomCode,
  connectionProgress = null,
  linkJoinCode,
  onClearLinkJoinCode,
  busy,
  waitingMessage,
  onCreateRoom,
  onCancelRoom,
  onRoomExpired,
  onResetOnline,
  onJoinRoom,
  onCopyText,
  manualOffer,
  manualOfferShareUrl,
  manualAnswer,
  manualStatus,
  onCreateManualOffer,
  onOpenScanner,
  onSmartPayload,
  onResetManual,
}: Props) {
  const [joinCode, setJoinCode] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const expiredRoomCodeRef = useRef<string | null>(null)

  useEffect(() => {
    if (!activeRoom) {
      expiredRoomCodeRef.current = null
      return
    }
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [activeRoom])

  const remainingMs = activeRoom ? activeRoom.expiresAt - now : 0

  useEffect(() => {
    if (mode !== 'online' || onlineStatus !== 'waiting' || !activeRoom || remainingMs > 0) return
    if (expiredRoomCodeRef.current === activeRoom.code) return
    expiredRoomCodeRef.current = activeRoom.code
    onRoomExpired()
  }, [activeRoom, mode, onRoomExpired, onlineStatus, remainingMs])

  const cleanJoinCode = joinCode.replace(/\D/g, '').slice(0, 6)

  return (
    <section className="grid justify-items-center gap-section" aria-label="配对连接">
      <div className="inline-flex rounded-control border border-line bg-surface p-1 shadow-panel" role="tablist" aria-label="配对模式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'online'}
          className={`min-h-control rounded-badge px-5 py-1.5 text-value font-semibold transition-colors ${mode === 'online' ? 'bg-primary text-surface' : 'bg-transparent text-muted hover:text-ink'}`}
          onClick={() => onModeChange('online')}
        >
          在线配对
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'manual'}
          className={`min-h-control rounded-badge px-5 py-1.5 text-value font-semibold transition-colors ${mode === 'manual' ? 'bg-primary text-surface' : 'bg-transparent text-muted hover:text-ink'}`}
          onClick={() => onModeChange('manual')}
        >
          离线直连
        </button>
      </div>

      {mode === 'online' ? (
        onlineStatus === 'failed' ? (
          <section
            className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
            aria-labelledby="online-failed-heading"
          >
            <div>
              <h2 id="online-failed-heading" className="text-title text-ink">连接未成功</h2>
              <p className="mt-1.5 text-ui text-muted">请查看上方提示，调整网络后重新发起配对。</p>
            </div>
            {connectionProgress?.mode === 'online' && (
              <ConnectionProgressList steps={connectionProgress.steps} ariaLabel="失败阶段" />
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                className="min-h-control rounded-control border border-primary bg-primary px-4 py-2 text-value font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
                onClick={onCreateRoom}
                disabled={busy}
              >
                {busy ? '正在创建…' : '重新生成配对码'}
              </button>
              <button
                type="button"
                className="min-h-control rounded-control border border-line bg-transparent px-4 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
                onClick={onResetOnline}
              >
                返回重选
              </button>
            </div>
          </section>
        ) : onlineStatus === 'connecting' ? (
          <section
            className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
            aria-labelledby="online-connecting-heading"
          >
            <div>
              <h2 id="online-connecting-heading" className="text-title text-ink">
                {connectionProgress?.mode === 'online' ? connectionProgress.headline : '正在建立直连…'}
              </h2>
              <p className="mt-1.5 text-ui text-muted">
                {sessionRoomCode
                  ? `配对码 ${formatCode(sessionRoomCode)} · 双方进度实时同步，无需刷新页面。`
                  : '正在完成点对点加密握手，请勿关闭当前页面。'}
              </p>
            </div>
            {connectionProgress?.mode === 'online' && (
              <ConnectionProgressList steps={connectionProgress.steps} ariaLabel="连接进度" />
            )}
            <button
              type="button"
              className="min-h-control rounded-control border border-line bg-transparent px-4 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
              onClick={onCancelRoom}
            >
              取消连接
            </button>
          </section>
        ) : activeRoom ? (
          <section
            className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
            aria-labelledby="online-waiting-heading"
          >
            <div>
              <h2 id="online-waiting-heading" className="text-title text-ink">等待对方加入</h2>
              <p className="mt-1 text-ui text-muted">
                剩余有效期 <span className="font-mono text-ink">{formatCountdown(remainingMs)}</span>
                {waitingMessage ? ` · ${waitingMessage}` : ''}
              </p>
            </div>

            <div className="qr-focus-wrap">
              <QrCodeSvg value={activeRoom.shareUrl} label={`配对二维码 ${activeRoom.code}`} />
            </div>

            <div>
              <span className="text-meta uppercase tracking-eyebrow text-muted">配对码</span>
              <p className="pairing-code mt-1 font-mono text-figure text-primary-deep">{formatCode(activeRoom.code)}</p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                onClick={() => onCopyText(activeRoom.code, '配对码')}
              >
                复制配对码
              </button>
              <button
                type="button"
                className="min-h-control rounded-control border border-line bg-surface-alt px-3.5 py-2 text-value font-semibold text-ink transition-colors enabled:hover:bg-primary-soft"
                onClick={() => onCopyText(activeRoom.shareUrl, '链接')}
              >
                复制链接
              </button>
              <button
                type="button"
                className="min-h-control rounded-control border border-line bg-transparent px-3.5 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
                onClick={onCancelRoom}
              >
                取消等待
              </button>
            </div>
          </section>
        ) : linkJoinCode ? (
          <section
            className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
            aria-labelledby="online-confirm-heading"
          >
            <div>
              <h2 id="online-confirm-heading" className="text-title text-ink">加入配对</h2>
              <p className="mt-1 text-ui text-muted">确认后将与对方建立点对点直连。</p>
            </div>
            <p className="pairing-code font-mono text-figure text-primary-deep">{formatCode(linkJoinCode)}</p>
            <div className="grid w-full gap-2.5">
              <button
                type="button"
                className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
                onClick={() => onJoinRoom(linkJoinCode)}
                disabled={busy}
              >
                {busy ? '正在连接…' : '立即连接'}
              </button>
              <button
                type="button"
                className="min-h-control rounded-control border border-line bg-transparent px-4 py-2 text-value font-semibold text-muted transition-colors enabled:hover:text-ink"
                onClick={onClearLinkJoinCode}
                disabled={busy}
              >
                改用其他方式
              </button>
            </div>
          </section>
        ) : (
          <section
            className="pairing-card grid gap-5 rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5"
            aria-labelledby="online-idle-heading"
          >
            <div className="grid gap-3 text-center">
              <h2 id="online-idle-heading" className="text-title text-ink">在线配对</h2>
              <p className="text-ui text-muted">生成后对方输码或扫码即可直连，支持断网自动续连。</p>
              <button
                type="button"
                className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
                onClick={onCreateRoom}
                disabled={busy}
              >
                {busy ? '正在创建…' : '生成 6 位配对码'}
              </button>
            </div>

            <form
              className="grid gap-3 border-t border-line-soft pt-5"
              onSubmit={(event) => {
                event.preventDefault()
                if (cleanJoinCode.length === 6) onJoinRoom(cleanJoinCode)
              }}
            >
              <label className="text-label font-semibold text-muted" htmlFor="join-code-input">
                已有配对码？直接加入
              </label>
              <div className="flex gap-2 max-phone:flex-col">
                <input
                  id="join-code-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="6 位数字"
                  value={cleanJoinCode}
                  onChange={(event) => setJoinCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="pairing-code min-h-control min-w-0 flex-1 rounded-control border border-line bg-surface-alt px-4 py-2 font-mono text-title text-ink transition-colors focus:border-primary focus:outline-none"
                />
                <button
                  type="submit"
                  className="min-h-control shrink-0 rounded-control border border-primary bg-primary px-5 py-2 text-value font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
                  disabled={busy || cleanJoinCode.length !== 6}
                >
                  加入
                </button>
                <button
                  type="button"
                  className="min-h-control shrink-0 rounded-control border border-primary bg-primary-soft px-4 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                  onClick={() => onOpenScanner('any')}
                  disabled={busy}
                >
                  扫一扫
                </button>
              </div>
            </form>
          </section>
        )
      ) : (
        <ManualPairingSection
          busy={busy}
          manualOffer={manualOffer}
          manualOfferShareUrl={manualOfferShareUrl}
          manualAnswer={manualAnswer}
          manualStatus={manualStatus}
          connectionProgress={connectionProgress}
          onCreateManualOffer={onCreateManualOffer}
          onOpenScanner={onOpenScanner}
          onSmartPayload={onSmartPayload}
          onCopyText={onCopyText}
          onResetManual={onResetManual}
        />
      )}
    </section>
  )
}
