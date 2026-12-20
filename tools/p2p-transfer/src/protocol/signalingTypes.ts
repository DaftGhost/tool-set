export const apiPrefix = '/tools/p2p-transfer/api'
export const maxActiveRooms = 10
export const maxConnectionsPerIp = 6
export const roomWaitTtlMs = 5 * 60 * 1000
export const roomMaxLifetimeMs = 4 * 60 * 60 * 1000
export const reconnectGraceMs = 60 * 1000
export const rateEventRetentionMs = 5 * 60 * 1000
export const maxSignalMessageBytes = 32 * 1024
export const hubInstanceName = 'global-signaling-hub'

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

export function isClientSignalMessage(value: unknown): value is ClientSignalMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.type !== 'string') return false
  if (!allowedSignalTypes.has(record.type as SignalMessageType)) return false
  if (record.payload !== undefined && (typeof record.payload !== 'object' || record.payload === null || Array.isArray(record.payload))) {
    return false
  }
  return true
}
