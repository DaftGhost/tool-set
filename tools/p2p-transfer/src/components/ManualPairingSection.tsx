import { useState } from 'react'
import { COMPACT_SDP_PREFIX } from '../webrtc/compactSdp.ts'
import type { ConnectionProgress } from '../webrtc/connectionProgress.ts'
import { ConnectionProgressList } from './ConnectionProgressList.tsx'
import { QrCodeSvg } from './QrCodeSvg.tsx'

interface Props {
  busy: boolean
  manualOffer: string
  manualOfferShareUrl: string
  manualAnswer: string
  manualStatus: 'idle' | 'connecting' | 'failed'
  connectionProgress?: ConnectionProgress | null
  onCreateManualOffer: () => void
  onOpenScanner: (prompt: 'any' | 'answer') => void
  onSmartPayload: (raw: string) => void
  onCopyText: (text: string, label: string) => void
  onResetManual: () => void
}

function PasteFallback({
  summary,
  placeholder,
  buttonLabel,
  busy,
  onSubmit,
}: {
  summary: string
  placeholder: string
  buttonLabel: string
  busy: boolean
  onSubmit: (value: string) => void
}) {
  const [value, setValue] = useState('')

  return (
    <details className="w-full border-t border-line-soft pt-3.5 text-left">
      <summary className="cursor-pointer select-none text-center text-ui text-muted transition-colors hover:text-primary-deep">
        {summary}
      </summary>
      <form
        className="mt-3 grid gap-2.5"
        onSubmit={(event) => {
          event.preventDefault()
          const trimmed = value.trim()
          if (!trimmed) return
          onSubmit(trimmed)
          setValue('')
        }}
      >
        <label className="sr-only" htmlFor="manual-paste-input">{summary}</label>
        <textarea
          id="manual-paste-input"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={placeholder}
          className="manual-textarea w-full rounded-inset border border-line bg-surface-alt p-3 text-ink focus:border-primary focus:outline-none"
        />
        <button
          type="submit"
          className="min-h-control rounded-control border border-primary bg-primary-soft px-4 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
          disabled={busy || !value.trim()}
        >
          {buttonLabel}
        </button>
      </form>
    </details>
  )
}

export function ManualPairingSection({
  busy,
  manualOffer,
  manualOfferShareUrl,
  manualAnswer,
  manualStatus,
  connectionProgress = null,
  onCreateManualOffer,
  onOpenScanner,
  onSmartPayload,
  onCopyText,
  onResetManual,
}: Props) {
  const stage: 'idle' | 'offering' | 'answering' | 'connecting' | 'failed' = (manualOffer || manualAnswer) && manualStatus === 'failed'
    ? 'failed'
    : manualOffer && manualStatus === 'connecting'
      ? 'connecting'
      : manualOffer
        ? 'offering'
        : manualAnswer
          ? 'answering'
          : 'idle'

  const offerIsCompact = manualOffer.startsWith(COMPACT_SDP_PREFIX)
  const answerIsCompact = manualAnswer.startsWith(COMPACT_SDP_PREFIX)
  const offerQrValue = offerIsCompact ? (manualOfferShareUrl || manualOffer) : ''

  if (stage === 'connecting' || stage === 'failed') {
    return (
      <section
        className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
        aria-labelledby="manual-status-heading"
      >
        <div>
          <h2 id="manual-status-heading" className="text-title text-ink">
            {stage === 'failed' ? '连接未成功' : '正在建立直连…'}
          </h2>
          <p className="mt-1.5 text-ui text-muted">
            {stage === 'failed'
              ? '请查看上方提示，点击下方按钮重新发起离线连接。'
              : '已识别回执二维码，正在与对方设备完成加密握手。'}
          </p>
        </div>
        {connectionProgress?.mode === 'manual' && (
          <ConnectionProgressList
            steps={connectionProgress.steps}
            ariaLabel={stage === 'failed' ? '失败阶段' : '离线连接进度'}
          />
        )}
        <button
          type="button"
          className="min-h-control rounded-control border border-line bg-transparent px-4 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
          onClick={onResetManual}
        >
          {stage === 'failed' ? '返回重选' : '取消并重选'}
        </button>
      </section>
    )
  }

  if (stage === 'offering') {
    return (
      <section
        className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
        aria-labelledby="manual-offering-heading"
      >
        <div>
          <h2 id="manual-offering-heading" className="text-title text-ink">第 1 步：让另一台设备扫此二维码</h2>
          <p className="mt-1.5 text-ui text-muted">
            {manualOfferShareUrl
              ? '对方可用手机相机或本页“扫一扫”扫描。'
              : '当前为本机地址，请用对方本页的“扫一扫”扫描。'}
          </p>
        </div>

        {offerQrValue ? (
          <div className="qr-focus-wrap">
            <QrCodeSvg value={offerQrValue} label="离线连接二维码" />
          </div>
        ) : (
          <p className="w-full rounded-inset border border-warn-line bg-warn-bg px-4 py-3 text-ui text-warn">
            当前网络未获取到可用直连地址，无法生成紧凑二维码。请点击下方“复制口令”发给对方。
          </p>
        )}

        <button
          type="button"
          className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
          onClick={() => onOpenScanner('answer')}
          disabled={busy}
        >
          第 2 步：对方出码后，扫回执二维码
        </button>

        <div className="flex flex-wrap items-center justify-center gap-2">
          {manualOfferShareUrl && (
            <button
              type="button"
              className="min-h-control rounded-control border border-line bg-surface-alt px-3.5 py-2 text-value font-semibold text-ink transition-colors enabled:hover:bg-primary-soft"
              onClick={() => onCopyText(manualOfferShareUrl, '邀请链接')}
            >
              复制邀请链接
            </button>
          )}
          <button
            type="button"
            className="min-h-control rounded-control border border-line bg-surface-alt px-3.5 py-2 text-value font-semibold text-ink transition-colors enabled:hover:bg-primary-soft"
            onClick={() => onCopyText(manualOffer, '邀请口令')}
          >
            复制口令
          </button>
          <button
            type="button"
            className="min-h-control rounded-control border border-line bg-transparent px-3.5 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
            onClick={onResetManual}
          >
            取消
          </button>
        </div>

        <PasteFallback
          summary="无法扫码？手动粘贴回执口令"
          placeholder="粘贴对方发送的回执口令"
          buttonLabel="完成连接"
          busy={busy}
          onSubmit={onSmartPayload}
        />
      </section>
    )
  }

  if (stage === 'answering') {
    return (
      <section
        className="pairing-card grid justify-items-center gap-4 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
        aria-labelledby="manual-answering-heading"
      >
        <div>
          <h2 id="manual-answering-heading" className="text-title text-ink">让发起设备扫此二维码</h2>
          <p className="mt-1.5 text-ui text-muted">对方扫描后将自动建立连接，无需其他操作。</p>
        </div>

        {answerIsCompact ? (
          <div className="qr-focus-wrap">
            <QrCodeSvg value={manualAnswer} label="离线连接回执二维码" />
          </div>
        ) : (
          <p className="w-full rounded-inset border border-warn-line bg-warn-bg px-4 py-3 text-ui text-warn">
            当前环境无法生成紧凑二维码，请点击下方“复制回执口令”发给发起设备。
          </p>
        )}

        {connectionProgress?.mode === 'manual' ? (
          <ConnectionProgressList steps={connectionProgress.steps} ariaLabel="离线连接进度" />
        ) : (
          <p className="text-ui font-semibold text-primary">等待对方扫描确认…</p>
        )}

        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
            onClick={() => onCopyText(manualAnswer, '回执口令')}
          >
            复制回执口令
          </button>
          <button
            type="button"
            className="min-h-control rounded-control border border-line bg-transparent px-3.5 py-2 text-value font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
            onClick={onResetManual}
          >
            返回重选
          </button>
        </div>
      </section>
    )
  }

  return (
    <section
      className="pairing-card grid gap-5 rounded-panel border border-line bg-surface p-panel text-center shadow-panel max-phone:p-5"
      aria-labelledby="manual-idle-heading"
    >
      <div>
        <h2 id="manual-idle-heading" className="text-title text-ink">离线直连</h2>
        <p className="mt-1.5 text-ui text-muted">
          {busy && connectionProgress?.mode === 'manual'
            ? connectionProgress.headline
            : '不经过服务器，两台设备互扫二维码直接连接。'}
        </p>
      </div>

      <div className="grid gap-3">
        <button
          type="button"
          className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary px-4 py-2.5 text-body font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
          onClick={onCreateManualOffer}
          disabled={busy}
        >
          {busy ? '正在准备二维码…' : '发起离线连接'}
        </button>
        <button
          type="button"
          className="inline-flex min-h-control w-full items-center justify-center rounded-control border border-primary bg-primary-soft px-4 py-2.5 text-body font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
          onClick={() => onOpenScanner('any')}
          disabled={busy}
        >
          扫一扫连接
        </button>
      </div>

      <PasteFallback
        summary="无法扫码？手动粘贴口令"
        placeholder="粘贴对方发送的邀请链接或口令"
        buttonLabel="识别并继续"
        busy={busy}
        onSubmit={onSmartPayload}
      />
    </section>
  )
}
