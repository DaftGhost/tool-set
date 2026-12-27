import { WS_AUTH_PROTOCOL_PREFIX, WS_WEB_SUBPROTOCOL } from '../shared/constants.ts'

export interface SqlCursorLike<T = Record<string, unknown>> {
  toArray(): T[]
}

export interface SqlStorageLike {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursorLike<T>
}

export interface HubStorageLike {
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
  role: 'web' | 'cli'
  roomId: string
  memberId: string
}

export const textEncoder = new TextEncoder()

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
    },
  })
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

export function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(value)))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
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

export function createWebSocketPair(): [HubWebSocketLike, HubWebSocketLike] {
  const pairCtor = (globalThis as { WebSocketPair?: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair
  if (!pairCtor) throw new Error('WebSocketPair is unavailable in this runtime')
  const pair = new pairCtor()
  return [pair[0], pair[1]]
}

export function readIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  return cfIp || '127.0.0.1'
}

export function createIpHasher(saltHex?: string): (ip: string) => Promise<string> {
  const saltBytes = saltHex
    ? Uint8Array.from(saltHex.match(/.{1,2}/g) ?? [], (pair) => Number.parseInt(pair, 16))
    : crypto.getRandomValues(new Uint8Array(32))
  let keyPromise: Promise<CryptoKey> | null = null
  const getKey = () => {
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey('raw', saltBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    }
    return keyPromise
  }
  return async (ip: string): Promise<string> => {
    const key = await getKey()
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(ip)))
    return Array.from(signature.subarray(0, 16), (value) => value.toString(16).padStart(2, '0')).join('')
  }
}

export function parseWebWsToken(headerValue: string | null): string | null {
  if (!headerValue) return null
  const entries = headerValue.split(',').map((item) => item.trim()).filter(Boolean)
  if (!entries.includes(WS_WEB_SUBPROTOCOL)) return null
  const authEntry = entries.find((item) => item.startsWith(WS_AUTH_PROTOCOL_PREFIX))
  if (!authEntry) return null
  const token = authEntry.slice(WS_AUTH_PROTOCOL_PREFIX.length)
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null
  return token
}

export function parseBearerToken(headerValue: string | null): string | null {
  if (!headerValue) return null
  const match = headerValue.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/)
  return match ? match[1]! : null
}

export function defaultDisplayName(existingCount: number): string {
  return `玩家 ${existingCount + 1}`
}
