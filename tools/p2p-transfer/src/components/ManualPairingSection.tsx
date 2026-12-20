import { useEffect, useState } from 'react'
import { COMPACT_SDP_PREFIX } from '../webrtc/compactSdp.ts'
import { QrCodeSvg } from './QrCodeSvg.tsx'
import { QrScannerModal } from './QrScannerModal.tsx'

interface Props {
  busy: boolean
  manualOffer: string
  manualOfferShareUrl: string
  manualAnswer: string
  initialManualOffer: string
  onCreateManualOffer: () => void
  onAcceptManualOffer: (rawOffer: string) => void
  onApplyManualAnswer: (rawAnswer: string) => void
  onCopyText: (text: string, label: string) => void
}

type ScanTarget = 'offer' | 'answer' | null

export function ManualPairingSection({
  busy,
  manualOffer,
  manualOfferShareUrl,
  manualAnswer,
  initialManualOffer,
  onCreateManualOffer,
  onAcceptManualOffer,
  onApplyManualAnswer,
  onCopyText,
}: Props) {
  const [incomingOffer, setIncomingOffer] = useState(initialManualOffer)
  const [incomingAnswer, setIncomingAnswer] = useState('')
  const [scanTarget, setScanTarget] = useState<ScanTarget>(null)

  useEffect(() => {
    if (initialManualOffer) setIncomingOffer(initialManualOffer)
  }, [initialManualOffer])

  const offerQrValue = manualOffer.startsWith(COMPACT_SDP_PREFIX)
    ? (manualOfferShareUrl || manualOffer)
    : ''
  const answerQrValue = manualAnswer.startsWith(COMPACT_SDP_PREFIX) ? manualAnswer : ''

  return (
    <>
      <div className="pairing-grid gap-section">
        <section className="grid content-start gap-3.5 rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-5" aria-labelledby="manual-offer-heading">
          <div>
            <h2 id="manual-offer-heading" className="text-section text-ink">发起方（设备 A）</h2>
            <p className="mt-1 text-ui text-muted">第一步生成紧凑邀请二维码给对方扫码；第三步扫对方应答二维码或粘贴应答码。</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-primary px-4 py-2 text-value font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
              onClick={() => {
                setIncomingAnswer('')
                onCreateManualOffer()
              }}
              disabled={busy}
            >
              {busy ? '正在收集地址…' : '1. 生成离线邀请码'}
            </button>
            {manualOffer && (
              <>
                <button
                  type="button"
                  className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                  onClick={() => onCopyText(manualOffer, '邀请码')}
                >
                  复制邀请码
                </button>
                {offerQrValue && manualOfferShareUrl && (
                  <button
                    type="button"
                    className="min-h-control rounded-control border border-line bg-surface-alt px-3.5 py-2 text-value font-semibold text-ink transition-colors enabled:hover:bg-primary-soft"
                    onClick={() => onCopyText(manualOfferShareUrl, '邀请链接')}
                  >
                    复制链接
                  </button>
                )}
              </>
            )}
          </div>

          {offerQrValue && (
            <div className="flex flex-wrap items-center gap-4 rounded-inset border border-line-soft bg-surface-alt p-3.5 max-phone:flex-col max-phone:items-start">
              <div className="compact-qr-wrap">
                <QrCodeSvg value={offerQrValue} label="离线配对邀请二维码" />
              </div>
              <p className="min-w-0 flex-1 text-ui text-muted">
                {manualOfferShareUrl
                  ? '请用另一台设备的系统相机或本页扫码按钮扫描此二维码；扫描后会自动生成应答二维码。'
                  : '当前为本机地址，请使用另一台设备本页的“扫码识别邀请码”或复制下方 P2P1 文本。'}
              </p>
            </div>
          )}

          <textarea
            aria-label="生成的邀请文本"
            readOnly
            value={manualOffer}
            placeholder="点击“生成离线邀请码”后在此显示紧凑 P2P1 码（或降级 JSON）…"
            className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="text-label font-semibold text-muted" htmlFor="manual-answer-input">
              3. 扫码或粘贴对方应答码
            </label>
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-primary-soft px-3 py-1.5 text-label font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
              onClick={() => setScanTarget('answer')}
              disabled={busy || !manualOffer}
            >
              扫码识别应答码
            </button>
          </div>
          <textarea
            id="manual-answer-input"
            value={incomingAnswer}
            onChange={(event) => setIncomingAnswer(event.target.value)}
            placeholder="粘贴对方的 P2P1:... 应答码或原始 JSON"
            className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
          />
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
            <p className="mt-1 text-ui text-muted">第二步扫描发起方的邀请二维码（或粘贴邀请码），把生成的应答二维码亮给发起方扫描。</p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-label font-semibold text-muted" htmlFor="manual-offer-input">
              扫码或粘贴收到的邀请码
            </label>
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-primary-soft px-3 py-1.5 text-label font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
              onClick={() => setScanTarget('offer')}
              disabled={busy}
            >
              扫码识别邀请码
            </button>
          </div>
          <textarea
            id="manual-offer-input"
            value={incomingOffer}
            onChange={(event) => setIncomingOffer(event.target.value)}
            placeholder="粘贴发起方的 P2P1:... 邀请码、链接或原始 JSON"
            className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
          />
          {initialManualOffer && (
            <p className="rounded-inset border border-primary-muted bg-primary-soft px-3 py-2 text-ui text-primary-deep">
              已从邀请链接自动填入邀请码，正在/可生成下方应答二维码。
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="min-h-control rounded-control border border-primary bg-primary px-4 py-2 text-value font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
              onClick={() => onAcceptManualOffer(incomingOffer)}
              disabled={busy || !incomingOffer.trim()}
            >
              {busy ? '正在生成…' : '2. 生成应答码'}
            </button>
            {manualAnswer && (
              <button
                type="button"
                className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
                onClick={() => onCopyText(manualAnswer, '应答码')}
              >
                复制应答码
              </button>
            )}
          </div>

          {answerQrValue && (
            <div className="flex flex-wrap items-center gap-4 rounded-inset border border-line-soft bg-surface-alt p-3.5 max-phone:flex-col max-phone:items-start">
              <div className="compact-qr-wrap">
                <QrCodeSvg value={answerQrValue} label="离线配对应答二维码" />
              </div>
              <p className="min-w-0 flex-1 text-ui text-muted">
                请让发起方（设备 A）点击“扫码识别应答码”扫描此二维码，或复制下方文本发回即可连通。
              </p>
            </div>
          )}

          <textarea
            aria-label="生成的应答文本"
            readOnly
            value={manualAnswer}
            placeholder="点击“生成应答码”后在此显示，亮给发起方扫码或复制发回即可…"
            className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink"
          />
        </section>
      </div>

      {scanTarget && (
        <QrScannerModal
          title={scanTarget === 'offer' ? '扫描发起方邀请二维码' : '扫描接收方应答二维码'}
          hint={scanTarget === 'offer' ? '识别后将自动生成应答二维码。' : '识别后将自动完成配对并建立直连。'}
          onClose={() => setScanTarget(null)}
          onScan={(value) => {
            setScanTarget(null)
            if (scanTarget === 'offer') {
              setIncomingOffer(value)
              onAcceptManualOffer(value)
            } else {
              setIncomingAnswer(value)
              onApplyManualAnswer(value)
            }
          }}
        />
      )}
    </>
  )
}
