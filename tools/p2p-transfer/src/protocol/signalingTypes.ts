export const apiPrefix = '/tools/p2p-transfer/api'
export const maxActiveRooms = 10
export const maxConnectionsPerIp = 6
export const roomWaitTtlMs = 5 * 60 * 1000
export const roomMaxLifetimeMs = 2 * 60 * 60 * 1000
export const reconnectGraceMs = 60 * 1000
export const rateEventRetentionMs = 5 * 60 * 1000
export const maxSignalMessageBytes = 32 * 1024
export const maxSdpBytes = 8 * 1024
export const maxIceCandidateBytes = 512
export const hubInstanceName = 'global-signaling-hub'
export const WS_SUBPROTOCOL = 'p2p-transfer.v1'
export const WS_AUTH_PROTOCOL_PREFIX = 'auth.'

export const createRateLimit = { limit: 5, windowMs: 60_000 } as const
export const joinFailureRateLimit = { limit: 10, windowMs: 60_000 } as const
export const wsAuthFailureRateLimit = { limit: 15, windowMs: 60_000 } as const
export const wsMessageRateLimit = { limit: 60, disconnectLimit: 120, windowMs: 10_000 } as const

export const allowedSignalTypes = new Set([
  'offer',
  'answer',
  'ice',
  'renegotiate',
  'leave',
] as const)

export type PeerSlot = 'A' | 'B'

export type SignalMessageType = 'offer' | 'answer' | 'ice' | 'renegotiate' | 'leave'

export interface SignalDescriptionPayload {
  type: 'offer' | 'answer'
  sdp: string
  fresh?: boolean
}

export interface SignalIcePayload {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
  usernameFragment?: string | null
}

export interface ClientSignalMessage {
  type: SignalMessageType
  payload?: SignalDescriptionPayload | SignalIcePayload | { reason?: string }
}

export type ServerSignalMessage =
  | {
    type: 'welcome'
    code: string
    slot: PeerSlot
    peerOnline: boolean
    expiresAt: number | null
  }
  | {
    type: 'peer-status'
    peerOnline: boolean
    graceMs?: number
  }
  | {
    type: 'signal'
    from: PeerSlot
    signalType: Exclude<SignalMessageType, 'leave'>
    payload?: SignalDescriptionPayload | SignalIcePayload | { reason?: string }
  }
  | {
    type: 'room-closed'
    reason: 'peer-left' | 'expired' | 'grace-timeout'
  }
  | {
    type: 'error'
    error: string
    message: string
  }

export interface CreateRoomResponse {
  code: string
  slot: 'A'
  peerToken: string
  expiresAt: number
}

export interface JoinRoomResponse {
  code: string
  slot: 'B'
  peerToken: string
}

export function isValidRoomCode(code: string): boolean {
  return /^\d{6}$/.test(code)
}

export function peerSlotOther(slot: PeerSlot): PeerSlot {
  return slot === 'A' ? 'B' : 'A'
}

const signalTextEncoder = new TextEncoder()

export function sanitizeClientSignalMessage(value: unknown): ClientSignalMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.type !== 'string' || !allowedSignalTypes.has(record.type as SignalMessageType)) return null

  const type = record.type as SignalMessageType
  const payload = record.payload

  if (type === 'leave') {
    return payload === undefined ? { type: 'leave' } : null
  }

  if (type === 'renegotiate') {
    if (payload === undefined) return { type: 'renegotiate' }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
    const p = payload as Record<string, unknown>
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 64)) return null
    return { type: 'renegotiate' }
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>

  if (type === 'offer' || type === 'answer') {
    if (p.type !== type || typeof p.sdp !== 'string' || !p.sdp.startsWith('v=0')) return null
    if (signalTextEncoder.encode(p.sdp).byteLength > maxSdpBytes) return null
    if (p.fresh !== undefined && typeof p.fresh !== 'boolean') return null
    return {
      type,
      payload: {
        type,
        sdp: p.sdp,
        ...(typeof p.fresh === 'boolean' ? { fresh: p.fresh } : {}),
      },
    }
  }

  // type === 'ice'
  if (typeof p.candidate !== 'string') return null
  if (signalTextEncoder.encode(p.candidate).byteLength > maxIceCandidateBytes) return null
  if (/[\u0000-\u001f\u007f]/.test(p.candidate)) return null
  if (p.candidate !== '' && !/^(?:a=)?candidate:/i.test(p.candidate)) return null
  if (p.sdpMid !== undefined && p.sdpMid !== null && (typeof p.sdpMid !== 'string' || p.sdpMid.length > 64 || /[\u0000-\u001f\u007f]/.test(p.sdpMid))) return null
  if (p.sdpMLineIndex !== undefined && p.sdpMLineIndex !== null && (typeof p.sdpMLineIndex !== 'number' || !Number.isSafeInteger(p.sdpMLineIndex) || p.sdpMLineIndex < 0)) return null
  if (p.usernameFragment !== undefined && p.usernameFragment !== null && (typeof p.usernameFragment !== 'string' || p.usernameFragment.length > 128 || /[\u0000-\u001f\u007f]/.test(p.usernameFragment))) return null
  return {
    type: 'ice',
    payload: {
      candidate: p.candidate,
      ...(p.sdpMid !== undefined ? { sdpMid: p.sdpMid } : {}),
      ...(p.sdpMLineIndex !== undefined ? { sdpMLineIndex: p.sdpMLineIndex } : {}),
      ...(p.usernameFragment !== undefined ? { usernameFragment: p.usernameFragment } : {}),
    },
  }
}

export function isClientSignalMessage(value: unknown): value is ClientSignalMessage {
  return sanitizeClientSignalMessage(value) !== null
}
