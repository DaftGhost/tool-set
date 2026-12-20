import { useEffect, useRef } from 'react'
import { formatBytes } from '../transfer/transferController.ts'
import type { FileTimelineItem, TimelineItem } from '../transfer/transferController.ts'

interface Props {
  items: TimelineItem[]
  onCopyText: (text: string, label: string) => void
  onAcceptFile: (fileId: string) => void
  onRejectFile: (fileId: string) => void
  onCancelFile: (fileId: string) => void
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function fileStatusLabel(item: FileTimelineItem): string {
  const percent = item.size > 0 ? Math.min(100, Math.floor((item.transferredBytes / item.size) * 100)) : 0
  switch (item.status) {
    case 'awaiting-accept':
      return '等待对方确认接收…'
    case 'pending-approval':
      return '待确认接收'
    case 'transferring':
      return item.direction === 'self' ? `发送中 ${percent}%` : `接收中 ${percent}%`
    case 'paused-reconnecting':
      return `网络波动，恢复后将从 ${percent}% 自动续传`
    case 'completed':
      return item.direction === 'self' ? '已发送完成' : '接收完成，可保存'
    case 'rejected':
      return '已拒绝'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return item.error ?? '传输失败'
  }
}

export function TimelineFeed({ items, onCopyText, onAcceptFile, onRejectFile, onCancelFile }: Props) {
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (typeof endRef.current?.scrollIntoView === 'function') {
      endRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [items.length])

  return (
    <section
      className="timeline-stage grid content-start gap-3 rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-4"
      aria-label="传输时间线"
    >
      {items.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-block text-center text-muted">
          <p className="text-heading text-ink">已建立点对点直连</p>
          <p className="mt-1.5 text-ui">在下方输入消息、粘贴图片或拖入文件开始互传。</p>
        </div>
      ) : (
        items.map((item) => {
          const isSelf = item.direction === 'self'
          if (item.kind === 'chat') {
            return (
              <article
                key={item.id}
                className={`bubble-frame grid gap-1.5 rounded-inset border px-4 py-3 ${isSelf ? 'justify-self-end border-primary-muted bg-primary-soft text-ink' : 'justify-self-start border-line bg-surface-alt text-ink'}`}
              >
                <p className="text-body whitespace-pre-wrap wrap-anywhere">{item.text}</p>
                <div className="flex items-center justify-between gap-3 text-label text-muted">
                  <div className="flex items-center gap-2">
                    <span>{isSelf ? '我' : '对方'}</span>
                    <time dateTime={new Date(item.sentAt).toISOString()}>{formatTime(item.sentAt)}</time>
                    {isSelf && <span>{item.delivery === 'sent' ? '已送达' : '待确认'}</span>}
                  </div>
                  <button
                    type="button"
                    className="rounded-badge border border-transparent bg-transparent px-1.5 py-1 text-label text-primary-deep transition-colors enabled:hover:border-primary-muted enabled:hover:bg-surface"
                    onClick={() => onCopyText(item.text, '消息')}
                  >
                    复制
                  </button>
                </div>
              </article>
            )
          }

          const percent = item.size > 0 ? Math.min(100, Math.round((item.transferredBytes / item.size) * 100)) : 0
          return (
            <article
              key={item.fileId}
              className={`bubble-frame grid gap-2.5 rounded-inset border px-4 py-3.5 ${isSelf ? 'justify-self-end border-primary-muted bg-surface-alt' : 'justify-self-start border-line bg-surface'}`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-heading text-ink wrap-anywhere">{item.name}</p>
                  <p className="mt-1 font-mono text-label text-muted">
                    {formatBytes(item.size)} · {isSelf ? '发送' : '接收'} · {formatTime(item.sentAt)}
                  </p>
                </div>
              </div>

              {(item.status === 'transferring' || item.status === 'paused-reconnecting') && (
                <div className="grid gap-1.5">
                  <div className="progress-track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                    <div className="progress-fill" style={{ width: `${percent}%` }} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-label text-muted">
                    <span>{formatBytes(item.transferredBytes)} / {formatBytes(item.size)}</span>
                    {item.status === 'transferring' && item.speedBytesPerSec > 0 && (
                      <span>{formatBytes(item.speedBytesPerSec)}/s</span>
                    )}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={`text-label font-semibold ${item.status === 'failed' || item.status === 'rejected' ? 'text-danger' : item.status === 'paused-reconnecting' ? 'text-warn' : 'text-muted'}`}>
                  {fileStatusLabel(item)}
                </span>
                <div className="flex flex-wrap gap-2">
                  {item.status === 'pending-approval' && !isSelf && (
                    <>
                      <button
                        type="button"
                        className="rounded-control border border-primary bg-primary px-3 py-1 text-label font-semibold text-surface transition-colors enabled:hover:bg-primary-deep"
                        onClick={() => onAcceptFile(item.fileId)}
                      >
                        接收
                      </button>
                      <button
                        type="button"
                        className="rounded-control border border-line bg-surface-alt px-3 py-1 text-label font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
                        onClick={() => onRejectFile(item.fileId)}
                      >
                        拒绝
                      </button>
                    </>
                  )}
                  {(item.status === 'awaiting-accept' || item.status === 'transferring' || item.status === 'paused-reconnecting') && (
                    <button
                      type="button"
                      className="rounded-control border border-line bg-transparent px-3 py-1 text-label font-semibold text-muted transition-colors enabled:hover:border-clay enabled:hover:text-danger"
                      onClick={() => onCancelFile(item.fileId)}
                    >
                      取消
                    </button>
                  )}
                  {item.status === 'completed' && !isSelf && item.downloadUrl && (
                    <a
                      href={item.downloadUrl}
                      download={item.name}
                      className="inline-flex items-center rounded-control border border-primary bg-primary-soft px-3 py-1 text-label font-semibold text-primary-deep no-underline transition-colors hover:bg-primary-soft-hover"
                    >
                      下载保存
                    </a>
                  )}
                </div>
              </div>
            </article>
          )
        })
      )}
      <div ref={endRef} />
    </section>
  )
}
