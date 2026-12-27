import { CLI_ASSET_PREFIX, CLI_TARBALL_NAME, PROBE_INTERVAL_MAX_MS, PROBE_INTERVAL_MIN_MS, PROBE_PACKET_COUNT, PROBE_PACKET_TIMEOUT_MS, PROBE_PAYLOAD_MAX, PROBE_PAYLOAD_MIN } from './constants.ts'

export type CandidateKind = 'physical' | 'vpn' | 'virtual-lan' | 'stun-reflexive'
export type IpFamily = 4 | 6
export type PathState = 'pending' | 'queued' | 'running' | 'reachable' | 'unreachable' | 'timeout' | 'cancelled' | 'error'
export type ProbePhase = 'connectivity' | 'sampling'
export type MemberStatus = 'active' | 'left'
export type DisconnectReason = 'tui-exit' | 'sigint' | 'sigterm'
export type RoomCloseReason = 'host-closed' | 'idle-timeout' | 'member-left' | 'expired'

export interface Candidate {
  candidateId: string
  memberId: string
  generation: number
  ip: string
  port: number
  family: IpFamily
  kind: CandidateKind
  networkLabel: string
  interfaceName?: string | null
  sourceIp?: string | null
}

/**
 * Symmetric per-direction metrics carried by both aToB and bToA.
 * RTT, loss, and jitter all live under their own direction with no redundant RTT columns.
 */
export interface DirectionMetrics {
  rttP50Ms: number | null
  sentCount: number
  receivedCount: number
  lossRate: number | null
  jitterAvgMs: number | null
  jitterP95Ms: number | null
  jitterPeakMs: number | null
  jitterSampleCount: number
}

/**
 * Raw observations reported by one endpoint after finishing a single candidate path.
 * - outbound*: measured by this endpoint as sender (A->B for A, B->A for B)
 * - inbound*:  measured by this endpoint as receiver (B->A for A, A->B for B)
 */
export interface EndpointPathReport {
  outboundSentCount: number
  outboundRttP50Ms: number | null
  inboundReceivedCount: number
  inboundJitterAvgMs: number | null
  inboundJitterP95Ms: number | null
  inboundJitterPeakMs: number | null
  inboundJitterSampleCount: number
}

export interface ProbePathSnapshot {
  pathKey: string
  pairKey: string
  memberA: string
  memberB: string
  candidateA: Candidate | null
  candidateB: Candidate | null
  candidateAId: string
  candidateBId: string
  generation: number
  sessionId: string
  state: PathState
  phase: ProbePhase | null
  startedAt: number | null
  finishedAt: number | null
  aToB: DirectionMetrics | null
  bToA: DirectionMetrics | null
  errorReason: string | null
}

export interface MemberSnapshot {
  memberId: string
  displayName: string
  avatarColorIndex: number
  deviceName: string | null
  cliConnected: boolean
  cliVersion: string | null
  lastCliSeenAt: number | null
  joinedAt: number
  isHost: boolean
}

export interface PairSnapshot {
  pairKey: string
  memberA: string
  memberB: string
  paths: ProbePathSnapshot[]
}

export interface RoomMetaSnapshot {
  roomId: string
  maxMembers: number
  maxConcurrencyPerDevice: number
  hostMemberId: string
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  expiresAt: number
}

export interface RoomSnapshot {
  roomMeta: RoomMetaSnapshot
  selfMemberId: string
  members: MemberSnapshot[]
  pairs: PairSnapshot[]
}

export interface ProbeConfig {
  packetCount: number
  payloadMinBytes: number
  payloadMaxBytes: number
  intervalMinMs: number
  intervalMaxMs: number
  packetTimeoutMs: number
  connectivityTimeoutMs: number
}

export const DEFAULT_PROBE_CONFIG: ProbeConfig = {
  packetCount: PROBE_PACKET_COUNT,
  payloadMinBytes: PROBE_PAYLOAD_MIN,
  payloadMaxBytes: PROBE_PAYLOAD_MAX,
  intervalMinMs: PROBE_INTERVAL_MIN_MS,
  intervalMaxMs: PROBE_INTERVAL_MAX_MS,
  packetTimeoutMs: PROBE_PACKET_TIMEOUT_MS,
  connectivityTimeoutMs: 5000,
}

export type CliToServerMessage =
  | {
    type: 'cli_hello'
    cliVersion: string
    deviceName: string
    platform: string
    arch: string
    nodeVersion: string
    maxConcurrency?: number
  }
  | { type: 'candidates_update'; generation: number; candidates: Candidate[] }
  | { type: 'path_progress'; pathKey: string; sessionId: string; generation: number; phase: ProbePhase; sentCount?: number; totalCount?: number }
  | {
    type: 'path_result'
    pathKey: string
    sessionId: string
    generation: number
    outcome: 'reachable' | 'unreachable' | 'timeout' | 'cancelled' | 'error'
    report?: EndpointPathReport
    errorReason?: string
  }
  | { type: 'retest_request'; targetMemberId?: string }
  | { type: 'cli_graceful_disconnect'; reason: DisconnectReason }

export type ServerToCliMessage =
  | {
    type: 'welcome'
    roomId: string
    memberId: string
    displayName: string
    maxConcurrencyPerDevice: number
    stunServers: readonly { host: string; port: number }[]
    reusedPairsCount: number
    currentGeneration: number
    memberCount: number
  }
  | { type: 'room_member_count'; memberCount: number }
  | { type: 'member_renamed'; memberId: string; displayName: string }
  | { type: 'refresh_candidates'; generation: number; reason: 'member-joined' | 'manual-retest'; targetMemberIds: string[] }
  | {
    type: 'probe_assign'
    pathKey: string
    sessionId: string
    generation: number
    role: 'initiator' | 'responder'
    peerMemberId: string
    peerDisplayName: string
    localCandidateId: string
    localCandidateLabel: string
    remoteCandidate: Candidate
    config: ProbeConfig
  }
  | { type: 'probe_cancel'; pathKey: string; sessionId: string; reason: string }
  | { type: 'room_closed'; reason: RoomCloseReason }
  | { type: 'error'; code: string; message: string }

export type ServerToWebMessage =
  | { type: 'room_snapshot'; snapshot: RoomSnapshot }
  | { type: 'member_joined'; member: MemberSnapshot; reused: boolean }
  | { type: 'member_left'; memberId: string }
  | { type: 'member_renamed'; memberId: string; displayName: string }
  | { type: 'member_cli_status'; memberId: string; cliConnected: boolean; lastCliSeenAt: number | null; deviceName: string | null }
  | { type: 'path_updated'; pairKey: string; path: ProbePathSnapshot }
  | { type: 'pair_reset'; pairKey: string; paths: ProbePathSnapshot[] }
  | { type: 'room_closed'; reason: RoomCloseReason }
  | { type: 'error'; code: string; message: string }

export function normalizePairKey(memberIdA: string, memberIdB: string): string {
  return memberIdA < memberIdB ? `${memberIdA}|${memberIdB}` : `${memberIdB}|${memberIdA}`
}

export function orderedMembers(memberIdA: string, memberIdB: string): [string, string] {
  return memberIdA < memberIdB ? [memberIdA, memberIdB] : [memberIdB, memberIdA]
}

export function normalizePathKey(
  memberIdA: string,
  candidateIdA: string,
  memberIdB: string,
  candidateIdB: string,
): string {
  const left = `${memberIdA}:${candidateIdA}`
  const right = `${memberIdB}:${candidateIdB}`
  return left < right ? `${left}|${right}` : `${right}|${left}`
}

export function normalizeDeviceName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const normalized = raw.trim().replace(/\s+/g, ' ').toLowerCase()
  return normalized.length > 0 ? normalized.slice(0, 128) : null
}

export function normalizeDisplayName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const normalized = raw.trim().replace(/\s+/g, ' ').toLowerCase()
  return normalized.length > 0 ? normalized.slice(0, 48) : null
}

export function areCandidatesCompatible(a: Candidate, b: Candidate): boolean {
  return a.family === b.family && a.ip.length > 0 && b.ip.length > 0 && a.port > 0 && b.port > 0
}

export function isValidRoomId(roomId: string): boolean {
  return /^[a-z0-9_-]{6,32}$/i.test(roomId)
}

export function buildCliCommand(origin: string, roomId: string, cliToken: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const packageUrl = `${normalizedOrigin}${CLI_ASSET_PREFIX}/${CLI_TARBALL_NAME}`
  return `npx --yes ${packageUrl} --room ${roomId} --token ${cliToken} --server ${normalizedOrigin}`
}

const VALID_CANDIDATE_KINDS: Record<string, true> = {
  physical: true,
  vpn: true,
  'virtual-lan': true,
  'stun-reflexive': true,
}

const VALID_OUTCOMES: Record<string, true> = {
  reachable: true,
  unreachable: true,
  timeout: true,
  cancelled: true,
  error: true,
}

const VALID_DISCONNECT_REASONS: Record<string, true> = {
  'tui-exit': true,
  sigint: true,
  sigterm: true,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function sanitizeCandidate(raw: unknown, memberId: string, generation: number): Candidate | null {
  if (!isRecord(raw)) return null
  if (typeof raw.candidateId !== 'string' || !/^[A-Za-z0-9_.:-]{1,96}$/.test(raw.candidateId)) return null
  if (typeof raw.ip !== 'string' || raw.ip.trim() === '' || raw.ip.length > 64) return null
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return null
  if (raw.family !== 4 && raw.family !== 6) return null
  if (typeof raw.kind !== 'string' || !Object.hasOwn(VALID_CANDIDATE_KINDS, raw.kind)) return null
  if (typeof raw.networkLabel !== 'string' || raw.networkLabel.trim() === '' || raw.networkLabel.length > 64) return null
  return {
    candidateId: raw.candidateId,
    memberId,
    generation,
    ip: raw.ip.trim(),
    port: raw.port,
    family: raw.family,
    kind: raw.kind as CandidateKind,
    networkLabel: raw.networkLabel.trim(),
    interfaceName: typeof raw.interfaceName === 'string' ? raw.interfaceName.slice(0, 64) : null,
    sourceIp: typeof raw.sourceIp === 'string' ? raw.sourceIp.slice(0, 64) : null,
  }
}

export function sanitizeEndpointReport(raw: unknown): EndpointPathReport | null {
  if (!isRecord(raw)) return null
  if (!isNonNegativeInt(raw.outboundSentCount) || !isNonNegativeInt(raw.inboundReceivedCount)) return null
  if (!isNonNegativeInt(raw.inboundJitterSampleCount)) return null
  if (!isFiniteOrNull(raw.outboundRttP50Ms)) return null
  if (!isFiniteOrNull(raw.inboundJitterAvgMs)) return null
  if (!isFiniteOrNull(raw.inboundJitterP95Ms)) return null
  if (!isFiniteOrNull(raw.inboundJitterPeakMs)) return null
  return {
    outboundSentCount: raw.outboundSentCount,
    outboundRttP50Ms: raw.outboundRttP50Ms,
    inboundReceivedCount: raw.inboundReceivedCount,
    inboundJitterAvgMs: raw.inboundJitterAvgMs,
    inboundJitterP95Ms: raw.inboundJitterP95Ms,
    inboundJitterPeakMs: raw.inboundJitterPeakMs,
    inboundJitterSampleCount: raw.inboundJitterSampleCount,
  }
}

export function parseCliMessage(raw: string, memberId: string): CliToServerMessage | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null
  switch (parsed.type) {
    case 'cli_hello': {
      if (typeof parsed.cliVersion !== 'string' || typeof parsed.deviceName !== 'string') return null
      return {
        type: 'cli_hello',
        cliVersion: parsed.cliVersion.slice(0, 32),
        deviceName: parsed.deviceName.slice(0, 128),
        platform: typeof parsed.platform === 'string' ? parsed.platform.slice(0, 32) : 'unknown',
        arch: typeof parsed.arch === 'string' ? parsed.arch.slice(0, 32) : 'unknown',
        nodeVersion: typeof parsed.nodeVersion === 'string' ? parsed.nodeVersion.slice(0, 32) : 'unknown',
        maxConcurrency: isNonNegativeInt(parsed.maxConcurrency) && parsed.maxConcurrency >= 1 && parsed.maxConcurrency <= 8
          ? parsed.maxConcurrency
          : undefined,
      }
    }
    case 'candidates_update': {
      if (!isNonNegativeInt(parsed.generation) || !Array.isArray(parsed.candidates)) return null
      if (parsed.candidates.length > 32) return null
      const candidates: Candidate[] = []
      for (const item of parsed.candidates) {
        const clean = sanitizeCandidate(item, memberId, parsed.generation)
        if (clean) candidates.push(clean)
      }
      return { type: 'candidates_update', generation: parsed.generation, candidates }
    }
    case 'path_progress': {
      if (typeof parsed.pathKey !== 'string' || typeof parsed.sessionId !== 'string') return null
      if (!isNonNegativeInt(parsed.generation)) return null
      if (parsed.phase !== 'connectivity' && parsed.phase !== 'sampling') return null
      return {
        type: 'path_progress',
        pathKey: parsed.pathKey,
        sessionId: parsed.sessionId,
        generation: parsed.generation,
        phase: parsed.phase,
        sentCount: isNonNegativeInt(parsed.sentCount) ? parsed.sentCount : undefined,
        totalCount: isNonNegativeInt(parsed.totalCount) ? parsed.totalCount : undefined,
      }
    }
    case 'path_result': {
      if (typeof parsed.pathKey !== 'string' || typeof parsed.sessionId !== 'string') return null
      if (!isNonNegativeInt(parsed.generation)) return null
      if (typeof parsed.outcome !== 'string' || !Object.hasOwn(VALID_OUTCOMES, parsed.outcome)) return null
      const report = parsed.report !== undefined ? sanitizeEndpointReport(parsed.report) ?? undefined : undefined
      return {
        type: 'path_result',
        pathKey: parsed.pathKey,
        sessionId: parsed.sessionId,
        generation: parsed.generation,
        outcome: parsed.outcome as 'reachable' | 'unreachable' | 'timeout' | 'cancelled' | 'error',
        report,
        errorReason: typeof parsed.errorReason === 'string' ? parsed.errorReason.slice(0, 160) : undefined,
      }
    }
    case 'retest_request':
      return {
        type: 'retest_request',
        targetMemberId: typeof parsed.targetMemberId === 'string' ? parsed.targetMemberId.slice(0, 64) : undefined,
      }
    case 'cli_graceful_disconnect': {
      const reason = typeof parsed.reason === 'string' && Object.hasOwn(VALID_DISCONNECT_REASONS, parsed.reason)
        ? parsed.reason as DisconnectReason
        : 'tui-exit'
      return { type: 'cli_graceful_disconnect', reason }
    }
    default:
      return null
  }
}
