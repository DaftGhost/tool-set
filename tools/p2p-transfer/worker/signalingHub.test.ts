import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  maxActiveRooms,
  reconnectGraceMs,
  roomMaxLifetimeMs,
  roomWaitTtlMs,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_SUBPROTOCOL,
  wsAuthFailureRateLimit,
  wsMessageRateLimit,
} from '../src/protocol/signalingTypes.ts'
import { handleSignalingRequest } from './signalingApi.ts'
import type { HubStateLike } from './signalingHub.ts'
import { P2pSignalingHub } from './signalingHub.ts'

class MockSocket {
  sent: string[] = []
  closed = false
  attachment: unknown = null
  tags: string[] = []

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.closed = true
  }

  serializeAttachment(value: unknown) {
    this.attachment = value
  }

  deserializeAttachment() {
    return this.attachment
  }

  parsedMessages() {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
  }
}

function createHarness(initialNow = 1_700_000_000_000) {
  let now = initialNow
  const db = new DatabaseSync(':memory:')
  const sockets = new Set<MockSocket>()
  let lastAlarm: number | null = null
  let createdServerSockets: MockSocket[] = []

  const state: HubStateLike = {
    storage: {
      sql: {
        exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
          const stmt = db.prepare(query)
          const trimmed = query.trim().toUpperCase()
          if (trimmed.startsWith('SELECT')) {
            const rows = stmt.all(...(bindings as Array<string | number | null>)) as T[]
            return { toArray: () => rows }
          }
          stmt.run(...(bindings as Array<string | number | null>))
          return { toArray: () => [] as T[] }
        },
      },
      async setAlarm(scheduledTime: number) {
        lastAlarm = scheduledTime
      },
      async deleteAlarm() {
        lastAlarm = null
      },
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

  const hub = new P2pSignalingHub(state, {}, {
    now: () => now,
    createPair: () => {
      const client = new MockSocket()
      const server = new MockSocket()
      createdServerSockets.push(server)
      return [client, server]
    },
    createUpgradeResponse: (client) => ({ status: 101, webSocket: client } as unknown as Response),
  })

  return {
    hub,
    db,
    advance(ms: number) {
      now += ms
    },
    getAlarm() {
      return lastAlarm
    },
    popServerSocket() {
      return createdServerSockets.pop()!
    },
  }
}

function makeRequest(path: string, init: RequestInit = {}, ip = '1.2.3.4') {
  const headers = new Headers(init.headers)
  headers.set('cf-connecting-ip', ip)
  return new Request(`https://p2p-signaling.internal${path}`, { ...init, headers })
}

async function createAndParse(hub: P2pSignalingHub, ip: string) {
  const response = await hub.fetch(makeRequest('/rooms', { method: 'POST' }, ip))
  const body = await response.json() as { code: string; slot: 'A'; peerToken: string; expiresAt: number; error?: string }
  return { status: response.status, body }
}

describe('P2pSignalingHub', () => {
  it('creates a room, joins once as slot B, and rejects a third peer', async () => {
    const { hub } = createHarness()
    const created = await createAndParse(hub, '10.0.0.1')
    expect(created.status).toBe(201)
    expect(created.body.code).toMatch(/^\d{6}$/)
    expect(created.body.slot).toBe('A')

    const joinRes = await hub.fetch(makeRequest(`/rooms/${created.body.code}/join`, { method: 'POST' }, '10.0.0.2'))
    expect(joinRes.status).toBe(200)
    const joinBody = await joinRes.json() as { slot: string; peerToken: string }
    expect(joinBody.slot).toBe('B')

    const thirdRes = await hub.fetch(makeRequest(`/rooms/${created.body.code}/join`, { method: 'POST' }, '10.0.0.3'))
    expect(thirdRes.status).toBe(409)
  })

  it('enforces global 10-pair cap and returns 503 HUB_FULL', async () => {
    const { hub } = createHarness()
    for (let i = 0; i < maxActiveRooms; i += 1) {
      const ip = `198.51.100.${i + 1}`
      const created = await createAndParse(hub, ip)
      expect(created.status).toBe(201)
    }

    const overflow = await createAndParse(hub, '203.0.113.50')
    expect(overflow.status).toBe(503)
    expect(overflow.body.error).toBe('HUB_FULL')
  })

  it('rate limits excessive room creation and failed join attempts per IP', async () => {
    const { hub } = createHarness()
    for (let i = 0; i < 5; i += 1) {
      const res = await createAndParse(hub, '192.0.2.10')
      expect(res.status).toBe(201)
    }
    const blockedCreate = await createAndParse(hub, '192.0.2.10')
    expect(blockedCreate.status).toBe(429)

    for (let i = 0; i < 10; i += 1) {
      const res = await hub.fetch(makeRequest('/rooms/999999/join', { method: 'POST' }, '192.0.2.20'))
      expect(res.status).toBe(404)
    }
    const blockedJoin = await hub.fetch(makeRequest('/rooms/999999/join', { method: 'POST' }, '192.0.2.20'))
    expect(blockedJoin.status).toBe(429)
  })

  it('expires waiting rooms after 5 minutes via alarm cleanup', async () => {
    const harness = createHarness()
    const created = await createAndParse(harness.hub, '10.0.1.1')
    expect(harness.getAlarm()).toBe(created.body.expiresAt)

    harness.advance(roomWaitTtlMs + 1)
    await harness.hub.alarm()

    const res = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/join`, { method: 'POST' }, '10.0.1.2'))
    expect(res.status).toBe(404)
  })

  it('supports reconnect within 60-second grace period and cleans up after grace timeout', async () => {
    const harness = createHarness()
    const created = await createAndParse(harness.hub, '10.0.2.1')
    const joinRes = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/join`, { method: 'POST' }, '10.0.2.2'))
    const joined = await joinRes.json() as { peerToken: string }

    const wsHeadersA = { upgrade: 'websocket', 'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}${created.body.peerToken}` }
    const wsHeadersB = { upgrade: 'websocket', 'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}${joined.peerToken}` }
    await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersA }, '10.0.2.1'))
    const serverA = harness.popServerSocket()

    await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersB }, '10.0.2.2'))
    const serverB = harness.popServerSocket()

    // Query-string token auth must be rejected.
    const queryTokenRes = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws?token=${created.body.peerToken}`, { headers: { upgrade: 'websocket' } }, '10.0.2.1'))
    expect(queryTokenRes.status).toBe(403)

    // Forward valid signal and strip unexpected fields
    await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'offer', payload: { type: 'offer', sdp: 'v=0\r\na=mid:0', extra: 'drop-me' } }))
    const forwardedOffer = serverB.parsedMessages().find((m) => m.type === 'signal' && m.signalType === 'offer')
    expect(forwardedOffer).toBeDefined()
    expect((forwardedOffer!.payload as Record<string, unknown>).extra).toBeUndefined()

    // Reject unsupported signal or invalid SDP/ICE payload
    await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'chat', text: 'forbidden' }))
    expect(serverA.parsedMessages().some((m) => m.type === 'error' && m.error === 'UNSUPPORTED_SIGNAL')).toBe(true)
    await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'offer', payload: { type: 'offer', sdp: 'not-sdp' } }))
    expect(serverA.parsedMessages().filter((m) => m.type === 'error' && m.error === 'UNSUPPORTED_SIGNAL')).toHaveLength(2)

    // Simulate A disconnect and reconnect within grace
    serverA.close()
    await harness.hub.webSocketClose(serverA)
    expect(serverB.parsedMessages().some((m) => m.type === 'peer-status' && m.peerOnline === false)).toBe(true)

    harness.advance(reconnectGraceMs - 5_000)
    await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersA }, '10.0.2.1'))
    const serverA2 = harness.popServerSocket()
    expect(serverA2.parsedMessages().some((m) => m.type === 'welcome' && m.peerOnline === true)).toBe(true)

    // Simulate final disconnect exceeding grace
    serverA2.close()
    await harness.hub.webSocketClose(serverA2)
    harness.advance(reconnectGraceMs + 1)
    await harness.hub.alarm()
    expect(serverB.closed).toBe(true)
  })

  it('rate limits excessive WS messages and auth failures and expires rooms at 2h max lifetime', async () => {
    const harness = createHarness()
    const created = await createAndParse(harness.hub, '10.0.3.1')
    const wsHeadersA = { upgrade: 'websocket', 'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}${created.body.peerToken}` }
    const wsHeadersBad = { upgrade: 'websocket', 'sec-websocket-protocol': `${WS_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}0000000000000000` }
    await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersA }, '10.0.3.1'))
    const serverA = harness.popServerSocket()

    // Reject non-candidate garbage strings on ICE signal before hitting rate limit.
    await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'ice', payload: { candidate: 'not-a-candidate' } }))
    expect(serverA.parsedMessages().some((m) => m.type === 'error' && m.error === 'UNSUPPORTED_SIGNAL')).toBe(true)

    for (let i = 0; i < wsMessageRateLimit.limit; i += 1) {
      await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'ice', payload: { candidate: 'candidate:1 1 udp 100 192.0.2.1 5000 typ host' } }))
    }
    await harness.hub.webSocketMessage(serverA, JSON.stringify({ type: 'ice', payload: { candidate: 'candidate:2 1 udp 100 192.0.2.1 5001 typ host' } }))
    expect(serverA.parsedMessages().some((m) => m.type === 'error' && m.error === 'RATE_LIMITED')).toBe(true)

    for (let i = 0; i < wsAuthFailureRateLimit.limit; i += 1) {
      const bad = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersBad }, '10.0.3.99'))
      expect(bad.status).toBe(403)
    }
    const blocked = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/ws`, { headers: wsHeadersBad }, '10.0.3.99'))
    expect(blocked.status).toBe(429)

    // Delete room explicitly with valid peer token.
    const badDel = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}`, { method: 'DELETE', headers: { 'x-peer-token': 'nope' } }, '10.0.3.1'))
    expect(badDel.status).toBe(403)
    const okDel = await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}`, { method: 'DELETE', headers: { 'x-peer-token': created.body.peerToken } }, '10.0.3.1'))
    expect(okDel.status).toBe(200)
    expect(serverA.closed).toBe(true)

    // 2h max lifetime cleanup.
    const room2 = await createAndParse(harness.hub, '10.0.4.1')
    await harness.hub.fetch(makeRequest(`/rooms/${room2.body.code}/join`, { method: 'POST' }, '10.0.4.2'))
    harness.advance(roomMaxLifetimeMs + 1)
    await harness.hub.alarm()
    const afterMax = await harness.hub.fetch(makeRequest(`/rooms/${room2.body.code}/join`, { method: 'POST' }, '10.0.4.3'))
    expect(afterMax.status).toBe(404)
  })

  it('stores only salted HMAC hashes of IPs in SQLite and rejects cross-origin signaling requests', async () => {
    const harness = createHarness()
    const rawIpA = '203.0.113.42'
    const rawIpB = '198.51.100.77'
    const created = await createAndParse(harness.hub, rawIpA)
    await harness.hub.fetch(makeRequest(`/rooms/${created.body.code}/join`, { method: 'POST' }, rawIpB))

    const roomRows = harness.db.prepare('SELECT slot_a_ip, slot_b_ip FROM rooms').all() as Array<{ slot_a_ip: string; slot_b_ip: string }>
    const rateRows = harness.db.prepare('SELECT ip FROM rate_events').all() as Array<{ ip: string }>
    expect(JSON.stringify(roomRows)).not.toContain(rawIpA)
    expect(JSON.stringify(roomRows)).not.toContain(rawIpB)
    expect(JSON.stringify(rateRows)).not.toContain(rawIpA)
    expect(roomRows[0]!.slot_a_ip).toMatch(/^[0-9a-f]{32}$/)

    const captured: { headers: Headers | null } = { headers: null }
    const stub = {
      fetch: async (req: Request) => {
        captured.headers = req.headers
        return new Response('ok', { status: 200 })
      },
    }
    const hubNs = { idFromName: () => 'id', get: () => stub }

    const crossSite = await handleSignalingRequest(new Request('https://example.com/tools/p2p-transfer/api/rooms', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    }), { hub: hubNs })
    expect(crossSite?.status).toBe(403)
    expect(crossSite?.headers.get('x-frame-options')).toBe('DENY')

    const secFetchCross = await handleSignalingRequest(new Request('https://example.com/tools/p2p-transfer/api/rooms', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site' },
    }), { hub: hubNs })
    expect(secFetchCross?.status).toBe(403)

    const sameOrigin = await handleSignalingRequest(new Request('https://example.com/tools/p2p-transfer/api/rooms', {
      method: 'POST',
      headers: {
        origin: 'https://example.com',
        cookie: 'session=secret',
        authorization: 'Bearer topsecret',
        'x-forwarded-for': '9.9.9.9',
      },
    }), { hub: hubNs })
    expect(sameOrigin?.status).toBe(200)
    expect(captured.headers?.get('cookie')).toBeNull()
    expect(captured.headers?.get('authorization')).toBeNull()
    expect(captured.headers?.get('x-forwarded-for')).toBeNull()

    const localDevProxy = await handleSignalingRequest(new Request('http://127.0.0.1:5173/tools/p2p-transfer/api/rooms', {
      method: 'POST',
      headers: { origin: 'http://192.168.5.14:5173' },
    }), { hub: hubNs })
    expect(localDevProxy?.status).toBe(200)
  })

  it('upgrades a legacy rooms table missing max_expires_at cleanly', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE rooms (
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
      acceptWebSocket() {},
      getWebSockets: () => [],
    }
    const upgradedHub = new P2pSignalingHub(state, {})
    const res = await upgradedHub.fetch(makeRequest('/rooms', { method: 'POST' }, '10.0.9.1'))
    expect(res.status).toBe(201)
  })
})
