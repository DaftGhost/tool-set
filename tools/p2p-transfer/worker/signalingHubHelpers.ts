import type { PeerSlot } from '../src/protocol/signalingTypes.ts'

export interface RoomRow {
  code: string
  created_at: number
  expires_at: number | null
  slot_a_token: string
  slot_b_token: string | null
  slot_a_ip: string
  slot_b_ip: string | null
  slot_a_connected: number
  slot_b_connected: number
  grace_until: number | null
  max_expires_at: number | null
}

interface SqlCursorLike<T = Record<string, unknown>> {
  toArray(): T[]
}

interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T>
}

interface HubStorageLike {
  sql: SqlStorageLike
  setAlarm(scheduledTime: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export interface HubWebSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  serializeAttachment?(attachment: unknown): void
  deserializeAttachment?(): unknown
}

export interface HubStateLike {
  storage: HubStorageLike
  acceptWebSocket(ws: HubWebSocketLike, tags?: string[]): void
  getWebSockets(tag?: string): HubWebSocketLike[]
  setWebSocketAutoResponse?(pair: unknown): void
}

export interface SocketAttachment {
  code: string
  slot: PeerSlot
}

export const textEncoder = new TextEncoder()

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

export function randomDigits(length: number): string {
  const bytes = new Uint32Array(length)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < length; i += 1) out += String(bytes[i]! % 10)
  return out
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

export function createWebSocketPair(): [HubWebSocketLike, HubWebSocketLike] {
  const pairCtor = (globalThis as { WebSocketPair?: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair
  if (!pairCtor) throw new Error('WebSocketPair is unavailable in this runtime')
  const pair = new pairCtor()
  return [pair[0], pair[1]]
}

export function readIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp) return cfIp
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || '127.0.0.1'
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = textEncoder.encode(a)
  const right = textEncoder.encode(b)
  const maxLen = Math.max(left.length, right.length)
  let diff = left.length ^ right.length
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  }
  return diff === 0
}
