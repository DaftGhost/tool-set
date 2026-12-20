import { useRef, useState } from 'react'
import type { ClipboardEvent } from 'react'

interface Props {
  disabled: boolean
  onSendChat: (text: string) => void
  onSendFiles: (files: File[]) => void
}

export function ComposerBar({ disabled, onSendChat, onSendFiles }: Props) {
  const [text, setText] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  function submitText() {
    if (disabled || !text.trim()) return
    onSendChat(text)
    setText('')
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData?.files ?? [])
    if (files.length > 0) {
      event.preventDefault()
      onSendFiles(files)
    }
  }

  return (
    <section className="rounded-panel border border-line bg-surface p-4 shadow-panel" aria-label="发送消息和文件">
      <div className="grid gap-3">
        <label className="sr-only" htmlFor="message-composer">输入要发送的消息</label>
        <textarea
          id="message-composer"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              submitText()
            }
          }}
          placeholder="输入消息（Enter 发送，Shift+Enter 换行），也可直接粘贴图片或拖入文件…"
          disabled={disabled}
          className="composer-textarea w-full rounded-inset border border-line bg-surface-alt px-3.5 py-2.5 text-body text-ink focus:border-primary focus:outline-none"
        />
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="sr-only"
              onChange={(event) => {
                const files = Array.from(event.target.files ?? [])
                if (files.length > 0) onSendFiles(files)
                event.target.value = ''
              }}
            />
            <button
              type="button"
              className="min-h-control rounded-control border border-line bg-surface-alt px-3.5 py-2 text-value font-semibold text-ink transition-colors enabled:hover:border-primary enabled:hover:bg-primary-soft"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled}
            >
              选择文件
            </button>
            <span className="text-ui text-muted">单文件上限 256 MB · 仅设备间点对点传输，不经过服务器</span>
          </div>
          <button
            type="button"
            className="min-h-control rounded-control border border-primary bg-primary px-5 py-2 text-value font-semibold text-surface transition-colors enabled:hover:border-primary-deep enabled:hover:bg-primary-deep"
            onClick={submitText}
            disabled={disabled || !text.trim()}
          >
            发送
          </button>
        </div>
      </div>
    </section>
  )
}
