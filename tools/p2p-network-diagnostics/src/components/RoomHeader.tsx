import { useEffect, useRef, useState } from 'react'
import { BrowserClipboard } from '../../../../shared/browser-clipboard/browserClipboard.ts'
import type { ActiveSessionMeta } from '../hooks/useRoomSession.ts'

const clipboard = new BrowserClipboard()

interface RoomHeaderProps {
  session: ActiveSessionMeta
  memberCount: number
  isHost: boolean
  selfCliConnected: boolean
  wsConnectionState?: 'idle' | 'connecting' | 'connected' | 'closed'
  onRetestAll: () => void
  onLeave: () => void
  onCloseRoom: () => void
}

export function RoomHeader({
  session,
  memberCount,
  isHost,
  selfCliConnected,
  wsConnectionState = 'connected',
  onRetestAll,
  onLeave,
  onCloseRoom,
}: RoomHeaderProps) {
  const [copiedCommand, setCopiedCommand] = useState(false)
  const [copiedRoom, setCopiedRoom] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const timerRefs = useRef<number[]>([])

  useEffect(() => () => {
    for (const id of timerRefs.current) window.clearTimeout(id)
  }, [])

  function scheduleReset(setter: (value: boolean) => void) {
    const id = window.setTimeout(() => setter(false), 1800)
    timerRefs.current.push(id)
  }

  async function handleCopyCommand() {
    setCopyError(null)
    try {
      await clipboard.copy(session.cliCommand)
      setCopiedCommand(true)
      scheduleReset(setCopiedCommand)
    } catch {
      setCopyError('剪贴板不可用，请手动选中命令复制。')
    }
  }

  async function handleCopyRoom() {
    setCopyError(null)
    try {
      await clipboard.copy(session.roomId)
      setCopiedRoom(true)
      scheduleReset(setCopiedRoom)
    } catch {
      setCopyError('剪贴板不可用，请手动复制房间 ID。')
    }
  }

  return (
    <section className="rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-4" aria-label="房间信息与探测命令">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="m-0 text-title text-ink">P2P 网络诊断</h1>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-badge border border-line bg-surface-alt px-2.5 py-1 font-mono text-label text-ink transition-colors hover:border-primary"
            onClick={() => void handleCopyRoom()}
          >
            <span>房间 {session.roomId}</span>
            <span className="text-muted">{copiedRoom ? '已复制' : '复制'}</span>
          </button>
          <span className="inline-flex items-center rounded-badge bg-primary-soft px-2.5 py-1 text-label font-semibold text-primary-deep">
            当前成员：{memberCount} 人
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-badge border border-line-soft bg-surface-alt px-2.5 py-1 text-label text-muted">
            <i className={`status-dot rounded-full ${selfCliConnected ? 'bg-primary' : 'bg-quiet'}`} aria-hidden="true" />
            <span>{selfCliConnected ? '本机探测端在线' : '本机探测端未连接'}</span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="min-h-control rounded-control border border-primary bg-primary px-3 text-label font-bold text-on-deep transition-colors hover:bg-primary-deep"
            onClick={onRetestAll}
          >
            重新探测
          </button>
          <button
            type="button"
            className="min-h-control rounded-control border border-line bg-surface px-3 text-label font-semibold text-ink transition-colors hover:bg-surface-alt"
            onClick={onLeave}
          >
            离开房间
          </button>
          {isHost && (
            <button
              type="button"
              className="min-h-control rounded-control border border-clay bg-clay px-3 text-label font-semibold text-on-deep transition-colors hover:bg-danger-deep"
              onClick={onCloseRoom}
            >
              关闭房间
            </button>
          )}
        </div>
      </div>

      <div className="mt-4 rounded-inset border border-line-soft bg-surface-alt p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-label font-semibold text-muted">在本机终端运行以下命令接入探测（仅绑定当前房间与成员，无登录）：</span>
          <button
            type="button"
            className="rounded-control border border-line bg-primary-soft px-2.5 py-1 text-label font-bold text-primary-deep transition-colors hover:bg-primary-soft-hover"
            onClick={() => void handleCopyCommand()}
          >
            {copiedCommand ? '已复制命令' : '复制 npx 命令'}
          </button>
        </div>
        <code className="command-box mt-2 block rounded-control border border-line bg-surface px-3 py-2 text-ink">
          {session.cliCommand}
        </code>
        <p className="mt-2 text-meta text-muted">
          房间无成员活动 5 分钟后自动销毁；单房最多 {session.maxMembers} 人（上限非预期人数）。退出 npx 不会隐藏当前已测得的数据，离开房间才会立即隐藏。
          {wsConnectionState === 'connecting' && ' · 正在连接房间实时通道…'}
          {wsConnectionState === 'idle' && ' · 实时通道已断开，正在重连…'}
        </p>
        {copyError && <p className="mt-1 text-meta text-danger" role="alert">{copyError}</p>}
      </div>
    </section>
  )
}
