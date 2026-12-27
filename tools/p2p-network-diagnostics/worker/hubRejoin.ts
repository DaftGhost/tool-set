import { normalizePairKey, orderedMembers } from '../shared/protocol.ts'
import { randomHex } from './hubHelpers.ts'
import { rowToCandidate } from './hubQueries.ts'
import type { CandidateRow, MemberRow, ProbePathRow, RoomRow } from './hubQueries.ts'
import type { DiagHubRuntime } from './hubRuntime.ts'

/**
 * Best-effort 30-second rejoin matcher using normalized deviceName (os.hostname()).
 * When a recently-left member matches, migrates its finished path summaries to the
 * new memberId and marks those peers as reused so automatic probing is skipped.
 */
export function tryReuseWithinGrace(
  rt: DiagHubRuntime,
  room: RoomRow,
  member: MemberRow,
  normalizedDevice: string,
): number {
  const now = rt.now()
  const prior = rt.sql.exec<MemberRow>(
    "SELECT * FROM members WHERE room_id = ? AND status = 'left' AND device_name_norm = ? AND purge_at > ? ORDER BY left_at DESC LIMIT 1",
    room.room_id,
    normalizedDevice,
    now,
  ).toArray()[0]
  if (!prior) return 0

  const activePeers = new Set(
    rt.sql.exec<{ member_id: string }>(
      "SELECT member_id FROM members WHERE room_id = ? AND status = 'active' AND member_id != ?",
      room.room_id,
      member.member_id,
    ).toArray().map((row) => row.member_id),
  )

  const oldPaths = rt.sql.exec<ProbePathRow>(
    "SELECT * FROM probe_paths WHERE room_id = ? AND (member_a = ? OR member_b = ?) AND state IN ('reachable', 'unreachable', 'timeout')",
    room.room_id,
    prior.member_id,
    prior.member_id,
  ).toArray()

  const candidateMap = rt.loadCandidateMap(room.room_id)
  const oldCandidates = rt.sql.exec<CandidateRow>(
    'SELECT * FROM candidates WHERE room_id = ? AND member_id = ?',
    room.room_id,
    prior.member_id,
  ).toArray()
  const candRemap = new Map<string, string>()

  for (const oldCand of oldCandidates) {
    const prefix = `${prior.member_id}_`
    const suffix = oldCand.candidate_id.startsWith(prefix)
      ? oldCand.candidate_id.slice(prefix.length)
      : randomHex(4)
    const newCandId = `${member.member_id}_reused_${suffix || randomHex(4)}`
    candRemap.set(oldCand.candidate_id, newCandId)
    rt.sql.exec(
      'INSERT OR REPLACE INTO candidates (room_id, candidate_id, member_id, generation, ip, port, family, kind, network_label, interface_name, source_ip, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)',
      room.room_id,
      newCandId,
      member.member_id,
      oldCand.ip,
      oldCand.port,
      oldCand.family,
      oldCand.kind,
      oldCand.network_label,
      oldCand.interface_name,
      oldCand.source_ip,
      oldCand.created_at,
    )
    candidateMap.set(newCandId, {
      ...rowToCandidate(oldCand),
      candidateId: newCandId,
      memberId: member.member_id,
      generation: 0,
    })
  }

  const reusedPeers = new Set<string>()
  let reusedPathCount = 0
  for (const oldPath of oldPaths) {
    const isOldA = oldPath.member_a === prior.member_id
    const peerId = isOldA ? oldPath.member_b : oldPath.member_a
    if (!activePeers.has(peerId)) continue

    const myOldCandId = isOldA ? oldPath.candidate_a_id : oldPath.candidate_b_id
    const peerCandId = isOldA ? oldPath.candidate_b_id : oldPath.candidate_a_id
    const myNewCandId = candRemap.get(myOldCandId) ?? myOldCandId
    const [memberA, memberB] = orderedMembers(member.member_id, peerId)
    const newIsMemberA = memberA === member.member_id
    const candAId = newIsMemberA ? myNewCandId : peerCandId
    const candBId = newIsMemberA ? peerCandId : myNewCandId
    const pairKey = normalizePairKey(memberA, memberB)
    const pathKey = `${memberA}:${candAId}|${memberB}:${candBId}`
    const aToB = newIsMemberA === isOldA ? oldPath.a_to_b_report_json : oldPath.b_to_a_report_json
    const bToA = newIsMemberA === isOldA ? oldPath.b_to_a_report_json : oldPath.a_to_b_report_json

    rt.sql.exec(
      'INSERT OR REPLACE INTO probe_paths (room_id, path_key, pair_key, member_a, member_b, candidate_a_id, candidate_b_id, generation, session_id, state, phase, queued_at, started_at, finished_at, a_to_b_report_json, b_to_a_report_json, member_a_reported, member_b_reported, member_a_done, member_b_done, error_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)',
      room.room_id,
      pathKey,
      pairKey,
      memberA,
      memberB,
      candAId,
      candBId,
      oldPath.generation,
      oldPath.session_id,
      oldPath.state,
      oldPath.queued_at,
      oldPath.started_at,
      oldPath.finished_at,
      aToB,
      bToA,
      newIsMemberA === isOldA ? oldPath.member_a_reported : oldPath.member_b_reported,
      newIsMemberA === isOldA ? oldPath.member_b_reported : oldPath.member_a_reported,
      oldPath.error_reason,
    )
    reusedPeers.add(peerId)
    reusedPathCount += 1
    rt.broadcastPathRow(room.room_id, pathKey, candidateMap)
  }

  rt.sql.exec('DELETE FROM probe_paths WHERE room_id = ? AND (member_a = ? OR member_b = ?)', room.room_id, prior.member_id, prior.member_id)
  rt.sql.exec('DELETE FROM candidates WHERE room_id = ? AND member_id = ?', room.room_id, prior.member_id)
  rt.sql.exec('DELETE FROM members WHERE room_id = ? AND member_id = ?', room.room_id, prior.member_id)

  if (reusedPeers.size > 0) {
    rt.saveReusedPeers(room.room_id, member.member_id, reusedPeers)
  }
  return reusedPathCount
}
