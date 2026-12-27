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
  onRenameSelf?: (displayName: string) => Promise<string | null>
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
  onRenameSelf,
  onRetestAll,
  onLeave,
  onCloseRoom,
}: RoomHeaderProps) {
  const [copiedCommand, setCopiedCommand] = useState(false)
  const [copiedRoom, setCopiedRoom] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const [editingName, setEditingName] = useState(false)
  const [draftName, setDraftName] = useState(session.displayName)
  const [renameError, setRenameError] = useState<string | null>(null)
  const timerRefs = useRef<number[]>([])

  useEffect(() => {
    setDraftName(session.displayName)
  }, [session.displayName])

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
      setCopyError('复制失败')
    }
  }

  async function handleCopyRoom() {
    setCopyError(null)
    try {
      await clipboard.copy(session.roomId)
      setCopiedRoom(true)
      scheduleReset(setCopiedRoom)
    } catch {
      setCopyError('复制失败')
    }
  }

  async function handleSaveName() {
    if (!onRenameSelf) return
    const err = await onRenameSelf(draftName)
    if (err) {
      setRenameError(err)
      return
    }
    setRenameError(null)
    setEditingName(false)
  }

  return (
    <section className="min-w-0 rounded-panel border border-line bg-surface p-4 shadow-panel" aria-label="房间信息">
      <div className="flex flex-wrap items-center justify-between gap-3 max-stack:flex-col max-stack:items-stretch">
        <div className="home-orb-offset flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="m-0 text-title text-ink">P2P 网络诊断</h1>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-badge border border-line bg-surface-alt px-2.5 py-1 font-mono text-label text-ink transition-colors hover:border-primary"
            onClick={() => void handleCopyRoom()}
          >
            <span>{session.roomId}</span>
            <span className="text-muted">{copiedRoom ? '已复制' : '复制'}</span>
          </button>
          <span className="inline-flex items-center rounded-badge bg-primary-soft px-2.5 py-1 text-label font-semibold text-primary-deep">
            当前成员：{memberCount} 人
          </span>
          {!editingName ? (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-badge border border-line bg-surface px-2.5 py-1 text-label text-ink transition-colors hover:border-primary"
              onClick={() => {
                setDraftName(session.displayName)
                setRenameError(null)
                setEditingName(true)
              }}
            >
              <span>{session.displayName}</span>
              <span className="text-muted">编辑</span>
            </button>
          ) : (
            <form
              className="inline-flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                void handleSaveName()
              }}
            >
              <input
                aria-label="编辑昵称"
                className="rounded-control border border-line bg-surface px-2 py-1 text-label text-ink"
                type="text"
                maxLength={24}
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
              />
              <button type="submit" className="rounded-control border border-primary bg-primary px-2 py-1 text-meta font-bold text-on-deep">
                保存
              </button>
              <button
                type="button"
                className="rounded-control border border-line bg-surface px-2 py-1 text-meta text-muted"
                onClick={() => {
                  setEditingName(false)
                  setRenameError(null)
                }}
              >
                取消
              </button>
            </form>
          )}
          <span className="inline-flex items-center gap-1.5 rounded-badge border border-line-soft bg-surface-alt px-2.5 py-1 text-label text-muted">
            <i className={`status-dot rounded-full ${selfCliConnected ? 'bg-primary' : 'bg-quiet'}`} aria-hidden="true" />
            <span>{selfCliConnected ? '在线' : '未连接'}</span>
          </span>
          {wsConnectionState === 'connecting' && <span className="text-meta text-muted">重连中…</span>}
          {wsConnectionState === 'idle' && <span className="text-meta text-warn">已断开</span>}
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

      {renameError && <p className="mt-2 text-meta text-danger" role="alert">{renameError}</p>}

      <div className="mt-3 flex min-w-0 items-start gap-2 rounded-inset border border-line-soft bg-surface-alt p-2 max-phone:flex-col max-phone:items-stretch">
        <code className="command-box flex-1 rounded-control border border-line bg-surface px-3 py-2 text-ink">
          {session.cliCommand}
        </code>
        <button
          type="button"
          className="min-h-control shrink-0 rounded-control border border-line bg-primary-soft px-3 text-label font-bold text-primary-deep transition-colors hover:bg-primary-soft-hover"
          onClick={() => void handleCopyCommand()}
        >
          {copiedCommand ? '已复制' : '复制'}
        </button>
      </div>
      {copyError && <p className="mt-1 text-meta text-danger" role="alert">{copyError}</p>}
    </section>
  )
}
