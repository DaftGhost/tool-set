import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { ROOM_EMPTY_TTL_MS, ROOM_MAX_TTL_MS, WS_AUTH_PROTOCOL_PREFIX, WS_WEB_SUBPROTOCOL } from '../shared/constants.ts'
import type { ServerToWebMessage } from '../shared/protocol.ts'
import { P2pDiagHub } from './diagHub.ts'
import type { HubStateLike } from './diagHub.ts'

class MockSocket {
  sent: string[] = []
  closed = false
  attachment: unknown = null
  tags: string[] = []

  send(data: string) { this.sent.push(data) }
  close() { this.closed = true }
  serializeAttachment(value: unknown) { this.attachment = value }
  deserializeAttachment() { return this.attachment }
  messages<T = Record<string, unknown>>(): T[] {
    return this.sent.filter((raw) => raw.startsWith('{')).map((raw) => JSON.parse(raw) as T)
  }
}

function createHarness(initialNow = 1_700_000_000_000) {
  let now = initialNow
  const db = new DatabaseSync(':memory:')
  const sockets = new Set<MockSocket>()
  const serverSockets: MockSocket[] = []

  const state: HubStateLike = {
    storage: {
      sql: {
        exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
          const stmt = db.prepare(query)
          if (query.trim().toUpperCase().startsWith('SELECT')) {
            return { toArray: () => stmt.all(...(bindings as Array<string | number | null>)) as T[] }
          }
          stmt.run(...(bindings as Array<string | number | null>))
          return { toArray: () => [] as T[] }
        },
      },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    acceptWebSocket(ws, tags = []) {
      const socket = ws as unknown as MockSocket
      socket.tags = tags
      sockets.add(socket)
    },
    getWebSockets(tag) {
      return [...sockets].filter((socket) => !socket.closed && (!tag || socket.tags.includes(tag)))
    },
  }

  const hub = new P2pDiagHub(state, {}, {
    now: () => now,
    createPair: () => {
      const client = new MockSocket()
      const server = new MockSocket()
      serverSockets.push(server)
      return [client, server]
    },
    createUpgradeResponse: (client) => ({ status: 101, webSocket: client } as unknown as Response),
  })

  const createRoom = async (displayName = 'Alice') => {
    const res = await hub.fetch(new Request('https://p2p-diag.internal/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diag-origin': 'https://example.com' },
      body: JSON.stringify({ displayName }),
    }))
    return res.json() as Promise<{ roomId: string; memberId: string; webToken: string; expiresAt: number }>
  }

  const joinRoom = async (roomId: string, displayName: string) => {
    const res = await hub.fetch(new Request(`https://p2p-diag.internal/rooms/${roomId}/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diag-origin': 'https://example.com' },
      body: JSON.stringify({ displayName }),
    }))
    return res.json() as Promise<{ roomId: string; memberId: string; webToken: string; expiresAt: number }>
  }

  const leaveRoom = (roomId: string, webToken: string) => hub.fetch(new Request(`https://p2p-diag.internal/rooms/${roomId}/leave`, {
    method: 'POST',
    headers: { authorization: `Bearer ${webToken}` },
  }))

  const connectWeb = async (roomId: string, webToken: string) => {
    await hub.fetch(new Request(`https://p2p-diag.internal/rooms/${roomId}/ws/web`, {
      headers: { 'sec-websocket-protocol': `${WS_WEB_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}${webToken}` },
    }))
    return serverSockets.at(-1)!
  }

  const roomCount = () => (db.prepare('SELECT COUNT(*) AS cnt FROM rooms').get() as { cnt: number }).cnt
  return { hub, db, advance: (ms: number) => { now += ms }, createRoom, joinRoom, leaveRoom, connectWeb, roomCount }
}

describe('P2pDiagHub room TTL and heartbeat lifecycle', () => {
  it('keeps occupied rooms alive until 2h absolute cap and replies pong to ping', async () => {
    const h = createHarness()
    const created = await h.createRoom('Alice')
    const webWs = await h.connectWeb(created.roomId, created.webToken)

    await h.hub.webSocketMessage(webWs, 'ping')
    expect(webWs.sent).toContain('pong')

    h.advance(ROOM_EMPTY_TTL_MS + 10_000)
    await h.hub.alarm()
    expect(webWs.closed).toBe(false)
    expect(h.roomCount()).toBe(1)

    h.advance(ROOM_MAX_TTL_MS - ROOM_EMPTY_TTL_MS - 20_000)
    await h.hub.alarm()
    expect(webWs.closed).toBe(false)

    h.advance(20_000)
    await h.hub.alarm()
    expect(webWs.closed).toBe(true)
    expect(webWs.messages<ServerToWebMessage>().some((m) => m.type === 'room_closed' && m.reason === 'expired')).toBe(true)
    expect(h.roomCount()).toBe(0)
  })

  it('destroys empty room 5m after last explicit leave and cancels countdown on rejoin', async () => {
    const h = createHarness()
    const created = await h.createRoom('Alice')
    await h.leaveRoom(created.roomId, created.webToken)

    // Rejoin before 5m elapses cancels short countdown and restores 2h cap from created_at.
    h.advance(ROOM_EMPTY_TTL_MS - 10_000)
    await h.hub.alarm()
    expect(h.roomCount()).toBe(1)
    const rejoined = await h.joinRoom(created.roomId, 'Bob')
    h.advance(ROOM_EMPTY_TTL_MS + 10_000)
    await h.hub.alarm()
    expect(h.roomCount()).toBe(1)

    // Last member leaves explicitly -> expires 5m later.
    await h.leaveRoom(created.roomId, rejoined.webToken)
    h.advance(ROOM_EMPTY_TTL_MS - 1000)
    await h.hub.alarm()
    expect(h.roomCount()).toBe(1)
    h.advance(2000)
    await h.hub.alarm()
    expect(h.roomCount()).toBe(0)
  })
})
