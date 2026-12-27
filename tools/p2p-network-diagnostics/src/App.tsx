import { useEffect, useState } from 'react'
import { SiteHome } from '../../../shared/home-orb/siteHome.ts'
import { PairList } from './components/PairList.tsx'
import { RoomHeader } from './components/RoomHeader.tsx'
import { TopologyGraph } from './components/TopologyGraph.tsx'
import { useRoomSession } from './hooks/useRoomSession.ts'

export default function App() {
  const room = useRoomSession()
  const [displayName, setDisplayName] = useState('')
  const [joinRoomId, setJoinRoomId] = useState('')
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)
  const homeHref = SiteHome.href(typeof window !== 'undefined' ? window.location.pathname : '/')

  const members = room.snapshot?.members ?? []
  const selfMemberId = room.snapshot?.selfMemberId ?? room.session?.memberId ?? ''

  useEffect(() => {
    if (!selfMemberId) {
      setSelectedMemberId(null)
      return
    }
    if (!selectedMemberId || !members.some((m) => m.memberId === selectedMemberId)) {
      setSelectedMemberId(selfMemberId)
    }
  }, [members, selectedMemberId, selfMemberId])

  const selectedMember = members.find((m) => m.memberId === selectedMemberId) ?? members.find((m) => m.memberId === selfMemberId) ?? null
  const selfMember = members.find((m) => m.memberId === selfMemberId) ?? null

  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink">
      <a className="home-orb" href={homeHref} aria-label={SiteHome.label}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none">
          <path d="M15 6 9 12l6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </a>

      <main className="page-frame flex-1 pt-block pb-footer max-stack:pt-block-stack max-phone:pt-gutter">
        {!room.session ? (
          <section className="lobby-card rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-4" aria-labelledby="diag-title">
            <h1 id="diag-title" className="m-0 text-display text-ink max-phone:text-display-phone">P2P 网络诊断</h1>
            <p className="mt-3 text-body text-muted">
              面向游戏联机前的纯 UDP 直连路径诊断。创建或加入房间后，运行网页给出的 npx 命令即可发现并比较成员间所有兼容路径。
            </p>

            {room.closedReason && (
              <p className="mt-4 rounded-inset border border-warn-line bg-warn-bg px-3 py-2 text-ui text-warn" role="status">
                {room.closedReason}
              </p>
            )}
            {room.error && (
              <p className="mt-4 rounded-inset border border-clay bg-clay-soft px-3 py-2 text-ui text-danger" role="alert">
                {room.error}
              </p>
            )}

            <label className="mt-5 grid gap-1.5 text-label font-semibold text-muted" htmlFor="player-name">
              <span>显示昵称（可选）</span>
              <input
                id="player-name"
                className="min-h-control rounded-control border border-line bg-surface px-3 text-value text-ink"
                type="text"
                maxLength={24}
                placeholder="例如：Player-A"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>

            <div className="mt-4 flex flex-wrap gap-3">
              <button
                type="button"
                className="min-h-control flex-1 rounded-control border border-primary bg-primary px-4 text-label font-bold text-on-deep transition-colors hover:bg-primary-deep"
                onClick={() => void room.createRoom(displayName)}
              >
                创建诊断房间
              </button>
            </div>

            <form
              className="mt-5 border-t border-line-soft pt-4"
              onSubmit={(event) => {
                event.preventDefault()
                void room.joinRoom(joinRoomId, displayName)
              }}
            >
              <label className="grid gap-1.5 text-label font-semibold text-muted" htmlFor="room-id-input">
                <span>或加入已有房间</span>
                <div className="flex gap-2 max-phone:flex-col">
                  <input
                    id="room-id-input"
                    className="min-h-control flex-1 rounded-control border border-line bg-surface px-3 font-mono text-value text-ink"
                    type="text"
                    placeholder="输入房间 ID（如 r_a1b2c3d4e5）"
                    value={joinRoomId}
                    onChange={(event) => setJoinRoomId(event.target.value)}
                  />
                  <button
                    type="submit"
                    className="min-h-control rounded-control border border-line bg-primary-soft px-4 text-label font-bold text-primary-deep transition-colors hover:bg-primary-soft-hover"
                  >
                    加入房间
                  </button>
                </div>
              </label>
            </form>
          </section>
        ) : (
          <div className="grid gap-section">
            <RoomHeader
              session={room.session}
              memberCount={Math.max(1, members.length)}
              isHost={selfMember?.isHost ?? false}
              selfCliConnected={selfMember?.cliConnected ?? false}
              wsConnectionState={room.connectionState}
              onRetestAll={() => void room.triggerRetest()}
              onLeave={() => void room.leaveRoom()}
              onCloseRoom={() => void room.closeRoom()}
            />

            {room.closedReason && (
              <p className="rounded-inset border border-warn-line bg-warn-bg px-3 py-2 text-ui text-warn" role="status">
                {room.closedReason}
              </p>
            )}
            {room.error && (
              <p className="rounded-inset border border-clay bg-clay-soft px-3 py-2 text-ui text-danger" role="alert">
                {room.error}
              </p>
            )}

            {members.length > 0 && selectedMember && (
              <>
                <TopologyGraph
                  members={members}
                  pairs={room.snapshot?.pairs ?? []}
                  selfMemberId={selfMemberId}
                  selectedMemberId={selectedMember.memberId}
                  onSelectMember={setSelectedMemberId}
                />
                <PairList
                  selectedMember={selectedMember}
                  members={members}
                  pairs={room.snapshot?.pairs ?? []}
                  onRetestPair={(peerId) => void room.triggerRetest(peerId)}
                />
              </>
            )}
          </div>
        )}
      </main>
    </div>
  )
}
