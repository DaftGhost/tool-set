import {
  AUTH_FAILURE_RATE_LIMIT,
  AVATAR_COLOR_COUNT,
  CREATE_ROOM_RATE_LIMIT,
  DEFAULT_MAX_CONCURRENCY_PER_DEVICE,
  DEFAULT_MAX_MEMBERS,
  DEFAULT_MAX_ROOMS,
  JOIN_ROOM_RATE_LIMIT,
  MAX_WS_MESSAGE_BYTES,
  REJOIN_GRACE_MS,
  ROOM_EMPTY_TTL_MS,
  ROOM_MAX_TTL_MS,
  WS_WEB_SUBPROTOCOL,
} from '../shared/constants.ts'
import { buildCliCommand, isValidRoomId, normalizeDisplayName, parseCliMessage } from '../shared/protocol.ts'
import { dispatchCliMessage } from './hubCliMessages.ts'
import { authenticateCliByToken, authenticateMember, hasDuplicateDisplayName, renameActiveMember } from './hubMemberActions.ts'
import {
  createIpHasher,
  createWebSocketPair,
  defaultDisplayName,
  jsonResponse,
  parseBearerToken,
  parseWebWsToken,
  randomBase64Url,
  randomHex,
  readIp,
  sha256Hex,
} from './hubHelpers.ts'
import type { HubStateLike, HubWebSocketLike, SocketAttachment } from './hubHelpers.ts'
import { markCliOffline, triggerRetest } from './hubProbeFlow.ts'
import { buildRoomSnapshot, ensureDiagSchema, rowToMemberSnapshot } from './hubQueries.ts'
import type { MemberRow, RoomRow } from './hubQueries.ts'
import { DiagHubRuntime } from './hubRuntime.ts'

export type { HubStateLike }

export interface DiagHubOptions {
  now?: () => number
  maxRooms?: number
  maxMembers?: number
  maxConcurrencyPerDevice?: number
  roomMaxTtlMs?: number
  roomEmptyTtlMs?: number
  roomIdleTtlMs?: number
  rejoinGraceMs?: number
  createPair?: () => [HubWebSocketLike, HubWebSocketLike]
  createUpgradeResponse?: (client: HubWebSocketLike, protocol?: string) => Response
  ipHashSaltHex?: string
}

export class P2pDiagHub {
  private readonly rt: DiagHubRuntime
  private readonly createPair: () => [HubWebSocketLike, HubWebSocketLike]
  private readonly createUpgradeResponse: (client: HubWebSocketLike, protocol?: string) => Response
  private readonly hashIp: (ip: string) => Promise<string>

  constructor(ctx: HubStateLike, _env: unknown, options: DiagHubOptions = {}) {
    this.rt = new DiagHubRuntime({
      ctx,
      now: options.now ?? (() => Date.now()),
      maxRooms: options.maxRooms ?? DEFAULT_MAX_ROOMS,
      maxMembers: options.maxMembers ?? DEFAULT_MAX_MEMBERS,
      maxConcurrency: options.maxConcurrencyPerDevice ?? DEFAULT_MAX_CONCURRENCY_PER_DEVICE,
      maxTtlMs: options.roomMaxTtlMs ?? ROOM_MAX_TTL_MS,
      emptyTtlMs: options.roomEmptyTtlMs ?? options.roomIdleTtlMs ?? ROOM_EMPTY_TTL_MS,
      rejoinGraceMs: options.rejoinGraceMs ?? REJOIN_GRACE_MS,
    })
    const PairCtor = (globalThis as { WebSocketRequestResponsePair?: new (req: string, res: string) => unknown }).WebSocketRequestResponsePair
    if (typeof PairCtor === 'function' && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new PairCtor('ping', 'pong'))
    }
    this.createPair = options.createPair ?? createWebSocketPair
    this.hashIp = createIpHasher(options.ipHashSaltHex)
    this.createUpgradeResponse = options.createUpgradeResponse
      ?? ((client, protocol) => new Response(null, {
        status: 101,
        headers: protocol ? { 'sec-websocket-protocol': protocol } : undefined,
        webSocket: client as unknown as WebSocket,
      }))
    ensureDiagSchema(this.rt.sql)
    if (!options.ipHashSaltHex) {
      const existingSalt = this.rt.sql.exec<{ value: string }>(
        "SELECT value FROM hub_meta WHERE key = 'ip_hash_salt'",
      ).toArray()[0]?.value
      const persistedSalt = existingSalt ?? randomHex(32)
      if (!existingSalt) {
        this.rt.sql.exec("INSERT INTO hub_meta (key, value) VALUES ('ip_hash_salt', ?)", persistedSalt)
      }
      this.hashIp = createIpHasher(persistedSalt)
    }
    if (typeof WebSocketRequestResponsePair !== 'undefined' && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    }
  }

  private async handleCliTokenUpgrade(request: Request): Promise<Response> {
    const token = parseBearerToken(request.headers.get('authorization'))
    const ipHash = await this.hashIp(readIp(request))
    if (!token) {
      if (!this.rt.checkRateLimit(ipHash, 'auth_fail', AUTH_FAILURE_RATE_LIMIT)) {
        return jsonResponse({ error: 'RATE_LIMITED', message: '鉴权失败次数过多。' }, 429)
      }
      return jsonResponse({ error: 'UNAUTHORIZED', message: '缺少有效的 WebSocket 凭证。' }, 401)
    }
    const member = await authenticateCliByToken(this.rt, token)
    if (!member) {
      if (!this.rt.checkRateLimit(ipHash, 'auth_fail', AUTH_FAILURE_RATE_LIMIT)) {
        return jsonResponse({ error: 'RATE_LIMITED', message: '鉴权失败次数过多。' }, 429)
      }
      return jsonResponse({ error: 'UNAUTHORIZED', message: '凭证无效或已失效。' }, 401)
    }
    const room = this.rt.getRoom(member.room_id)
    if (!room || room.expires_at <= this.rt.now()) {
      if (room) this.rt.destroyRoom(room.room_id, this.activeMemberCount(room.room_id) === 0 ? 'idle-timeout' : 'expired')
      return jsonResponse({ error: 'ROOM_NOT_FOUND', message: '房间不存在或已过期。' }, 404)
    }
    return this.acceptCliSocket(room.room_id, member)
  }

  private async acceptCliSocket(roomId: string, member: MemberRow): Promise<Response> {
    const [client, server] = this.createPair()
    const attachment: SocketAttachment = { role: 'cli', roomId, memberId: member.member_id }
    server.serializeAttachment?.(attachment)
    this.rt.ctx.acceptWebSocket(server, [roomId, `${roomId}:${member.member_id}`, `${roomId}:cli`, `${roomId}:cli:${member.member_id}`])
    const now = this.rt.now()
    this.rt.sql.exec('UPDATE members SET cli_connected = 1, last_cli_seen_at = ? WHERE room_id = ? AND member_id = ?', now, roomId, member.member_id)
    this.rt.touchRoom(roomId)
    this.rt.broadcastWeb(roomId, {
      type: 'member_cli_status',
      memberId: member.member_id,
      cliConnected: true,
      lastCliSeenAt: now,
      deviceName: member.device_name,
    })
    // Authoritative `welcome` is sent once after `cli_hello` completes 30s rejoin matching.
    await this.rt.scheduleNextAlarm()
    return this.createUpgradeResponse(client)
  }

  private activeMemberCount(roomId: string): number {
    const row = this.rt.sql.exec<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM members WHERE room_id = ? AND status = 'active'",
      roomId,
    ).toArray()[0]
    return Number(row?.cnt ?? 0)
  }

  private async handleCreateRoom(request: Request): Promise<Response> {
    const ipHash = await this.hashIp(readIp(request))
    if (!this.rt.checkRateLimit(ipHash, 'create', CREATE_ROOM_RATE_LIMIT)) {
      return jsonResponse({ error: 'RATE_LIMITED', message: '创建房间过于频繁，请稍后再试。' }, 429)
    }
    const body = await request.json().catch(() => ({})) as { displayName?: unknown }
    const now = this.rt.now()
    const expiredRooms = this.rt.sql.exec<RoomRow>('SELECT * FROM rooms WHERE expires_at <= ?', now).toArray()
    for (const oldRoom of expiredRooms) this.rt.destroyRoom(oldRoom.room_id, 'idle-timeout')
    const activeRooms = this.rt.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM rooms WHERE status = 'open' AND expires_at > ?", now).toArray()[0]
    if (Number(activeRooms?.cnt ?? 0) >= this.rt.maxRooms) {
      return jsonResponse({ error: 'MAX_ROOMS_REACHED', message: `当前最多支持同时存在 ${this.rt.maxRooms} 个诊断房间。` }, 409)
    }

    const roomId = `r_${randomHex(5)}`
    const memberId = `m_${randomHex(4)}`
    const webToken = randomHex(32)
    const cliToken = randomBase64Url(16)
    const webTokenHash = await sha256Hex(webToken)
    const cliTokenHash = await sha256Hex(cliToken)
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() !== ''
      ? body.displayName.trim().slice(0, 24)
      : defaultDisplayName(0)
    const origin = request.headers.get('x-diag-origin') ?? new URL(request.url).origin

    const insertRoom = () => {
      const checkRooms = this.rt.sql.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM rooms WHERE status = 'open' AND expires_at > ?", this.rt.now()).toArray()[0]
      if (Number(checkRooms?.cnt ?? 0) >= this.rt.maxRooms) return false
      this.rt.sql.exec(
        "INSERT INTO rooms (room_id, max_members, max_concurrency_per_device, status, created_at, updated_at, last_active_at, expires_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?)",
        roomId,
        this.rt.maxMembers,
        this.rt.maxConcurrency,
        now,
        now,
        now,
        now + this.rt.maxTtlMs,
      )
      this.rt.sql.exec(
        "INSERT INTO members (room_id, member_id, display_name, display_name_norm, avatar_color_index, status, web_token_hash, cli_token_hash, joined_at) VALUES (?, ?, ?, ?, 0, 'active', ?, ?, ?)",
        roomId,
        memberId,
        displayName,
        normalizeDisplayName(displayName) ?? '',
        webTokenHash,
        cliTokenHash,
        now,
      )
      return true
    }
    if (!insertRoom()) {
      return jsonResponse({ error: 'MAX_ROOMS_REACHED', message: `当前最多支持同时存在 ${this.rt.maxRooms} 个诊断房间。` }, 409)
    }
    await this.rt.scheduleNextAlarm()
    return jsonResponse({
      roomId,
      memberId,
      displayName,
      webToken,
      cliCommand: buildCliCommand(origin, cliToken),
      maxMembers: this.rt.maxMembers,
      expiresAt: now + this.rt.maxTtlMs,
    }, 201)
  }

  private async handleJoinRoom(roomId: string, request: Request): Promise<Response> {
    const ipHash = await this.hashIp(readIp(request))
    if (!this.rt.checkRateLimit(ipHash, 'join', JOIN_ROOM_RATE_LIMIT)) {
      return jsonResponse({ error: 'RATE_LIMITED', message: '加入房间过于频繁，请稍后再试。' }, 429)
    }
    const body = await request.json().catch(() => ({})) as { displayName?: unknown }
    const memberId = `m_${randomHex(4)}`
    const webToken = randomHex(32)
    const cliToken = randomBase64Url(16)
    const webTokenHash = await sha256Hex(webToken)
    const cliTokenHash = await sha256Hex(cliToken)
    const now = this.rt.now()
    const origin = request.headers.get('x-diag-origin') ?? new URL(request.url).origin

    // Perform room existence, capacity check, and INSERT synchronously with zero awaits to avoid TOCTOU races.
    const room = this.rt.getRoom(roomId)
    if (!room || room.expires_at <= now) {
      if (room) this.rt.destroyRoom(roomId, 'idle-timeout')
      return jsonResponse({ error: 'ROOM_NOT_FOUND', message: '房间不存在或已过期。' }, 404)
    }
    const activeCount = this.activeMemberCount(roomId)
    if (activeCount >= room.max_members) {
      return jsonResponse({ error: 'ROOM_FULL', message: `房间人数已达上限（最多 ${room.max_members} 人）。` }, 409)
    }
    const displayName = typeof body.displayName === 'string' && body.displayName.trim() !== ''
      ? body.displayName.trim().slice(0, 24)
      : defaultDisplayName(activeCount)
    const displayNameNorm = normalizeDisplayName(displayName) ?? ''
    if (hasDuplicateDisplayName(this.rt, roomId, displayNameNorm)) {
      return jsonResponse({ error: 'DUPLICATE_DISPLAY_NAME', message: '房间内已有同名成员，请修改昵称后再加入。' }, 409)
    }

    this.rt.sql.exec(
      "INSERT INTO members (room_id, member_id, display_name, display_name_norm, avatar_color_index, status, web_token_hash, cli_token_hash, joined_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)",
      roomId,
      memberId,
      displayName,
      displayNameNorm,
      activeCount % AVATAR_COLOR_COUNT,
      webTokenHash,
      cliTokenHash,
      now,
    )
    this.rt.touchRoom(roomId)
    const member = this.rt.getActiveMember(roomId, memberId)!
    this.rt.broadcastWeb(roomId, {
      type: 'member_joined',
      member: rowToMemberSnapshot(member),
      reused: false,
    })
    this.rt.broadcastMemberCountToClis(roomId)
    await this.rt.scheduleNextAlarm()
    return jsonResponse({
      roomId,
      memberId,
      displayName,
      webToken,
      cliCommand: buildCliCommand(origin, cliToken),
      maxMembers: room.max_members,
      expiresAt: room.created_at + this.rt.maxTtlMs,
    }, 201)
  }

  private async handleLeaveRoom(roomId: string, request: Request): Promise<Response> {
    const token = parseBearerToken(request.headers.get('authorization'))
    if (!token) return jsonResponse({ error: 'UNAUTHORIZED', message: '缺少有效凭证。' }, 401)
    const member = await authenticateMember(this.rt, roomId, token, 'web')
    if (!member) return jsonResponse({ error: 'UNAUTHORIZED', message: '凭证无效或已失效。' }, 401)

    const now = this.rt.now()
    this.rt.clearPendingPairsForMember(roomId, member.member_id)
    this.rt.cancelActivePathsForMember(roomId, member.member_id, 'member-left')
    this.rt.closeMemberSockets(roomId, member.member_id, 'member-left')
    this.rt.sql.exec(
      "UPDATE members SET status = 'left', cli_connected = 0, web_token_hash = ?, cli_token_hash = ?, left_at = ?, purge_at = ? WHERE room_id = ? AND member_id = ?",
      `revoked_${randomHex(16)}`,
      `revoked_${randomHex(16)}`,
      now,
      now + this.rt.rejoinGraceMs,
      roomId,
      member.member_id,
    )
    this.rt.reusedPeersByMember.delete(`${roomId}:${member.member_id}`)
    this.rt.broadcastWeb(roomId, { type: 'member_left', memberId: member.member_id })
    this.rt.broadcastMemberCountToClis(roomId)
    this.rt.touchRoom(roomId)
    await this.rt.scheduleNextAlarm()
    return jsonResponse({ ok: true })
  }

  private async handleRenameMember(roomId: string, request: Request): Promise<Response> {
    const token = parseBearerToken(request.headers.get('authorization'))
    if (!token) return jsonResponse({ error: 'UNAUTHORIZED', message: '缺少有效凭证。' }, 401)
    const member = await authenticateMember(this.rt, roomId, token, 'web')
    if (!member) return jsonResponse({ error: 'UNAUTHORIZED', message: '凭证无效或已失效。' }, 401)
    const body = await request.json().catch(() => ({})) as { displayName?: unknown }
    const result = renameActiveMember(this.rt, roomId, member.member_id, body.displayName)
    if (!result.ok) return jsonResponse({ error: result.error, message: result.message }, result.status)
    await this.rt.scheduleNextAlarm()
    return jsonResponse({ ok: true, displayName: result.displayName })
  }

  private async handleRetest(roomId: string, request: Request): Promise<Response> {
    const token = parseBearerToken(request.headers.get('authorization'))
    if (!token) return jsonResponse({ error: 'UNAUTHORIZED', message: '缺少有效凭证。' }, 401)
    const member = await authenticateMember(this.rt, roomId, token, 'web')
    if (!member) return jsonResponse({ error: 'UNAUTHORIZED', message: '凭证无效或已失效。' }, 401)
    const body = await request.json().catch(() => ({})) as { targetMemberId?: unknown }
    const targetMemberId = typeof body.targetMemberId === 'string' ? body.targetMemberId : undefined
    const result = triggerRetest(this.rt, roomId, member.member_id, targetMemberId)
    if (!result.ok) {
      return jsonResponse({ error: result.error, message: result.message }, result.status)
    }
    await this.rt.scheduleNextAlarm()
    return jsonResponse({ ok: true })
  }

  private async handleWebSocketUpgrade(roomId: string, role: 'web' | 'cli', request: Request): Promise<Response> {
    const room = this.rt.getRoom(roomId)
    if (!room || room.expires_at <= this.rt.now()) {
      if (room) this.rt.destroyRoom(roomId, 'idle-timeout')
      return jsonResponse({ error: 'ROOM_NOT_FOUND', message: '房间不存在或已过期。' }, 404)
    }
    const token = role === 'web'
      ? parseWebWsToken(request.headers.get('sec-websocket-protocol'))
      : parseBearerToken(request.headers.get('authorization'))
    const ipHash = await this.hashIp(readIp(request))
    if (!token) {
      if (!this.rt.checkRateLimit(ipHash, 'auth_fail', AUTH_FAILURE_RATE_LIMIT)) {
        return jsonResponse({ error: 'RATE_LIMITED', message: '鉴权失败次数过多。' }, 429)
      }
      return jsonResponse({ error: 'UNAUTHORIZED', message: '缺少有效的 WebSocket 凭证。' }, 401)
    }
    const member = await authenticateMember(this.rt, roomId, token, role)
    if (!member) {
      if (!this.rt.checkRateLimit(ipHash, 'auth_fail', AUTH_FAILURE_RATE_LIMIT)) {
        return jsonResponse({ error: 'RATE_LIMITED', message: '鉴权失败次数过多。' }, 429)
      }
      return jsonResponse({ error: 'UNAUTHORIZED', message: '凭证无效或已失效。' }, 401)
    }

    if (role === 'web') {
      const [client, server] = this.createPair()
      const attachment: SocketAttachment = { role, roomId, memberId: member.member_id }
      server.serializeAttachment?.(attachment)
      this.rt.ctx.acceptWebSocket(server, [roomId, `${roomId}:${member.member_id}`, `${roomId}:web`, `${roomId}:web:${member.member_id}`])
      this.rt.sendJson(server, { type: 'room_snapshot', snapshot: buildRoomSnapshot(this.rt.sql, room, member.member_id) })
      return this.createUpgradeResponse(client, WS_WEB_SUBPROTOCOL)
    }

    return this.acceptCliSocket(roomId, member)
  }

  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (request.method === 'POST' && pathname === '/rooms') return this.handleCreateRoom(request)
    if (request.method === 'GET' && pathname === '/ws/cli') return this.handleCliTokenUpgrade(request)

    const match = pathname.match(/^\/rooms\/([a-zA-Z0-9_-]{6,32})\/(join|leave|retest|member|ws\/web|ws\/cli)$/)
    if (!match) return jsonResponse({ error: 'NOT_FOUND', message: '接口不存在。' }, 404)
    const roomId = match[1]!
    const action = match[2]
    if (!isValidRoomId(roomId)) return jsonResponse({ error: 'INVALID_ROOM_ID', message: '房间 ID 无效。' }, 400)

    if (request.method === 'POST' && action === 'join') return this.handleJoinRoom(roomId, request)
    if (request.method === 'POST' && action === 'leave') return this.handleLeaveRoom(roomId, request)
    if (request.method === 'PATCH' && action === 'member') return this.handleRenameMember(roomId, request)
    if (request.method === 'POST' && action === 'retest') return this.handleRetest(roomId, request)
    if (request.method === 'GET' && action === 'ws/web') return this.handleWebSocketUpgrade(roomId, 'web', request)
    if (request.method === 'GET' && action === 'ws/cli') return this.handleWebSocketUpgrade(roomId, 'cli', request)
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED', message: '不支持的请求方法。' }, 405)
  }

  async webSocketMessage(ws: HubWebSocketLike, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > MAX_WS_MESSAGE_BYTES) return
    if (message === 'ping') {
      ws.send('pong')
      return
    }
    const attachment = ws.deserializeAttachment?.() as SocketAttachment | undefined
    if (!attachment || attachment.role !== 'cli') return
    const parsed = parseCliMessage(message, attachment.memberId)
    if (!parsed) return
    dispatchCliMessage(this.rt, attachment.roomId, attachment.memberId, parsed)
    await this.rt.scheduleNextAlarm()
  }

  async webSocketClose(ws: HubWebSocketLike): Promise<void> {
    const attachment = ws.deserializeAttachment?.() as SocketAttachment | undefined
    if (!attachment || attachment.role !== 'cli') return
    const remaining = this.rt.ctx.getWebSockets(`${attachment.roomId}:cli:${attachment.memberId}`).filter((s) => s !== ws)
    if (remaining.length === 0) {
      markCliOffline(this.rt, attachment.roomId, attachment.memberId, 'cli-disconnected')
      await this.rt.scheduleNextAlarm()
    }
  }

  async webSocketError(ws: HubWebSocketLike): Promise<void> {
    await this.webSocketClose(ws)
  }

  async alarm(): Promise<void> {
    await this.rt.runAlarmMaintenance()
  }
}
