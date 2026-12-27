import { STUN_SERVERS } from '../shared/constants.ts'
import { normalizeDeviceName } from '../shared/protocol.ts'
import type { CliToServerMessage } from '../shared/protocol.ts'
import { applyCandidatesUpdate, applyPathResult, markCliOffline, schedulePendingPairsAndRefresh, triggerRetest } from './hubProbeFlow.ts'
import type { MemberRow } from './hubQueries.ts'
import { tryReuseWithinGrace } from './hubRejoin.ts'
import type { DiagHubRuntime } from './hubRuntime.ts'

export function currentRoomGeneration(rt: DiagHubRuntime, roomId: string): number {
  const candRow = rt.sql.exec<{ g: number | null }>(
    'SELECT MAX(generation) AS g FROM candidates WHERE room_id = ?',
    roomId,
  ).toArray()[0]
  const pathRow = rt.sql.exec<{ g: number | null }>(
    'SELECT MAX(generation) AS g FROM probe_paths WHERE room_id = ?',
    roomId,
  ).toArray()[0]
  return Math.max(1, Number(candRow?.g ?? 0), Number(pathRow?.g ?? 0))
}

export function activeRoomMemberCount(rt: DiagHubRuntime, roomId: string): number {
  const row = rt.sql.exec<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM members WHERE room_id = ? AND status = 'active'",
    roomId,
  ).toArray()[0]
  return Number(row?.cnt ?? 0)
}

export function dispatchCliMessage(
  rt: DiagHubRuntime,
  roomId: string,
  memberId: string,
  message: CliToServerMessage,
): void {
  const room = rt.getRoom(roomId)
  const member = rt.getActiveMember(roomId, memberId)
  if (!room || !member) return
  const now = rt.now()
  rt.touchRoom(roomId)

  if (message.type === 'cli_hello') {
    const normalized = normalizeDeviceName(message.deviceName)
    rt.sql.exec(
      'UPDATE members SET device_name = ?, device_name_norm = ?, cli_version = ?, last_cli_seen_at = ? WHERE room_id = ? AND member_id = ?',
      message.deviceName,
      normalized,
      message.cliVersion,
      now,
      roomId,
      memberId,
    )
    const updated = rt.getActiveMember(roomId, memberId)!
    const reusedPaths = normalized ? tryReuseWithinGrace(rt, room, updated, normalized) : 0
    rt.broadcastWeb(roomId, {
      type: 'member_cli_status',
      memberId,
      cliConnected: true,
      lastCliSeenAt: now,
      deviceName: message.deviceName,
    })
    const gen = currentRoomGeneration(rt, roomId)
    rt.sendToCli(roomId, memberId, {
      type: 'welcome',
      roomId,
      memberId,
      displayName: member.display_name,
      maxConcurrencyPerDevice: room.max_concurrency_per_device,
      stunServers: STUN_SERVERS,
      reusedPairsCount: reusedPaths,
      currentGeneration: gen,
      memberCount: activeRoomMemberCount(rt, roomId),
    })
    const peers = rt.sql.exec<MemberRow>(
      "SELECT * FROM members WHERE room_id = ? AND status = 'active' AND cli_connected = 1 AND cli_version IS NOT NULL AND member_id != ?",
      roomId,
      memberId,
    ).toArray()
    const reusedSet = rt.loadReusedPeers(roomId, memberId)
    const uncachedPeers = peers.filter((peer) => !reusedSet.has(peer.member_id))
    if (uncachedPeers.length > 0) {
      schedulePendingPairsAndRefresh(
        rt,
        roomId,
        uncachedPeers.map((peer) => [memberId, peer.member_id] as const),
        'member-joined',
      )
    }
    return
  }
  if (message.type === 'candidates_update') {
    applyCandidatesUpdate(rt, room, memberId, message.generation, message.candidates)
    rt.pumpQueue(roomId)
    return
  }
  if (message.type === 'path_progress') {
    rt.sql.exec(
      "UPDATE probe_paths SET phase = ? WHERE room_id = ? AND path_key = ? AND session_id = ? AND generation = ? AND (member_a = ? OR member_b = ?) AND state = 'running'",
      message.phase,
      roomId,
      message.pathKey,
      message.sessionId,
      message.generation,
      memberId,
      memberId,
    )
    return
  }
  if (message.type === 'path_result') {
    applyPathResult(rt, roomId, memberId, message)
    rt.pumpQueue(roomId)
    return
  }
  if (message.type === 'retest_request') {
    triggerRetest(rt, roomId, memberId, message.targetMemberId)
    return
  }
  if (message.type === 'cli_graceful_disconnect') {
    markCliOffline(rt, roomId, memberId, message.reason)
  }
}
