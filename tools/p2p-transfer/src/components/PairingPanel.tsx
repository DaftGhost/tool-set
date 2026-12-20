import { useEffect, useState } from 'react'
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
  initialJoinCode: string
  busy: boolean
  waitingMessage: string
  onCreateRoom: () => void
  onCancelRoom: () => void
  onJoinRoom: (code: string) => void
  onCopyText: (text: string, label: string) => void
  manualOffer: string
  manualAnswer: string
  onCreateManualOffer: () => void
  onAcceptManualOffer: (rawOffer: string) => void
  onApplyManualAnswer: (rawAnswer: string) => void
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
  initialJoinCode,
  busy,
  waitingMessage,
  onCreateRoom,
  onCancelRoom,
  onJoinRoom,
  onCopyText,
  manualOffer,
  manualAnswer,
  onCreateManualOffer,
  onAcceptManualOffer,
  onApplyManualAnswer,
}: Props) {
  const [joinCode, setJoinCode] = useState(initialJoinCode)
  const [incomingOffer, setIncomingOffer] = useState('')
  const [incomingAnswer, setIncomingAnswer] = useState('')
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (initialJoinCode) setJoinCode(initialJoinCode)
  }, [initialJoinCode])

  useEffect(() => {
    if (!activeRoom) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [activeRoom])

  const remainingMs = activeRoom ? activeRoom.expiresAt - now : 0
  const cleanJoinCode = joinCode.replace(/\D/g, '').slice(0, 6)

  return (
    <section className="grid gap-section" aria-label="配对连接">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-control border border-line bg-surface p-1 shadow-panel" role="tablist" aria-label="配对模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'online'}
            className={`min-h-control rounded-badge px-4 py-1.5 text-value font-semibold transition-colors ${mode === 'online' ? 'bg-primary text-surface' : 'bg-transparent text-muted hover:text-ink'}`}
            onClick={() => onModeChange('online')}
          >
            在线配对
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'manual'}
            className={`min-h-control rounded-badge px-4 py-1.5 text-value font-semibold transition-colors ${mode === 'manual' ? 'bg-primary text-surface' : 'bg-transparent text-muted hover:text-ink'}`}
            onClick={() => onModeChange('manual')}
          >
            无服务端手动配对
          </button>
        </div>
        <p className="text-ui text-muted">
          {mode === 'online'
            ? '仅配对阶段经过轻量信令服务器，消息与文件全程端到端直连。'
            : '不经过任何服务器，直接复制粘贴原始握手文本建立局域网直连。'}
        </p>
      </div>

      {mode === 'online' ? (
        <div className="pairing-grid gap-section">
          <section className="flex flex-col justify-between rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5" aria-labelledby="create-heading">
            <div>
              <h2 id="create-heading" className="text-section text-ink">创建配对</h2>
              <p className="mt-1.5 text-ui text-muted">生成 6 位配对码与二维码，另一台设备输入或扫码即可直连。</p>
              {activeRoom ? (
                <div className="mt-5 grid gap-4">
                  <div className="flex flex-wrap items-center gap-5 max-phone:flex-col max-phone:items-start">
                    <QrCodeSvg value={activeRoom.shareUrl} label={`配对二维码 ${activeRoom.code}`} />
                    <div className="min-w-0 flex-1">
                      <span className="text-meta uppercase tracking-eyebrow text-muted">配对码</span>
                      <p className="pairing-code mt-1 font-mono text-figure text-primary-deep">{formatCode(activeRoom.code)}</p>
                      <p className="mt-2 text-ui text-muted">
                        有效期剩余 <span className="font-mono text-ink">{formatCountdown(remainingMs)}</span>
                      </p>
                      {waitingMessage && <p className="mt-1 text-ui text-primary">{waitingMessage}</p>}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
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
                      onClick={() => onCopyText(activeRoom.shareUrl, '配对链接')}
                    >
                      复制分享链接
                    </button>
                    <button
                      type="button"
                      className="min-h-control rounded-control border border-line bg-transparent px-3.5 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
                      onClick={onCancelRoom}
                    >
                      取消等待
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-5 rounded-inset border border-line-soft bg-surface-alt p-4 text-ui text-muted">
                  全站最多同时保持 10 对在线连接。配对成功后，即使切换网络也会在 60 秒内自动尝试续连。
                </div>
              )}
            </div>
            {!activeRoom && (
              <div className="mt-5">
                <button
                  type="button"
                  className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
                  onClick={onCreateRoom}
                  disabled={busy}
                >
                  {busy ? '正在创建…' : '生成配对码'}
                </button>
              </div>
            )}
          </section>

          <section className="flex flex-col justify-between rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5" aria-labelledby="join-heading">
            <div>
              <h2 id="join-heading" className="text-section text-ink">加入配对</h2>
              <p className="mt-1.5 text-ui text-muted">输入对方设备上的 6 位数字配对码，或直接打开对方分享的链接。</p>
              <form
                className="mt-5 grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (cleanJoinCode.length === 6) onJoinRoom(cleanJoinCode)
                }}
              >
                <label className="grid gap-2" htmlFor="join-code-input">
                  <span className="text-label font-semibold text-muted">6 位数字配对码</span>
                  <input
                    id="join-code-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="例如 482910"
                    value={cleanJoinCode}
                    onChange={(event) => setJoinCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                    className="pairing-code min-h-control w-full rounded-control border border-line bg-surface-alt px-4 py-2.5 font-mono text-title text-ink transition-colors focus:border-primary focus:outline-none"
                  />
                </label>
                {initialJoinCode && (
                  <p className="rounded-inset border border-primary-muted bg-primary-soft px-3 py-2 text-ui text-primary-deep">
                    已从链接填入配对码 {initialJoinCode}，点击下方按钮即可加入。
                  </p>
                )}
                <button
                  type="submit"
                  className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
                  disabled={busy || cleanJoinCode.length !== 6}
                >
                  {busy ? '正在加入…' : '加入并建立直连'}
                </button>
              </form>
            </div>
            <p className="mt-5 border-t border-line-soft pt-3.5 text-ui text-muted">
              连上后双方操作完全对等。若两台设备位于同一 Wi-Fi，将优先走内网高速通道。
            </p>
          </section>
        </div>
      ) : (
        <div className="pairing-grid gap-section">
          <section className="grid content-start gap-3.5 rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5" aria-labelledby="manual-offer-heading">
            <div>
              <h2 id="manual-offer-heading" className="text-section text-ink">发起方（设备 A）</h2>
              <p className="mt-1 text-ui text-muted">第一步生成邀请文本发给对方；第三步粘贴对方返回的应答文本。</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="min-h-control rounded-control border border-primary bg-primary px-4 py-2 text-value font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
                onClick={onCreateManualOffer}
                disabled={busy}
              >
                {busy ? '正在收集地址…' : '1. 生成邀请文本'}
              </button>
              {manualOffer && (
                <button
                  type="button"
                  className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                  onClick={() => onCopyText(manualOffer, '邀请文本')}
                >
                  复制邀请文本
                </button>
              )}
            </div>
            <textarea
              aria-label="生成的邀请文本"
              readOnly
              value={manualOffer}
              placeholder="点击“生成邀请文本”后在此显示原始 SDP JSON…"
              className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
            />
            <label className="grid gap-1.5" htmlFor="manual-answer-input">
              <span className="text-label font-semibold text-muted">3. 粘贴对方返回的应答文本</span>
              <textarea
                id="manual-answer-input"
                value={incomingAnswer}
                onChange={(event) => setIncomingAnswer(event.target.value)}
                placeholder='在此粘贴 {"type":"answer","sdp":...}'
                className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
              />
            </label>
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-surface px-4 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft"
              onClick={() => onApplyManualAnswer(incomingAnswer)}
              disabled={busy || !manualOffer || !incomingAnswer.trim()}
            >
              完成配对
            </button>
          </section>

          <section className="grid content-start gap-3.5 rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5" aria-labelledby="manual-answer-heading">
            <div>
              <h2 id="manual-answer-heading" className="text-section text-ink">接收方（设备 B）</h2>
              <p className="mt-1 text-ui text-muted">第二步粘贴发起方的邀请文本，生成应答文本后发回给发起方。</p>
            </div>
            <label className="grid gap-1.5" htmlFor="manual-offer-input">
              <span className="text-label font-semibold text-muted">粘贴收到的邀请文本</span>
              <textarea
                id="manual-offer-input"
                value={incomingOffer}
                onChange={(event) => setIncomingOffer(event.target.value)}
                placeholder='在此粘贴 {"type":"offer","sdp":...}'
                className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="min-h-control rounded-control border border-primary bg-primary px-4 py-2 text-value font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
                onClick={() => onAcceptManualOffer(incomingOffer)}
                disabled={busy || !incomingOffer.trim()}
              >
                {busy ? '正在生成…' : '2. 生成应答文本'}
              </button>
              {manualAnswer && (
                <button
                  type="button"
                  className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                  onClick={() => onCopyText(manualAnswer, '应答文本')}
                >
                  复制应答文本
                </button>
              )}
            </div>
            <textarea
              aria-label="生成的应答文本"
              readOnly
              value={manualAnswer}
              placeholder="点击“生成应答文本”后在此显示，发回给发起方即可…"
              className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
            />
          </section>
        </div>
      )}
    </section>
  )
}
