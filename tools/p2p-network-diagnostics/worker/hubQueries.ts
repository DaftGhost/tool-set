import { computeLossRate, createEmptyDirectionMetrics } from '../shared/metrics.ts'
import type {
  Candidate,
  DirectionMetrics,
  EndpointPathReport,
  MemberSnapshot,
  PairSnapshot,
  PathState,
  ProbePathSnapshot,
  ProbePhase,
  RoomMetaSnapshot,
  RoomSnapshot,
} from '../shared/protocol.ts'
import type { SqlStorageLike } from './hubHelpers.ts'

export interface PendingPairRow {
  room_id: string
  pair_key: string
  member_a: string
  member_b: string
  required_generation: number
  created_at: number
}

export interface RoomRow {
  room_id: string
  max_members: number
  max_concurrency_per_device: number
  status: string
  created_at: number
  updated_at: number
  last_active_at: number
  expires_at: number
}

export interface MemberRow {
  room_id: string
  member_id: string
  display_name: string
  display_name_norm?: string
  custom_name?: number
  avatar_color_index: number
  device_name: string | null
  device_name_norm: string | null
  status: 'active' | 'left'
  reused_peer_ids_json?: string | null
  web_token_hash: string
  cli_token_hash: string
  cli_connected: number
  cli_version: string | null
  last_cli_seen_at: number | null
  joined_at: number
  left_at: number | null
  purge_at: number | null
}

export interface CandidateRow {
  room_id: string
  candidate_id: string
  member_id: string
  generation: number
  ip: string
  port: number
  family: 4 | 6
  kind: Candidate['kind']
  network_label: string
  interface_name: string | null
  source_ip: string | null
  created_at: number
}

export interface ProbePathRow {
  room_id: string
  path_key: string
  pair_key: string
  member_a: string
  member_b: string
  candidate_a_id: string
  candidate_b_id: string
  generation: number
  session_id: string
  state: PathState
  phase: ProbePhase | null
  queued_at: number | null
  started_at: number | null
  finished_at: number | null
  a_to_b_report_json: string | null
  b_to_a_report_json: string | null
  member_a_reported: number
  member_b_reported: number
  member_a_done: number
  member_b_done: number
  error_reason: string | null
}

export function ensureDiagSchema(sql: SqlStorageLike): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      max_members INTEGER NOT NULL DEFAULT 8,
      max_concurrency_per_device INTEGER NOT NULL DEFAULT 2,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS members (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      display_name_norm TEXT NOT NULL DEFAULT '',
      custom_name INTEGER NOT NULL DEFAULT 0,
      avatar_color_index INTEGER NOT NULL DEFAULT 0,
      device_name TEXT,
      device_name_norm TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      reused_peer_ids_json TEXT,
      web_token_hash TEXT NOT NULL,
      cli_token_hash TEXT NOT NULL,
      cli_connected INTEGER NOT NULL DEFAULT 0,
      cli_version TEXT,
      last_cli_seen_at INTEGER,
      joined_at INTEGER NOT NULL,
      left_at INTEGER,
      purge_at INTEGER,
      PRIMARY KEY (room_id, member_id)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS candidates (
      room_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      ip TEXT NOT NULL,
      port INTEGER NOT NULL,
      family INTEGER NOT NULL,
      kind TEXT NOT NULL,
      network_label TEXT NOT NULL,
      interface_name TEXT,
      source_ip TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, candidate_id)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS probe_paths (
      room_id TEXT NOT NULL,
      path_key TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      member_a TEXT NOT NULL,
      member_b TEXT NOT NULL,
      candidate_a_id TEXT NOT NULL,
      candidate_b_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      phase TEXT,
      queued_at INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      a_to_b_report_json TEXT,
      b_to_a_report_json TEXT,
      member_a_reported INTEGER NOT NULL DEFAULT 0,
      member_b_reported INTEGER NOT NULL DEFAULT 0,
      member_a_done INTEGER NOT NULL DEFAULT 0,
      member_b_done INTEGER NOT NULL DEFAULT 0,
      error_reason TEXT,
      PRIMARY KEY (room_id, path_key)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS pending_pairs (
      room_id TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      member_a TEXT NOT NULL,
      member_b TEXT NOT NULL,
      required_generation INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, pair_key)
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS rate_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip_hash TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
  sql.exec('CREATE INDEX IF NOT EXISTS idx_members_rejoin ON members(room_id, status, device_name_norm, purge_at)')
  sql.exec('CREATE INDEX IF NOT EXISTS idx_probe_paths_pair ON probe_paths(room_id, pair_key)')
  sql.exec('CREATE INDEX IF NOT EXISTS idx_probe_paths_state ON probe_paths(room_id, state)')
  sql.exec('CREATE INDEX IF NOT EXISTS idx_candidates_member ON candidates(room_id, member_id)')
  sql.exec('CREATE INDEX IF NOT EXISTS idx_pending_pairs_members ON pending_pairs(room_id, member_a, member_b)')
  sql.exec('CREATE INDEX IF NOT EXISTS idx_members_cli_token ON members(cli_token_hash)')
  // Forward-compatible migration for existing local Durable Object SQLite state.
  for (const alter of [
    "ALTER TABLE members ADD COLUMN display_name_norm TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE members ADD COLUMN custom_name INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE rooms DROP COLUMN host_member_id',
  ]) {
    try {
      sql.exec(alter)
    } catch {
      // Column already exists.
    }
  }
}

export function rowToCandidate(row: CandidateRow): Candidate {
  return {
    candidateId: row.candidate_id,
    memberId: row.member_id,
    generation: row.generation,
    ip: row.ip,
    port: row.port,
    family: row.family,
    kind: row.kind,
    networkLabel: row.network_label,
    interfaceName: row.interface_name,
    sourceIp: row.source_ip,
  }
}

export function rowToMemberSnapshot(row: MemberRow): MemberSnapshot {
  return {
    memberId: row.member_id,
    displayName: row.display_name,
    avatarColorIndex: row.avatar_color_index,
    deviceName: row.device_name,
    cliConnected: row.cli_connected === 1,
    cliVersion: row.cli_version,
    lastCliSeenAt: row.last_cli_seen_at,
    joinedAt: row.joined_at,
  }
}

export function parseDirectionJson(raw: string | null): DirectionMetrics | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as DirectionMetrics
  } catch {
    return null
  }
}

export function rowToPathSnapshot(row: ProbePathRow, candidateMap: Map<string, Candidate>): ProbePathSnapshot {
  return {
    pathKey: row.path_key,
    pairKey: row.pair_key,
    memberA: row.member_a,
    memberB: row.member_b,
    candidateA: candidateMap.get(row.candidate_a_id) ?? null,
    candidateB: candidateMap.get(row.candidate_b_id) ?? null,
    candidateAId: row.candidate_a_id,
    candidateBId: row.candidate_b_id,
    generation: row.generation,
    sessionId: row.session_id,
    state: row.state,
    phase: row.phase,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    aToB: parseDirectionJson(row.a_to_b_report_json),
    bToA: parseDirectionJson(row.b_to_a_report_json),
    errorReason: row.error_reason,
  }
}

/**
 * Merges a single endpoint's report into the two symmetric DirectionMetrics objects.
 * For reporter === memberA:
 *   - outbound -> aToB (sentCount, rttP50Ms)
 *   - inbound  -> bToA (receivedCount, jitter*)
 * For reporter === memberB:
 *   - outbound -> bToA (sentCount, rttP50Ms)
 *   - inbound  -> aToB (receivedCount, jitter*)
 */
export function mergeEndpointReport(
  row: ProbePathRow,
  reporterMemberId: string,
  report: EndpointPathReport,
  nextMemberAReported: boolean,
  nextMemberBReported: boolean,
): { aToB: DirectionMetrics; bToA: DirectionMetrics } {
  const aToB = parseDirectionJson(row.a_to_b_report_json) ?? createEmptyDirectionMetrics()
  const bToA = parseDirectionJson(row.b_to_a_report_json) ?? createEmptyDirectionMetrics()
  const isMemberA = reporterMemberId === row.member_a
  const outbound = isMemberA ? aToB : bToA
  const inbound = isMemberA ? bToA : aToB

  outbound.sentCount = report.outboundSentCount
  outbound.rttP50Ms = report.outboundRttP50Ms

  inbound.receivedCount = report.inboundReceivedCount
  inbound.jitterAvgMs = report.inboundJitterAvgMs
  inbound.jitterP95Ms = report.inboundJitterP95Ms
  inbound.jitterPeakMs = report.inboundJitterPeakMs
  inbound.jitterSampleCount = report.inboundJitterSampleCount

  // Only compute lossRate when BOTH sender and receiver have explicitly reported.
  if (nextMemberAReported && nextMemberBReported) {
    aToB.lossRate = computeLossRate(aToB.sentCount, aToB.receivedCount)
    bToA.lossRate = computeLossRate(bToA.sentCount, bToA.receivedCount)
  }

  return { aToB, bToA }
}

export function buildRoomSnapshot(
  sql: SqlStorageLike,
  room: RoomRow,
  selfMemberId: string,
): RoomSnapshot {
  const membersRows = sql.exec<MemberRow>(
    "SELECT * FROM members WHERE room_id = ? AND status = 'active' ORDER BY joined_at ASC",
    room.room_id,
  ).toArray()
  const activeIds = new Set(membersRows.map((member) => member.member_id))

  const candidateRows = sql.exec<CandidateRow>(
    'SELECT * FROM candidates WHERE room_id = ?',
    room.room_id,
  ).toArray()
  const candidateMap = new Map<string, Candidate>()
  for (const row of candidateRows) {
    candidateMap.set(row.candidate_id, rowToCandidate(row))
  }

  const pathRows = sql.exec<ProbePathRow>(
    'SELECT * FROM probe_paths WHERE room_id = ? ORDER BY pair_key ASC, path_key ASC',
    room.room_id,
  ).toArray()
  const pairMap = new Map<string, PairSnapshot>()
  for (const row of pathRows) {
    if (!activeIds.has(row.member_a) || !activeIds.has(row.member_b)) continue
    let pair = pairMap.get(row.pair_key)
    if (!pair) {
      pair = { pairKey: row.pair_key, memberA: row.member_a, memberB: row.member_b, paths: [] }
      pairMap.set(row.pair_key, pair)
    }
    pair.paths.push(rowToPathSnapshot(row, candidateMap))
  }

  const roomMeta: RoomMetaSnapshot = {
    roomId: room.room_id,
    maxMembers: room.max_members,
    maxConcurrencyPerDevice: room.max_concurrency_per_device,
    createdAt: room.created_at,
    updatedAt: room.updated_at,
    lastActiveAt: room.last_active_at,
    expiresAt: room.expires_at,
  }

  return {
    roomMeta,
    selfMemberId,
    members: membersRows.map(rowToMemberSnapshot),
    pairs: [...pairMap.values()],
  }
}
