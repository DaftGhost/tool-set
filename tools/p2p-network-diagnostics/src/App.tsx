import { useEffect, useState } from 'react'
import { HomeOrb } from '../../../shared/home-orb/HomeOrb.tsx'
import { PairList } from './components/PairList.tsx'
import { RoomHeader } from './components/RoomHeader.tsx'
import { TopologyGraph } from './components/TopologyGraph.tsx'
import { useRoomSession } from './hooks/useRoomSession.ts'
import { loadOrGenerateNickname, refineStoredNicknameIfAuto, saveCustomNickname } from './utils/deviceName.ts'

export default function App() {
  const room = useRoomSession()
  const [nickname, setNickname] = useState(() => loadOrGenerateNickname().nickname)
  const [joinRoomId, setJoinRoomId] = useState('')
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void refineStoredNicknameIfAuto().then((refined) => {
      if (!cancelled && refined) setNickname(refined)
    })
    return () => { cancelled = true }
  }, [])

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
    <div className="min-h-screen bg-canvas text-ink">
      <HomeOrb />

      <main className="mx-auto w-full max-w-page px-gutter pt-gutter pb-panel max-stack:px-gutter-stack max-phone:px-gutter-phone max-phone:pt-5 max-phone:pb-5">
        {!room.session ? (
          <div className="grid gap-section pt-block max-phone:pt-gutter">
            <header className="lobby-card home-orb-offset">
              <h1 id="diag-title" className="m-0 text-display text-ink max-phone:text-display-phone">P2P 网络诊断</h1>
            </header>

            <section className="lobby-card rounded-panel border border-line bg-surface p-panel shadow-panel max-phone:p-4" aria-labelledby="diag-title">
              {room.closedReason && (
                <p className="mb-3 rounded-inset border border-warn-line bg-warn-bg px-3 py-2 text-ui text-warn" role="status">
                  {room.closedReason}
                </p>
              )}
              {room.error && (
                <p className="mb-3 rounded-inset border border-clay bg-clay-soft px-3 py-2 text-ui text-danger" role="alert">
                  {room.error}
                </p>
              )}

              <label className="grid gap-1.5 text-label font-semibold text-muted" htmlFor="nickname-input">
                <span>昵称</span>
                <input
                  id="nickname-input"
                  className="min-h-control w-full rounded-control border border-line bg-surface px-3 text-value text-ink"
                  type="text"
                  maxLength={24}
                  value={nickname}
                  onChange={(event) => {
                    const value = event.target.value
                    setNickname(value)
                    if (value.trim() !== '') saveCustomNickname(value)
                  }}
                />
              </label>

              <button
                type="button"
                className="mt-4 min-h-control w-full rounded-control border border-primary bg-primary px-4 text-label font-bold text-on-deep transition-colors hover:bg-primary-deep"
                onClick={() => void room.createRoom(nickname)}
              >
                创建房间
              </button>

              <form
                className="mt-4 border-t border-line-soft pt-4"
                onSubmit={(event) => {
                  event.preventDefault()
                  void room.joinRoom(joinRoomId, nickname)
                }}
              >
                <div className="flex gap-2 max-phone:flex-col">
                  <input
                    id="room-id-input"
                    aria-label="房间 ID"
                    className="min-h-control min-w-0 flex-1 rounded-control border border-line bg-surface px-3 font-mono text-value text-ink"
                    type="text"
                    placeholder="输入房间 ID"
                    value={joinRoomId}
                    onChange={(event) => setJoinRoomId(event.target.value)}
                  />
                  <button
                    type="submit"
                    className="min-h-control shrink-0 rounded-control border border-line bg-primary-soft px-4 text-label font-bold text-primary-deep transition-colors hover:bg-primary-soft-hover"
                  >
                    加入房间
                  </button>
                </div>
              </form>
            </section>
          </div>
        ) : (
          <div className="room-stack min-w-0">
            <RoomHeader
              session={room.session}
              memberCount={Math.max(1, members.length)}
              isHost={selfMember?.isHost ?? false}
              selfCliConnected={selfMember?.cliConnected ?? false}
              wsConnectionState={room.connectionState}
              onRenameSelf={room.renameSelf}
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
