import {
  PATH_HARD_TIMEOUT_MS,
  RATE_EVENT_RETENTION_MS,
} from '../shared/constants.ts'
import { DEFAULT_PROBE_CONFIG } from '../shared/protocol.ts'
import type {
  Candidate,
  RoomCloseReason,
  ServerToCliMessage,
  ServerToWebMessage,
} from '../shared/protocol.ts'
import { randomHex } from './hubHelpers.ts'
import type { HubStateLike, HubWebSocketLike, SqlStorageLike } from './hubHelpers.ts'
import { rowToCandidate, rowToPathSnapshot } from './hubQueries.ts'
import type { CandidateRow, MemberRow, ProbePathRow, RoomRow } from './hubQueries.ts'
import { selectNextPathsToRun } from './scheduler.ts'

export class DiagHubRuntime {
  readonly ctx: HubStateLike
  readonly now: () => number
  readonly maxRooms: number
  readonly maxMembers: number
  readonly maxConcurrency: number
  readonly maxTtlMs: number
  readonly emptyTtlMs: number
  readonly rejoinGraceMs: number
  readonly reusedPeersByMember = new Map<string, Set<string>>()

  constructor(options: {
    ctx: HubStateLike
    now: () => number
    maxRooms: number
    maxMembers: number
    maxConcurrency: number
    maxTtlMs: number
    emptyTtlMs: number
    rejoinGraceMs: number
  }) {
    this.ctx = options.ctx
    this.now = options.now
    this.maxRooms = options.maxRooms
    this.maxMembers = options.maxMembers
    this.maxConcurrency = options.maxConcurrency
    this.maxTtlMs = options.maxTtlMs
    this.emptyTtlMs = options.emptyTtlMs
    this.rejoinGraceMs = options.rejoinGraceMs
  }

  get sql(): SqlStorageLike {
    return this.ctx.storage.sql
  }

  sendJson(ws: HubWebSocketLike, payload: ServerToWebMessage | ServerToCliMessage): void {
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      // Ignore sockets that are already closing.
    }
  }

  broadcastWeb(roomId: string, payload: ServerToWebMessage): void {
    for (const socket of this.ctx.getWebSockets(`${roomId}:web`)) {
      this.sendJson(socket, payload)
    }
  }

  sendToCli(roomId: string, memberId: string, payload: ServerToCliMessage): void {
    for (const socket of this.ctx.getWebSockets(`${roomId}:cli:${memberId}`)) {
      this.sendJson(socket, payload)
    }
  }

  closeMemberSockets(roomId: string, memberId: string, reason: string): void {
    for (const socket of this.ctx.getWebSockets(`${roomId}:${memberId}`)) {
      try {
        socket.close(1000, reason)
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  broadcastMemberCountToClis(roomId: string): void {
    const countRow = this.sql.exec<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM members WHERE room_id = ? AND status = 'active'",
      roomId,
    ).toArray()[0]
    const memberCount = Number(countRow?.cnt ?? 0)
    for (const socket of this.ctx.getWebSockets(`${roomId}:cli`)) {
      this.sendJson(socket, { type: 'room_member_count', memberCount })
    }
  }

  checkRateLimit(ipHash: string, kind: string, limit: { max: number; windowMs: number }): boolean {
    const now = this.now()
    this.sql.exec('DELETE FROM rate_events WHERE created_at < ?', now - RATE_EVENT_RETENTION_MS)
    const row = this.sql.exec<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM rate_events WHERE ip_hash = ? AND kind = ? AND created_at >= ?',
      ipHash,
      kind,
      now - limit.windowMs,
    ).toArray()[0]
    if (Number(row?.cnt ?? 0) >= limit.max) return false
    this.sql.exec('INSERT INTO rate_events (ip_hash, kind, created_at) VALUES (?, ?, ?)', ipHash, kind, now)
    return true
  }

  refreshRoomExpiry(roomId: string): number | null {
    const room = this.getRoom(roomId)
    if (!room) return null
    const hardCap = room.created_at + this.maxTtlMs
    const activeRow = this.sql.exec<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM members WHERE room_id = ? AND status = 'active'",
      roomId,
    ).toArray()[0]
    const nextExpires = Number(activeRow?.cnt ?? 0) === 0
      ? Math.min(hardCap, this.now() + this.emptyTtlMs)
      : hardCap
    this.sql.exec('UPDATE rooms SET expires_at = ? WHERE room_id = ?', nextExpires, roomId)
    return nextExpires
  }

  touchRoom(roomId: string): void {
    const now = this.now()
    this.sql.exec(
      'UPDATE rooms SET last_active_at = ?, updated_at = ? WHERE room_id = ?',
      now,
      now,
      roomId,
    )
    this.refreshRoomExpiry(roomId)
  }

  loadReusedPeers(roomId: string, memberId: string): Set<string> {
    const row = this.sql.exec<{ reused_peer_ids_json: string | null }>(
      'SELECT reused_peer_ids_json FROM members WHERE room_id = ? AND member_id = ?',
      roomId,
      memberId,
    ).toArray()[0]
    if (!row?.reused_peer_ids_json) return this.reusedPeersByMember.get(`${roomId}:${memberId}`) ?? new Set<string>()
    try {
      return new Set(JSON.parse(row.reused_peer_ids_json) as string[])
    } catch {
      return new Set<string>()
    }
  }

  saveReusedPeers(roomId: string, memberId: string, peers: ReadonlySet<string>): void {
    const copy = new Set(peers)
    this.reusedPeersByMember.set(`${roomId}:${memberId}`, copy)
    this.sql.exec(
      'UPDATE members SET reused_peer_ids_json = ? WHERE room_id = ? AND member_id = ?',
      copy.size > 0 ? JSON.stringify([...copy]) : null,
      roomId,
      memberId,
    )
  }

  getRoom(roomId: string): RoomRow | null {
    return this.sql.exec<RoomRow>('SELECT * FROM rooms WHERE room_id = ?', roomId).toArray()[0] ?? null
  }

  getActiveMember(roomId: string, memberId: string): MemberRow | null {
    return this.sql.exec<MemberRow>(
      "SELECT * FROM members WHERE room_id = ? AND member_id = ? AND status = 'active'",
      roomId,
      memberId,
    ).toArray()[0] ?? null
  }

  loadCandidateMap(roomId: string): Map<string, Candidate> {
    const rows = this.sql.exec<CandidateRow>('SELECT * FROM candidates WHERE room_id = ?', roomId).toArray()
    const map = new Map<string, Candidate>()
    for (const row of rows) map.set(row.candidate_id, rowToCandidate(row))
    return map
  }

  broadcastPathRow(roomId: string, pathKey: string, candidateMap?: Map<string, Candidate>): void {
    const row = this.sql.exec<ProbePathRow>(
      'SELECT * FROM probe_paths WHERE room_id = ? AND path_key = ?',
      roomId,
      pathKey,
    ).toArray()[0]
    if (!row) return
    this.broadcastWeb(roomId, {
      type: 'path_updated',
      pairKey: row.pair_key,
      path: rowToPathSnapshot(row, candidateMap ?? this.loadCandidateMap(roomId)),
    })
  }

  async scheduleNextAlarm(): Promise<void> {
    const times: number[] = []
    const minRoom = this.sql.exec<{ t: number | null }>('SELECT MIN(expires_at) AS t FROM rooms').toArray()[0]
    if (minRoom?.t) times.push(Number(minRoom.t))
    const minPurge = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(purge_at) AS t FROM members WHERE status = 'left' AND purge_at IS NOT NULL",
    ).toArray()[0]
    if (minPurge?.t) times.push(Number(minPurge.t))
    const minRunning = this.sql.exec<{ t: number | null }>(
      "SELECT MIN(started_at) AS t FROM probe_paths WHERE state = 'running' AND started_at IS NOT NULL",
    ).toArray()[0]
    if (minRunning?.t) times.push(Number(minRunning.t) + PATH_HARD_TIMEOUT_MS)

    if (times.length === 0) {
      await this.ctx.storage.deleteAlarm()
      return
    }
    await this.ctx.storage.setAlarm(Math.min(...times))
  }

  destroyRoom(roomId: string, reason: RoomCloseReason): void {
    for (const socket of this.ctx.getWebSockets(roomId)) {
      this.sendJson(socket, { type: 'room_closed', reason })
      try {
        socket.close(1000, reason)
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.sql.exec('DELETE FROM pending_pairs WHERE room_id = ?', roomId)
    this.sql.exec('DELETE FROM probe_paths WHERE room_id = ?', roomId)
    this.sql.exec('DELETE FROM candidates WHERE room_id = ?', roomId)
    this.sql.exec('DELETE FROM members WHERE room_id = ?', roomId)
    this.sql.exec('DELETE FROM rooms WHERE room_id = ?', roomId)
    for (const key of this.reusedPeersByMember.keys()) {
      if (key.startsWith(`${roomId}:`)) this.reusedPeersByMember.delete(key)
    }
  }

  clearPendingPairsForMember(roomId: string, memberId: string): void {
    this.sql.exec('DELETE FROM pending_pairs WHERE room_id = ? AND (member_a = ? OR member_b = ?)', roomId, memberId, memberId)
  }

  cancelActivePathsForMember(roomId: string, memberId: string, reason: string): void {
    const rows = this.sql.exec<ProbePathRow>(
      "SELECT * FROM probe_paths WHERE room_id = ? AND (member_a = ? OR member_b = ?) AND state IN ('queued', 'running')",
      roomId,
      memberId,
      memberId,
    ).toArray()
    const now = this.now()
    const candidateMap = this.loadCandidateMap(roomId)
    for (const row of rows) {
      this.sql.exec(
        "UPDATE probe_paths SET state = 'cancelled', phase = NULL, finished_at = ?, error_reason = ? WHERE room_id = ? AND path_key = ?",
        now,
        reason,
        roomId,
        row.path_key,
      )
      if (row.state === 'running') {
        this.sendToCli(roomId, row.member_a, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason })
        this.sendToCli(roomId, row.member_b, { type: 'probe_cancel', pathKey: row.path_key, sessionId: row.session_id, reason })
      }
      this.broadcastPathRow(roomId, row.path_key, candidateMap)
    }
  }

  pumpQueue(roomId: string): void {
    const room = this.getRoom(roomId)
    if (!room) return
    const onlineRows = this.sql.exec<{ member_id: string; display_name: string }>(
      "SELECT member_id, display_name FROM members WHERE room_id = ? AND status = 'active' AND cli_connected = 1",
      roomId,
    ).toArray()
    const onlineSet = new Set(onlineRows.map((row) => row.member_id))
    const displayMap = new Map(onlineRows.map((row) => [row.member_id, row.display_name]))
    const allPaths = this.sql.exec<ProbePathRow>('SELECT * FROM probe_paths WHERE room_id = ?', roomId).toArray()
    const toStart = selectNextPathsToRun(allPaths, onlineSet, room.max_concurrency_per_device)
    if (toStart.length === 0) return

    const candidateMap = this.loadCandidateMap(roomId)
    const now = this.now()
    for (const path of toStart) {
      const candA = candidateMap.get(path.candidate_a_id)
      const candB = candidateMap.get(path.candidate_b_id)
      if (!candA || !candB) continue
      const sessionId = randomHex(8)
      this.sql.exec(
        "UPDATE probe_paths SET state = 'running', phase = 'connectivity', session_id = ?, started_at = ? WHERE room_id = ? AND path_key = ?",
        sessionId,
        now,
        roomId,
        path.path_key,
      )
      this.sendToCli(roomId, path.member_a, {
        type: 'probe_assign',
        pathKey: path.path_key,
        sessionId,
        generation: path.generation,
        role: 'initiator',
        peerMemberId: path.member_b,
        peerDisplayName: displayMap.get(path.member_b) ?? path.member_b,
        localCandidateId: candA.candidateId,
        localCandidateLabel: `${candA.networkLabel} (${candA.ip}:${candA.port})`,
        remoteCandidate: candB,
        config: DEFAULT_PROBE_CONFIG,
      })
      this.sendToCli(roomId, path.member_b, {
        type: 'probe_assign',
        pathKey: path.path_key,
        sessionId,
        generation: path.generation,
        role: 'responder',
        peerMemberId: path.member_a,
        peerDisplayName: displayMap.get(path.member_a) ?? path.member_a,
        localCandidateId: candB.candidateId,
        localCandidateLabel: `${candB.networkLabel} (${candB.ip}:${candB.port})`,
        remoteCandidate: candA,
        config: DEFAULT_PROBE_CONFIG,
      })
      this.broadcastPathRow(roomId, path.path_key, candidateMap)
    }
  }

  async runAlarmMaintenance(): Promise<void> {
    const now = this.now()
    const expiredRooms = this.sql.exec<RoomRow>('SELECT * FROM rooms WHERE expires_at <= ?', now).toArray()
    for (const room of expiredRooms) {
      const activeRow = this.sql.exec<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM members WHERE room_id = ? AND status = 'active'",
        room.room_id,
      ).toArray()[0]
      this.destroyRoom(room.room_id, Number(activeRow?.cnt ?? 0) === 0 ? 'idle-timeout' : 'expired')
    }

    const expiredMembers = this.sql.exec<MemberRow>(
      "SELECT * FROM members WHERE status = 'left' AND purge_at IS NOT NULL AND purge_at <= ?",
      now,
    ).toArray()
    for (const member of expiredMembers) {
      this.sql.exec('DELETE FROM probe_paths WHERE room_id = ? AND (member_a = ? OR member_b = ?)', member.room_id, member.member_id, member.member_id)
      this.sql.exec('DELETE FROM candidates WHERE room_id = ? AND member_id = ?', member.room_id, member.member_id)
      this.sql.exec('DELETE FROM members WHERE room_id = ? AND member_id = ?', member.room_id, member.member_id)
    }

    const stuckPaths = this.sql.exec<ProbePathRow>(
      "SELECT * FROM probe_paths WHERE state = 'running' AND started_at IS NOT NULL AND started_at <= ?",
      now - PATH_HARD_TIMEOUT_MS,
    ).toArray()
    const touchedRooms = new Set<string>()
    for (const path of stuckPaths) {
      this.sql.exec(
        "UPDATE probe_paths SET state = 'timeout', phase = NULL, finished_at = ?, error_reason = 'hard-timeout' WHERE room_id = ? AND path_key = ?",
        now,
        path.room_id,
        path.path_key,
      )
      this.sendToCli(path.room_id, path.member_a, { type: 'probe_cancel', pathKey: path.path_key, sessionId: path.session_id, reason: 'hard-timeout' })
      this.sendToCli(path.room_id, path.member_b, { type: 'probe_cancel', pathKey: path.path_key, sessionId: path.session_id, reason: 'hard-timeout' })
      this.broadcastPathRow(path.room_id, path.path_key)
      touchedRooms.add(path.room_id)
    }
    for (const roomId of touchedRooms) this.pumpQueue(roomId)
    this.sql.exec('DELETE FROM rate_events WHERE created_at < ?', now - RATE_EVENT_RETENTION_MS)
    await this.scheduleNextAlarm()
  }
}
