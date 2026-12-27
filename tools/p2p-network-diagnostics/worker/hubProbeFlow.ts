import { normalizePairKey } from '../shared/protocol.ts'
import type { Candidate, CliToServerMessage } from '../shared/protocol.ts'
import { randomHex } from './hubHelpers.ts'
import { mergeEndpointReport, rowToCandidate } from './hubQueries.ts'
import type { CandidateRow, MemberRow, ProbePathRow, RoomRow } from './hubQueries.ts'
import type { DiagHubRuntime } from './hubRuntime.ts'
import { buildCompatiblePaths } from './scheduler.ts'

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
  // Only delete orphan candidate rows not referenced by reused or un-retested paths.
  const existingCands = rt.sql.exec<{ candidate_id: string }>(
    'SELECT candidate_id FROM candidates WHERE room_id = ? AND member_id = ?',
    room.room_id,
    memberId,
  ).toArray()
  for (const row of existingCands) {
    if (!referenced.has(row.candidate_id)) {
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

  const otherMembers = rt.sql.exec<MemberRow>(
    "SELECT * FROM members WHERE room_id = ? AND status = 'active' AND cli_connected = 1 AND member_id != ?",
    room.room_id,
    memberId,
  ).toArray()
  const reusedSet = rt.loadReusedPeers(room.room_id, memberId)
  const candidateMap = rt.loadCandidateMap(room.room_id)

  for (const peer of otherMembers) {
    if (reusedSet.has(peer.member_id)) continue
    const peerCands = rt.sql.exec<CandidateRow>(
      'SELECT * FROM candidates WHERE room_id = ? AND member_id = ?',
      room.room_id,
      peer.member_id,
    ).toArray().map(rowToCandidate)
    if (peerCands.length === 0) continue

    const planned = buildCompatiblePaths(memberId, candidates, peer.member_id, peerCands)
    for (const item of planned) {
      const existing = rt.sql.exec<ProbePathRow>(
        'SELECT * FROM probe_paths WHERE room_id = ? AND path_key = ?',
        room.room_id,
        item.pathKey,
      ).toArray()[0]
      if (existing && (existing.state === 'queued' || existing.state === 'running' || existing.generation >= generation)) {
        continue
      }
      rt.sql.exec(
        "INSERT OR REPLACE INTO probe_paths (room_id, path_key, pair_key, member_a, member_b, candidate_a_id, candidate_b_id, generation, session_id, state, phase, queued_at, started_at, finished_at, a_to_b_report_json, b_to_a_report_json, error_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, NULL, NULL, NULL, NULL, NULL)",
        room.room_id,
        item.pathKey,
        item.pairKey,
        item.memberA,
        item.memberB,
        item.candidateAId,
        item.candidateBId,
        generation,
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
): void {
  const room = rt.getRoom(roomId)
  if (!room) return
  const activeMembers = rt.sql.exec<MemberRow>(
    "SELECT * FROM members WHERE room_id = ? AND status = 'active'",
    roomId,
  ).toArray()
  const targetIds = targetMemberId
    ? activeMembers.filter((m) => m.member_id === targetMemberId || m.member_id === initiatorId).map((m) => m.member_id)
    : activeMembers.map((m) => m.member_id)

  for (const id of targetIds) {
    rt.saveReusedPeers(roomId, id, new Set<string>())
  }

  const existingPaths = targetMemberId
    ? rt.sql.exec<ProbePathRow>(
      'SELECT * FROM probe_paths WHERE room_id = ? AND pair_key = ?',
      roomId,
      normalizePairKey(initiatorId, targetMemberId),
    ).toArray()
    : rt.sql.exec<ProbePathRow>('SELECT * FROM probe_paths WHERE room_id = ?', roomId).toArray()

  const maxGen = existingPaths.reduce((acc, row) => Math.max(acc, row.generation), 0)
  const maxCandGen = Number(
    rt.sql.exec<{ g: number | null }>('SELECT MAX(generation) AS g FROM candidates WHERE room_id = ?', roomId).toArray()[0]?.g ?? 0,
  )
  const nextGen = Math.max(1, maxGen + 1, maxCandGen + 1)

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

  for (const member of activeMembers) {
    if (member.cli_connected === 1 && targetIds.includes(member.member_id)) {
      rt.sendToCli(roomId, member.member_id, {
        type: 'refresh_candidates',
        generation: nextGen,
        reason: 'manual-retest',
        targetMemberIds: targetIds.filter((id) => id !== member.member_id),
      })
    }
  }
  rt.touchRoom(roomId)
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
