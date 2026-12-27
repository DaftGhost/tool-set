import { normalizePairKey, orderedMembers } from '../shared/protocol.ts'
import type { Candidate, CliToServerMessage } from '../shared/protocol.ts'
import { randomHex } from './hubHelpers.ts'
import { mergeEndpointReport, rowToCandidate } from './hubQueries.ts'
import type { CandidateRow, PendingPairRow, ProbePathRow, RoomRow } from './hubQueries.ts'
import type { DiagHubRuntime } from './hubRuntime.ts'
import { buildCompatiblePaths } from './scheduler.ts'

export type RetestResult =
  | { ok: true }
  | { ok: false; status: number; error: string; message: string }

export function nextRoomGeneration(rt: DiagHubRuntime, roomId: string): number {
  const pathGen = Number(
    rt.sql.exec<{ g: number | null }>('SELECT MAX(generation) AS g FROM probe_paths WHERE room_id = ?', roomId).toArray()[0]?.g ?? 0,
  )
  const candGen = Number(
    rt.sql.exec<{ g: number | null }>('SELECT MAX(generation) AS g FROM candidates WHERE room_id = ?', roomId).toArray()[0]?.g ?? 0,
  )
  const pendingGen = Number(
    rt.sql.exec<{ g: number | null }>('SELECT MAX(required_generation) AS g FROM pending_pairs WHERE room_id = ?', roomId).toArray()[0]?.g ?? 0,
  )
  return Math.max(1, pathGen + 1, candGen + 1, pendingGen + 1)
}

function loadActiveCandidatesForMember(
  rt: DiagHubRuntime,
  roomId: string,
  memberId: string,
  minGeneration = 1,
): Candidate[] {
  const maxRow = rt.sql.exec<{ max_gen: number | null }>(
    'SELECT MAX(generation) AS max_gen FROM candidates WHERE room_id = ? AND member_id = ? AND generation >= ?',
    roomId,
    memberId,
    minGeneration,
  ).toArray()[0]
  if (maxRow?.max_gen === null || maxRow?.max_gen === undefined) return []
  return rt.sql.exec<CandidateRow>(
    'SELECT * FROM candidates WHERE room_id = ? AND member_id = ? AND generation = ?',
    roomId,
    memberId,
    Number(maxRow.max_gen),
  ).toArray().map(rowToCandidate)
}

export function schedulePendingPairsAndRefresh(
  rt: DiagHubRuntime,
  roomId: string,
  pairs: ReadonlyArray<readonly [string, string]>,
  reason: 'member-joined' | 'manual-retest',
  extraRefreshMembers: readonly string[] = [],
): number {
  const gen = nextRoomGeneration(rt, roomId)
  const now = rt.now()
  const peersByMember = new Map<string, Set<string>>()

  for (const [idA, idB] of pairs) {
    if (idA === idB) continue
    const [memberA, memberB] = orderedMembers(idA, idB)
    const pairKey = normalizePairKey(memberA, memberB)
    rt.sql.exec(
      'INSERT OR REPLACE INTO pending_pairs (room_id, pair_key, member_a, member_b, required_generation, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      roomId,
      pairKey,
      memberA,
      memberB,
      gen,
      now,
    )
    if (!peersByMember.has(memberA)) peersByMember.set(memberA, new Set())
    if (!peersByMember.has(memberB)) peersByMember.set(memberB, new Set())
    peersByMember.get(memberA)!.add(memberB)
    peersByMember.get(memberB)!.add(memberA)
  }

  for (const id of extraRefreshMembers) {
    if (!peersByMember.has(id)) peersByMember.set(id, new Set())
  }

  for (const [memberId, peerSet] of peersByMember.entries()) {
    const member = rt.getActiveMember(roomId, memberId)
    if (!member || member.cli_connected !== 1) continue
    rt.sendToCli(roomId, memberId, {
      type: 'refresh_candidates',
      generation: gen,
      reason,
      targetMemberIds: [...peerSet],
    })
  }
  return gen
}

export function applyCandidatesUpdate(
  rt: DiagHubRuntime,
  room: RoomRow,
  memberId: string,
  generation: number,
  candidates: readonly Candidate[],
): void {
  const now = rt.now()
  const referenced = new Set<string>()
  const activePathRefs = rt.sql.exec<{ candidate_a_id: string; candidate_b_id: string }>(
    'SELECT candidate_a_id, candidate_b_id FROM probe_paths WHERE room_id = ?',
    room.room_id,
  ).toArray()
  for (const ref of activePathRefs) {
    referenced.add(ref.candidate_a_id)
    referenced.add(ref.candidate_b_id)
  }
  const existingCands = rt.sql.exec<{ candidate_id: string; generation: number }>(
    'SELECT candidate_id, generation FROM candidates WHERE room_id = ? AND member_id = ?',
    room.room_id,
    memberId,
  ).toArray()
  for (const row of existingCands) {
    if (!referenced.has(row.candidate_id) && row.generation < generation) {
      rt.sql.exec('DELETE FROM candidates WHERE room_id = ? AND candidate_id = ?', room.room_id, row.candidate_id)
    }
  }
  for (const cand of candidates) {
    rt.sql.exec(
      'INSERT OR REPLACE INTO candidates (room_id, candidate_id, member_id, generation, ip, port, family, kind, network_label, interface_name, source_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      room.room_id,
      cand.candidateId,
      memberId,
      generation,
      cand.ip,
      cand.port,
      cand.family,
      cand.kind,
      cand.networkLabel,
      cand.interfaceName ?? null,
      cand.sourceIp ?? null,
      now,
    )
  }

  const pendingRows = rt.sql.exec<PendingPairRow>(
    'SELECT * FROM pending_pairs WHERE room_id = ? AND (member_a = ? OR member_b = ?)',
    room.room_id,
    memberId,
    memberId,
  ).toArray()
  if (pendingRows.length === 0) return

  const candidateMap = rt.loadCandidateMap(room.room_id)
  for (const pending of pendingRows) {
    const peerId = pending.member_a === memberId ? pending.member_b : pending.member_a
    const peer = rt.getActiveMember(room.room_id, peerId)
    if (!peer || peer.cli_connected !== 1) {
      rt.sql.exec('DELETE FROM pending_pairs WHERE room_id = ? AND pair_key = ?', room.room_id, pending.pair_key)
      continue
    }
    const myCands = loadActiveCandidatesForMember(rt, room.room_id, memberId, pending.required_generation)
    const peerCands = loadActiveCandidatesForMember(rt, room.room_id, peerId, pending.required_generation)
    if (myCands.length === 0 || peerCands.length === 0) continue

    rt.sql.exec('DELETE FROM pending_pairs WHERE room_id = ? AND pair_key = ?', room.room_id, pending.pair_key)
    const pathGen = Math.max(generation, pending.required_generation)
    const planned = buildCompatiblePaths(memberId, myCands, peerId, peerCands)
    for (const item of planned) {
      rt.sql.exec(
        "INSERT OR REPLACE INTO probe_paths (room_id, path_key, pair_key, member_a, member_b, candidate_a_id, candidate_b_id, generation, session_id, state, phase, queued_at, started_at, finished_at, a_to_b_report_json, b_to_a_report_json, error_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, NULL, NULL, NULL, NULL, NULL)",
        room.room_id,
        item.pathKey,
        item.pairKey,
        item.memberA,
        item.memberB,
        item.candidateAId,
        item.candidateBId,
        pathGen,
        randomHex(8),
        now,
      )
      rt.broadcastPathRow(room.room_id, item.pathKey, candidateMap)
    }
  }
}

export function applyPathResult(
  rt: DiagHubRuntime,
  roomId: string,
  reporterMemberId: string,
  message: Extract<CliToServerMessage, { type: 'path_result' }>,
): void {
  const row = rt.sql.exec<ProbePathRow>(
    'SELECT * FROM probe_paths WHERE room_id = ? AND path_key = ?',
    roomId,
    message.pathKey,
  ).toArray()[0]
  if (!row || row.session_id !== message.sessionId || row.generation !== message.generation) return
  if (reporterMemberId !== row.member_a && reporterMemberId !== row.member_b) return

  const now = rt.now()
  const isMemberA = reporterMemberId === row.member_a
  const nextAReported = isMemberA ? Boolean(message.report) || row.member_a_reported === 1 : row.member_a_reported === 1
  const nextBReported = !isMemberA ? Boolean(message.report) || row.member_b_reported === 1 : row.member_b_reported === 1
  const nextADone = isMemberA ? true : row.member_a_done === 1
  const nextBDone = !isMemberA ? true : row.member_b_done === 1

  let aToBJson = row.a_to_b_report_json
  let bToAJson = row.b_to_a_report_json
  if (message.report) {
    const merged = mergeEndpointReport(row, reporterMemberId, message.report, nextAReported, nextBReported)
    aToBJson = JSON.stringify(merged.aToB)
    bToAJson = JSON.stringify(merged.bToA)
  }

  // Keep state as 'running' until BOTH endpoints finish (or hard timeout) so concurrency limit 2
  // stays enforced on the peer, while still broadcasting partial results immediately to web.
  const bothDone = nextADone && nextBDone
  const hasReachable = message.outcome === 'reachable' || row.a_to_b_report_json !== null || row.b_to_a_report_json !== null || Boolean(message.report)
  const nextState = bothDone
    ? (message.outcome === 'reachable' || (hasReachable && row.state !== 'timeout' && message.outcome !== 'error') ? 'reachable' : message.outcome)
    : 'running'
  const nextErrorReason = nextState === 'reachable' ? null : (message.errorReason ?? row.error_reason)

  rt.sql.exec(
    'UPDATE probe_paths SET state = ?, phase = ?, finished_at = ?, a_to_b_report_json = ?, b_to_a_report_json = ?, member_a_reported = ?, member_b_reported = ?, member_a_done = ?, member_b_done = ?, error_reason = ? WHERE room_id = ? AND path_key = ?',
    nextState,
    bothDone ? null : row.phase,
    bothDone ? now : row.finished_at,
    aToBJson,
    bToAJson,
    nextAReported ? 1 : 0,
    nextBReported ? 1 : 0,
    nextADone ? 1 : 0,
    nextBDone ? 1 : 0,
    nextErrorReason,
    roomId,
    row.path_key,
  )
  rt.broadcastPathRow(roomId, row.path_key)
}

export function triggerRetest(
  rt: DiagHubRuntime,
  roomId: string,
  initiatorId: string,
  targetMemberId?: string,
): RetestResult {
  const room = rt.getRoom(roomId)
  if (!room) return { ok: false, status: 404, error: 'ROOM_NOT_FOUND', message: '房间不存在。' }
  const initiator = rt.getActiveMember(roomId, initiatorId)
  if (!initiator) return { ok: false, status: 404, error: 'MEMBER_NOT_FOUND', message: '成员不存在。' }

  if (!targetMemberId) {
    if (initiator.cli_connected !== 1) {
      return { ok: false, status: 409, error: 'CLI_OFFLINE', message: '当前探测端未连接，无法重新探测。' }
    }
    rt.saveReusedPeers(roomId, initiatorId, new Set<string>())
    const existingPaths = rt.sql.exec<ProbePathRow>(
      'SELECT * FROM probe_paths WHERE room_id = ? AND (member_a = ? OR member_b = ?)',
      roomId,
      initiatorId,
      initiatorId,
    ).toArray()
    for (const row of existingPaths) {
      if (row.state === 'running') {
        rt.sendToCli(roomId, row.member_a, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason: 'manual-retest' })
        rt.sendToCli(roomId, row.member_b, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason: 'manual-retest' })
      }
      rt.sql.exec('DELETE FROM probe_paths WHERE room_id = ? AND path_key = ?', roomId, row.path_key)
    }
    const clearedPairs = new Set(existingPaths.map((row) => row.pair_key))
    for (const pairKey of clearedPairs) {
      rt.broadcastWeb(roomId, { type: 'pair_reset', pairKey, paths: [] })
    }
    const otherOnlinePeerIds = rt.sql.exec<{ member_id: string }>(
      "SELECT member_id FROM members WHERE room_id = ? AND status = 'active' AND cli_connected = 1 AND member_id != ?",
      roomId,
      initiatorId,
    ).toArray().map((row) => row.member_id)
    schedulePendingPairsAndRefresh(
      rt,
      roomId,
      otherOnlinePeerIds.map((peerId) => [initiatorId, peerId] as const),
      'manual-retest',
      [initiatorId],
    )
    rt.touchRoom(roomId)
    return { ok: true }
  }

  if (targetMemberId === initiatorId) {
    return { ok: false, status: 400, error: 'INVALID_TARGET', message: '不能重测自己。' }
  }
  const target = rt.getActiveMember(roomId, targetMemberId)
  if (!target) return { ok: false, status: 404, error: 'MEMBER_NOT_FOUND', message: '对端成员不存在。' }
  if (initiator.cli_connected !== 1 || target.cli_connected !== 1) {
    return { ok: false, status: 409, error: 'CLI_OFFLINE', message: '双方探测端均在线时才能重测此配对。' }
  }

  const myReused = rt.loadReusedPeers(roomId, initiatorId)
  if (myReused.delete(targetMemberId)) rt.saveReusedPeers(roomId, initiatorId, myReused)
  const peerReused = rt.loadReusedPeers(roomId, targetMemberId)
  if (peerReused.delete(initiatorId)) rt.saveReusedPeers(roomId, targetMemberId, peerReused)

  const pairKey = normalizePairKey(initiatorId, targetMemberId)
  const existingPaths = rt.sql.exec<ProbePathRow>(
    'SELECT * FROM probe_paths WHERE room_id = ? AND pair_key = ?',
    roomId,
    pairKey,
  ).toArray()
  for (const row of existingPaths) {
    if (row.state === 'running') {
      rt.sendToCli(roomId, row.member_a, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason: 'manual-retest' })
      rt.sendToCli(roomId, row.member_b, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason: 'manual-retest' })
    }
    rt.sql.exec('DELETE FROM probe_paths WHERE room_id = ? AND path_key = ?', roomId, row.path_key)
  }
  rt.broadcastWeb(roomId, { type: 'pair_reset', pairKey, paths: [] })
  schedulePendingPairsAndRefresh(rt, roomId, [[initiatorId, targetMemberId]], 'manual-retest')
  rt.touchRoom(roomId)
  return { ok: true }
}

export function markCliOffline(rt: DiagHubRuntime, roomId: string, memberId: string, reason: string): void {
  const member = rt.getActiveMember(roomId, memberId)
  if (!member) return
  const now = rt.now()
  rt.sql.exec(
    'UPDATE members SET cli_connected = 0, last_cli_seen_at = ? WHERE room_id = ? AND member_id = ?',
    now,
    roomId,
    memberId,
  )
  rt.clearPendingPairsForMember(roomId, memberId)
  rt.cancelActivePathsForMember(roomId, memberId, reason)
  rt.broadcastWeb(roomId, {
    type: 'member_cli_status',
    memberId,
    cliConnected: false,
    lastCliSeenAt: now,
    deviceName: member.device_name,
  })
  rt.pumpQueue(roomId)
}
