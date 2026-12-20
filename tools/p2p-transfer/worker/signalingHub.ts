import {
  createRateLimit,
  isClientSignalMessage,
  isValidRoomCode,
  joinFailureRateLimit,
  maxActiveRooms,
  maxConnectionsPerIp,
  maxSignalMessageBytes,
  peerSlotOther,
  rateEventRetentionMs,
  reconnectGraceMs,
  roomWaitTtlMs,
} from '../src/protocol/signalingTypes.ts'
import type { PeerSlot, ServerSignalMessage } from '../src/protocol/signalingTypes.ts'

interface RoomRow {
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

interface HubWebSocketLike {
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

interface SocketAttachment {
  code: string
  slot: PeerSlot
}

const textEncoder = new TextEncoder()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function randomDigits(length: number): string {
  const bytes = new Uint32Array(length)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < length; i += 1) out += String(bytes[i]! % 10)
  return out
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

function createWebSocketPair(): [HubWebSocketLike, HubWebSocketLike] {
  const pairCtor = (globalThis as { WebSocketPair?: new () => { 0: WebSocket; 1: WebSocket } }).WebSocketPair
  if (!pairCtor) throw new Error('WebSocketPair is unavailable in this runtime')
  const pair = new pairCtor()
  return [pair[0], pair[1]]
}

function readIp(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp) return cfIp
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || '127.0.0.1'
}

export class P2pSignalingHub {
  private readonly ctx: HubStateLike
  private readonly now: () => number
  private readonly createPair: () => [HubWebSocketLike, HubWebSocketLike]
  private readonly createUpgradeResponse: (client: HubWebSocketLike) => Response

  constructor(
    ctx: HubStateLike,
    _env: unknown,
    options?: {
      now?: () => number
      createPair?: () => [HubWebSocketLike, HubWebSocketLike]
      createUpgradeResponse?: (client: HubWebSocketLike) => Response
    },
  ) {
    this.ctx = ctx
    this.now = options?.now ?? (() => Date.now())
    this.createPair = options?.createPair ?? createWebSocketPair
    this.createUpgradeResponse = options?.createUpgradeResponse
      ?? ((client) => new Response(null, { status: 101, webSocket: client as unknown as WebSocket }))
    this.ensureSchema()
    if (typeof WebSocketRequestResponsePair !== 'undefined' && this.ctx.setWebSocketAutoResponse) {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    }
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        slot_a_token TEXT NOT NULL,
        slot_b_token TEXT,
        slot_a_ip TEXT NOT NULL,
        slot_b_ip TEXT,
        slot_a_connected INTEGER NOT NULL DEFAULT 0,
        slot_b_connected INTEGER NOT NULL DEFAULT 0,
        grace_until INTEGER
      )
    `)
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `)
  }

  private send(ws: HubWebSocketLike, message: ServerSignalMessage): void {
    try {
      ws.send(JSON.stringify(message))
    } catch {
      // Peer socket may already be closing.
    }
  }

  private broadcastToSlot(code: string, slot: PeerSlot, message: ServerSignalMessage): void {
    for (const socket of this.ctx.getWebSockets(`${code}:${slot}`)) {
      this.send(socket, message)
    }
  }

  private closeRoomSockets(code: string, reason: 'peer-left' | 'expired' | 'grace-timeout'): void {
    for (const socket of this.ctx.getWebSockets(code)) {
      this.send(socket, { type: 'room-closed', reason })
      try {
        socket.close(1000, reason)
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  private closeSlotSockets(code: string, slot: PeerSlot, reason: string): void {
    for (const socket of this.ctx.getWebSockets(`${code}:${slot}`)) {
      try {
        socket.close(1000, reason)
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  private getRoom(code: string): RoomRow | null {
    const rows = this.ctx.storage.sql.exec<RoomRow>(
      'SELECT * FROM rooms WHERE code = ?',
      code,
    ).toArray()
    return rows[0] ?? null
  }

  private pruneExpired(now: number): void {
    const expiredWaiting = this.ctx.storage.sql.exec<{ code: string }>(
      'SELECT code FROM rooms WHERE slot_b_token IS NULL AND expires_at IS NOT NULL AND expires_at <= ?',
      now,
    ).toArray()
    for (const row of expiredWaiting) {
      this.closeRoomSockets(row.code, 'expired')
      this.ctx.storage.sql.exec('DELETE FROM rooms WHERE code = ?', row.code)
    }

    const expiredGrace = this.ctx.storage.sql.exec<{ code: string }>(
      'SELECT code FROM rooms WHERE grace_until IS NOT NULL AND grace_until <= ?',
      now,
    ).toArray()
    for (const row of expiredGrace) {
      this.closeRoomSockets(row.code, 'grace-timeout')
      this.ctx.storage.sql.exec('DELETE FROM rooms WHERE code = ?', row.code)
    }

    this.ctx.storage.sql.exec(
      'DELETE FROM rate_events WHERE created_at <= ?',
      now - rateEventRetentionMs,
    )
  }

  private async rescheduleAlarm(): Promise<void> {
    const rows = this.ctx.storage.sql.exec<{ next_deadline: number | null }>(`
      SELECT MIN(deadline) AS next_deadline FROM (
        SELECT expires_at AS deadline FROM rooms WHERE slot_b_token IS NULL AND expires_at IS NOT NULL
        UNION ALL
        SELECT grace_until AS deadline FROM rooms WHERE grace_until IS NOT NULL
      )
    `).toArray()
    const nextDeadline = rows[0]?.next_deadline ?? null
    if (nextDeadline !== null) await this.ctx.storage.setAlarm(nextDeadline)
    else await this.ctx.storage.deleteAlarm()
  }

  private countRateEvents(ip: string, kind: string, windowMs: number, now: number): number {
    const rows = this.ctx.storage.sql.exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM rate_events WHERE ip = ? AND kind = ? AND created_at > ?',
      ip,
      kind,
      now - windowMs,
    ).toArray()
    return Number(rows[0]?.count ?? 0)
  }

  private recordRateEvent(ip: string, kind: string, now: number): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO rate_events (ip, kind, created_at) VALUES (?, ?, ?)',
      ip,
      kind,
      now,
    )
  }

  private countActiveRooms(): number {
    const rows = this.ctx.storage.sql.exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM rooms',
    ).toArray()
    return Number(rows[0]?.count ?? 0)
  }

  private countIpSlots(ip: string): number {
    const rows = this.ctx.storage.sql.exec<{ count: number }>(`
      SELECT
        COALESCE(SUM(CASE WHEN slot_a_ip = ? THEN 1 ELSE 0 END), 0) +
        COALESCE(SUM(CASE WHEN slot_b_ip = ? THEN 1 ELSE 0 END), 0) AS count
      FROM rooms
    `, ip, ip).toArray()
    return Number(rows[0]?.count ?? 0)
  }

  private generateUniqueCode(): string {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const code = randomDigits(6)
      if (!this.getRoom(code)) return code
    }
    throw new Error('Failed to allocate unique room code')
  }

  private async handleCreateRoom(request: Request): Promise<Response> {
    const now = this.now()
    this.pruneExpired(now)
    const ip = readIp(request)

    if (this.countRateEvents(ip, 'create', createRateLimit.windowMs, now) >= createRateLimit.limit) {
      return jsonResponse({ error: 'RATE_LIMITED', message: '创建配对过于频繁，请稍后再试。' }, 429)
    }
    if (this.countActiveRooms() >= maxActiveRooms) {
      return jsonResponse({
        error: 'HUB_FULL',
        message: '当前在线配对通道已满（最多 10 对），请稍后再试或使用无服务端手动配对。',
      }, 503)
    }
    if (this.countIpSlots(ip) >= maxConnectionsPerIp) {
      return jsonResponse({ error: 'IP_LIMIT', message: '当前网络并发配对数已达上限，请先关闭旧页面。' }, 429)
    }

    const code = this.generateUniqueCode()
    const peerToken = randomHex(16)
    const expiresAt = now + roomWaitTtlMs
    this.ctx.storage.sql.exec(`
      INSERT INTO rooms (code, created_at, expires_at, slot_a_token, slot_a_ip, slot_a_connected, slot_b_connected)
      VALUES (?, ?, ?, ?, ?, 0, 0)
    `, code, now, expiresAt, peerToken, ip)
    this.recordRateEvent(ip, 'create', now)
    await this.rescheduleAlarm()

    return jsonResponse({ code, slot: 'A', peerToken, expiresAt }, 201)
  }

  private async handleJoinRoom(request: Request, code: string): Promise<Response> {
    const now = this.now()
    this.pruneExpired(now)
    const ip = readIp(request)

    if (this.countRateEvents(ip, 'join_fail', joinFailureRateLimit.windowMs, now) >= joinFailureRateLimit.limit) {
      return jsonResponse({ error: 'RATE_LIMITED', message: '尝试加入失败次数过多，请 1 分钟后再试。' }, 429)
    }

    const room = this.getRoom(code)
    if (!room) {
      this.recordRateEvent(ip, 'join_fail', now)
      return jsonResponse({ error: 'ROOM_NOT_FOUND', message: '配对码不存在或已过期。' }, 404)
    }
    if (room.slot_b_token) {
      return jsonResponse({ error: 'ROOM_FULL', message: '该配对房间已满（仅支持一对一连接）。' }, 409)
    }
    if (this.countIpSlots(ip) >= maxConnectionsPerIp) {
      return jsonResponse({ error: 'IP_LIMIT', message: '当前网络并发配对数已达上限，请先关闭旧页面。' }, 429)
    }

    const peerToken = randomHex(16)
    const graceUntil = now + reconnectGraceMs
    this.ctx.storage.sql.exec(
      'UPDATE rooms SET slot_b_token = ?, slot_b_ip = ?, expires_at = NULL, grace_until = ? WHERE code = ?',
      peerToken,
      ip,
      graceUntil,
      code,
    )
    await this.rescheduleAlarm()

    return jsonResponse({ code, slot: 'B', peerToken }, 200)
  }

  private async handleWebSocket(request: Request, url: URL, code: string): Promise<Response> {
    const now = this.now()
    this.pruneExpired(now)

    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'UPGRADE_REQUIRED', message: '需要 WebSocket 连接。' }, 426)
    }

    const token = url.searchParams.get('token') ?? ''
    const room = this.getRoom(code)
    if (!room) {
      return jsonResponse({ error: 'ROOM_NOT_FOUND', message: '配对房间不存在或已过期。' }, 404)
    }

    let slot: PeerSlot | null = null
    if (token && token === room.slot_a_token) slot = 'A'
    else if (token && room.slot_b_token && token === room.slot_b_token) slot = 'B'
    if (!slot) {
      return jsonResponse({ error: 'INVALID_TOKEN', message: '配对凭证无效。' }, 403)
    }

    this.closeSlotSockets(code, slot, 'replaced')
    const [client, server] = this.createPair()
    server.serializeAttachment?.({ code, slot } satisfies SocketAttachment)
    this.ctx.acceptWebSocket(server, [code, slot, `${code}:${slot}`])

    const column = slot === 'A' ? 'slot_a_connected' : 'slot_b_connected'
    const otherSlot = peerSlotOther(slot)
    const otherConnected = (otherSlot === 'A' ? room.slot_a_connected : room.slot_b_connected) === 1
    const nextGrace = otherConnected ? null : room.grace_until

    this.ctx.storage.sql.exec(
      `UPDATE rooms SET ${column} = 1, grace_until = ? WHERE code = ?`,
      nextGrace,
      code,
    )
    await this.rescheduleAlarm()

    this.send(server, {
      type: 'welcome',
      code,
      slot,
      peerOnline: otherConnected,
      expiresAt: room.expires_at,
    })
    if (otherConnected) {
      this.broadcastToSlot(code, otherSlot, { type: 'peer-status', peerOnline: true })
    }

    return this.createUpgradeResponse(client)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const pathname = url.pathname

    if (request.method === 'POST' && pathname === '/rooms') {
      return this.handleCreateRoom(request)
    }

    const joinMatch = pathname.match(/^\/rooms\/([^/]+)\/join$/)
    if (request.method === 'POST' && joinMatch) {
      const code = joinMatch[1]!
      if (!isValidRoomCode(code)) {
        return jsonResponse({ error: 'INVALID_CODE', message: '请输入 6 位数字配对码。' }, 400)
      }
      return this.handleJoinRoom(request, code)
    }

    const wsMatch = pathname.match(/^\/rooms\/([^/]+)\/ws$/)
    if (request.method === 'GET' && wsMatch) {
      const code = wsMatch[1]!
      if (!isValidRoomCode(code)) {
        return jsonResponse({ error: 'INVALID_CODE', message: '配对码格式无效。' }, 400)
      }
      return this.handleWebSocket(request, url, code)
    }

    return jsonResponse({ error: 'NOT_FOUND', message: '接口不存在。' }, 404)
  }

  private resolveAttachment(ws: HubWebSocketLike): SocketAttachment | null {
    const value = ws.deserializeAttachment?.()
    if (!value || typeof value !== 'object') return null
    const record = value as Record<string, unknown>
    if (typeof record.code !== 'string' || (record.slot !== 'A' && record.slot !== 'B')) return null
    return { code: record.code, slot: record.slot }
  }

  async webSocketMessage(ws: HubWebSocketLike, message: string | ArrayBuffer): Promise<void> {
    const attachment = this.resolveAttachment(ws)
    if (!attachment) return

    if (typeof message !== 'string') {
      this.send(ws, { type: 'error', error: 'INVALID_MESSAGE', message: '仅支持文本信令消息。' })
      return
    }
    if (textEncoder.encode(message).byteLength > maxSignalMessageBytes) {
      this.send(ws, { type: 'error', error: 'MESSAGE_TOO_LARGE', message: '信令消息超出大小限制。' })
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(message)
    } catch {
      this.send(ws, { type: 'error', error: 'INVALID_JSON', message: '信令消息格式无效。' })
      return
    }

    if (!isClientSignalMessage(parsed)) {
      this.send(ws, { type: 'error', error: 'UNSUPPORTED_SIGNAL', message: '不支持的信令类型。' })
      return
    }

    const { code, slot } = attachment
    const room = this.getRoom(code)
    if (!room) {
      this.send(ws, { type: 'room-closed', reason: 'expired' })
      ws.close(1000, 'expired')
      return
    }

    if (parsed.type === 'leave') {
      this.closeRoomSockets(code, 'peer-left')
      this.ctx.storage.sql.exec('DELETE FROM rooms WHERE code = ?', code)
      await this.rescheduleAlarm()
      return
    }

    const targetSlot = peerSlotOther(slot)
    this.broadcastToSlot(code, targetSlot, {
      type: 'signal',
      from: slot,
      signalType: parsed.type,
      payload: parsed.payload,
    })
  }

  private async handleDisconnect(ws: HubWebSocketLike): Promise<void> {
    const attachment = this.resolveAttachment(ws)
    if (!attachment) return
    const { code, slot } = attachment
    const room = this.getRoom(code)
    if (!room) return

    // If a newer socket replaced this slot, leave the room marked connected.
    const active = this.ctx.getWebSockets(`${code}:${slot}`).filter((item) => item !== ws)
    if (active.length > 0) return

    const now = this.now()
    const column = slot === 'A' ? 'slot_a_connected' : 'slot_b_connected'
    const otherSlot = peerSlotOther(slot)
    const graceUntil = room.slot_b_token ? now + reconnectGraceMs : null

    this.ctx.storage.sql.exec(
      `UPDATE rooms SET ${column} = 0, grace_until = ? WHERE code = ?`,
      graceUntil,
      code,
    )
    if (room.slot_b_token) {
      this.broadcastToSlot(code, otherSlot, {
        type: 'peer-status',
        peerOnline: false,
        graceMs: reconnectGraceMs,
      })
    }
    await this.rescheduleAlarm()
  }

  async webSocketClose(ws: HubWebSocketLike): Promise<void> {
    await this.handleDisconnect(ws)
  }

  async webSocketError(ws: HubWebSocketLike): Promise<void> {
    await this.handleDisconnect(ws)
  }

  async alarm(): Promise<void> {
    this.pruneExpired(this.now())
    await this.rescheduleAlarm()
  }
}
