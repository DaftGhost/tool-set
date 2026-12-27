import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DEFAULT_MAX_MEMBERS, DEFAULT_MAX_ROOMS, REJOIN_GRACE_MS, WS_AUTH_PROTOCOL_PREFIX, WS_WEB_SUBPROTOCOL } from '../shared/constants.ts'
import type { ServerToCliMessage, ServerToWebMessage } from '../shared/protocol.ts'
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
    return this.sent.map((raw) => JSON.parse(raw) as T)
  }
}

function createHarness(initialNow = 1_700_000_000_000) {
  let now = initialNow
  const db = new DatabaseSync(':memory:')
  const sockets = new Set<MockSocket>()
  let lastAlarm: number | null = null
  const serverSockets: MockSocket[] = []

  const state: HubStateLike = {
    storage: {
      sql: {
        exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
          const stmt = db.prepare(query)
          const trimmed = query.trim().toUpperCase()
          if (trimmed.startsWith('SELECT')) {
            return { toArray: () => stmt.all(...(bindings as Array<string | number | null>)) as T[] }
          }
          stmt.run(...(bindings as Array<string | number | null>))
          return { toArray: () => [] as T[] }
        },
      },
      async setAlarm(t: number) { lastAlarm = t },
      async deleteAlarm() { lastAlarm = null },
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

  async function createRoom(displayName = 'Host') {
    const res = await hub.fetch(new Request('https://p2p-diag.internal/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diag-origin': 'https://tools.example.com' },
      body: JSON.stringify({ displayName }),
    }))
    return { status: res.status, data: await res.json() as { roomId: string; memberId: string; webToken: string; cliCommand: string; maxMembers: number } }
  }

  async function joinRoom(roomId: string, displayName: string) {
    const res = await hub.fetch(new Request(`https://p2p-diag.internal/rooms/${roomId}/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diag-origin': 'https://tools.example.com' },
      body: JSON.stringify({ displayName }),
    }))
    return { status: res.status, data: await res.json() as { roomId: string; memberId: string; webToken: string; cliCommand: string; error?: string } }
  }

  function extractCliToken(cliCommand: string): string {
    const match = cliCommand.match(/-t\s+([A-Za-z0-9_-]+)/)
    if (!match) throw new Error('Missing cliToken in command')
    return match[1]!
  }

  async function connectWeb(roomId: string, webToken: string) {
    const res = await hub.fetch(new Request(`https://p2p-diag.internal/rooms/${roomId}/ws/web`, {
      headers: { 'sec-websocket-protocol': `${WS_WEB_SUBPROTOCOL}, ${WS_AUTH_PROTOCOL_PREFIX}${webToken}` },
    }))
    expect(res.status).toBe(101)
    return serverSockets.at(-1)!
  }

  async function connectCli(_roomId: string, cliToken: string) {
    const res = await hub.fetch(new Request('https://p2p-diag.internal/ws/cli', {
      headers: { authorization: `Bearer ${cliToken}` },
    }))
    expect(res.status).toBe(101)
    return serverSockets.at(-1)!
  }

  return {
    hub,
    db,
    advance(ms: number) { now += ms },
    getAlarm() { return lastAlarm },
    createRoom,
    joinRoom,
    extractCliToken,
    connectWeb,
    connectCli,
  }
}

describe('P2pDiagHub single-instance SQLite Durable Object', () => {
  it('enforces max 5 active rooms and max 8 members per room', async () => {
    const h = createHarness()
    let firstRoomId = ''
    for (let i = 0; i < DEFAULT_MAX_ROOMS; i += 1) {
      const created = await h.createRoom(`Host-${i}`)
      expect(created.status).toBe(201)
      if (i === 0) {
        firstRoomId = created.data.roomId
        expect(h.extractCliToken(created.data.cliCommand)).toMatch(/^[A-Za-z0-9_-]{22}$/)
        expect(created.data.cliCommand).not.toMatch(/--room|--server/)
      }
    }
    const overflowRoom = await h.createRoom('Overflow')
    expect(overflowRoom.status).toBe(409)

    for (let i = 1; i < DEFAULT_MAX_MEMBERS; i += 1) {
      const joined = await h.joinRoom(firstRoomId, `P-${i}`)
      expect(joined.status).toBe(201)
    }
    const overflowMember = await h.joinRoom(firstRoomId, 'P-8')
    expect(overflowMember.status).toBe(409)
    expect(overflowMember.data.error).toBe('ROOM_FULL')
  })

  it('rejects duplicate nicknames on join and allows unique rename via PATCH /member', async () => {
    const h = createHarness()
    const room = await h.createRoom('MacBook-WiFi')
    const webHost = await h.connectWeb(room.data.roomId, room.data.webToken)

    const dupJoin = await h.joinRoom(room.data.roomId, '  macbook-wifi ')
    expect(dupJoin.status).toBe(409)
    expect(dupJoin.data.error).toBe('DUPLICATE_DISPLAY_NAME')

    const bob = await h.joinRoom(room.data.roomId, 'Linux-Chrome')
    expect(bob.status).toBe(201)

    const dupRename = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${room.data.roomId}/member`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.data.webToken}` },
      body: JSON.stringify({ displayName: 'MacBook-WiFi' }),
    }))
    expect(dupRename.status).toBe(409)

    const okRename = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${room.data.roomId}/member`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.data.webToken}` },
      body: JSON.stringify({ displayName: 'Studio-PC' }),
    }))
    expect(okRename.status).toBe(200)
    expect(webHost.messages<ServerToWebMessage>().some((m) => m.type === 'member_renamed' && m.memberId === bob.data.memberId && m.displayName === 'Studio-PC')).toBe(true)
  })

  it('keeps member data visible when CLI exits, and hides member immediately on leave', async () => {
    const h = createHarness()
    const room = await h.createRoom('A')
    const b = await h.joinRoom(room.data.roomId, 'B')
    const webA = await h.connectWeb(room.data.roomId, room.data.webToken)
    const cliA = await h.connectCli(room.data.roomId, h.extractCliToken(room.data.cliCommand))
    const cliB = await h.connectCli(room.data.roomId, h.extractCliToken(b.data.cliCommand))

    await h.hub.webSocketMessage(cliA, JSON.stringify({ type: 'cli_hello', cliVersion: '0.1.0', deviceName: 'PC-A', platform: 'linux', arch: 'x64', nodeVersion: '24' }))
    await h.hub.webSocketMessage(cliB, JSON.stringify({ type: 'cli_hello', cliVersion: '0.1.0', deviceName: 'PC-B', platform: 'linux', arch: 'x64', nodeVersion: '24' }))
    expect(webA.messages<ServerToWebMessage>().some((m) => m.type === 'member_renamed')).toBe(false)
    await h.hub.webSocketMessage(cliA, JSON.stringify({
      type: 'candidates_update',
      generation: 1,
      candidates: [{ candidateId: 'a_eth0', ip: '192.168.1.2', port: 40001, family: 4, kind: 'physical', networkLabel: 'eth0' }],
    }))
    await h.hub.webSocketMessage(cliB, JSON.stringify({
      type: 'candidates_update',
      generation: 1,
      candidates: [{ candidateId: 'b_eth0', ip: '192.168.1.3', port: 40002, family: 4, kind: 'physical', networkLabel: 'eth0' }],
    }))

    const assignA = cliA.messages<ServerToCliMessage>().find((m) => m.type === 'probe_assign')
    expect(assignA?.type).toBe('probe_assign')
    if (assignA?.type !== 'probe_assign') return

    const reportA = {
      outboundSentCount: 300,
      outboundRttP50Ms: 14.2,
      inboundReceivedCount: 299,
      inboundJitterAvgMs: 0.9,
      inboundJitterP95Ms: 2.1,
      inboundJitterPeakMs: 4.5,
      inboundJitterSampleCount: 297,
    }
    await h.hub.webSocketMessage(cliA, JSON.stringify({
      type: 'path_result',
      pathKey: assignA.pathKey,
      sessionId: assignA.sessionId,
      generation: assignA.generation,
      outcome: 'reachable',
      report: reportA,
    }))
    // Duplicate report from A before B reports must NOT produce fake 100% lossRate.
    await h.hub.webSocketMessage(cliA, JSON.stringify({
      type: 'path_result',
      pathKey: assignA.pathKey,
      sessionId: assignA.sessionId,
      generation: assignA.generation,
      outcome: 'reachable',
      report: reportA,
    }))
    const partialRow = h.db.prepare('SELECT state, a_to_b_report_json FROM probe_paths WHERE path_key = ?').get(assignA.pathKey) as { state: string; a_to_b_report_json: string }
    expect(partialRow.state).toBe('running')
    expect((JSON.parse(partialRow.a_to_b_report_json) as { lossRate: number | null }).lossRate).toBeNull()

    // B finishes and reports -> path transitions to reachable and lossRate computes cleanly.
    await h.hub.webSocketMessage(cliB, JSON.stringify({
      type: 'path_result',
      pathKey: assignA.pathKey,
      sessionId: assignA.sessionId,
      generation: assignA.generation,
      outcome: 'reachable',
      report: {
        outboundSentCount: 300,
        outboundRttP50Ms: 15.8,
        inboundReceivedCount: 298,
        inboundJitterAvgMs: 1.0,
        inboundJitterP95Ms: 2.4,
        inboundJitterPeakMs: 4.2,
        inboundJitterSampleCount: 296,
      },
    }))

    // CLI disconnects gracefully: member and completed result must stay visible.
    await h.hub.webSocketMessage(cliA, JSON.stringify({ type: 'cli_graceful_disconnect', reason: 'tui-exit' }))
    expect(webA.messages<ServerToWebMessage>().some((m) => m.type === 'member_cli_status' && m.memberId === room.data.memberId && !m.cliConnected)).toBe(true)
    expect(webA.messages<ServerToWebMessage>().some((m) => m.type === 'member_left')).toBe(false)
    const saved = h.db.prepare("SELECT state FROM probe_paths WHERE state = 'reachable'").all()
    expect(saved).toHaveLength(1)

    // Member leaves: immediately hidden via member_left and enters 30s grace window.
    const leaveRes = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${room.data.roomId}/leave`, {
      method: 'POST',
      headers: { authorization: `Bearer ${b.data.webToken}` },
    }))
    expect(leaveRes.status).toBe(200)
    expect(webA.messages<ServerToWebMessage>().some((m) => m.type === 'member_left' && m.memberId === b.data.memberId)).toBe(true)

    // Rejoin within 30s using same normalized device name -> reuses result & skips auto-probe.
    h.advance(10_000)
    const b2 = await h.joinRoom(room.data.roomId, 'B-Rejoined')
    const cliB2 = await h.connectCli(room.data.roomId, h.extractCliToken(b2.data.cliCommand))
    await h.hub.webSocketMessage(cliB2, JSON.stringify({ type: 'cli_hello', cliVersion: '0.1.0', deviceName: '  pc-b  ', platform: 'linux', arch: 'x64', nodeVersion: '24' }))
    const welcomeB2 = cliB2.messages<ServerToCliMessage>().reverse().find((m) => m.type === 'welcome')
    expect(welcomeB2?.type === 'welcome' && welcomeB2.reusedPairsCount).toBe(1)

    // If another leave exceeds 30s, alarm purges it.
    await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${room.data.roomId}/leave`, {
      method: 'POST',
      headers: { authorization: `Bearer ${b2.data.webToken}` },
    }))
    h.advance(REJOIN_GRACE_MS + 1000)
    await h.hub.alarm()
    const leftRows = h.db.prepare("SELECT * FROM members WHERE status = 'left'").all()
    expect(leftRows).toHaveLength(0)
  })

  it('removes DELETE /rooms/:roomId and omits host fields from snapshots', async () => {
    const h = createHarness()
    const created = await h.createRoom('Alice')
    const webWs = await h.connectWeb(created.data.roomId, created.data.webToken)
    const snapshotMsg = webWs.messages<ServerToWebMessage>().find((m) => m.type === 'room_snapshot')
    expect(snapshotMsg?.type).toBe('room_snapshot')
    if (snapshotMsg?.type === 'room_snapshot') {
      expect('hostMemberId' in snapshotMsg.snapshot.roomMeta).toBe(false)
      expect(snapshotMsg.snapshot.members.every((m) => !('isHost' in m))).toBe(true)
    }

    const delRes = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${created.data.roomId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${created.data.webToken}` },
    }))
    expect(delRes.status).toBe(404)
    const count = h.db.prepare('SELECT COUNT(*) AS cnt FROM rooms').get() as { cnt: number }
    expect(count.cnt).toBe(1)
  })

  it('migrates legacy rooms table by dropping host_member_id column', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        max_members INTEGER NOT NULL DEFAULT 8,
        max_concurrency_per_device INTEGER NOT NULL DEFAULT 2,
        host_member_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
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
      getWebSockets() { return [] },
    }
    const hub = new P2pDiagHub(state, {}, { now: () => 1_700_000_000_000 })
    const res = await hub.fetch(new Request('https://p2p-diag.internal/rooms', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diag-origin': 'https://example.com' },
      body: JSON.stringify({ displayName: 'Alice' }),
    }))
    expect(res.status).toBe(201)
  })

  it('refreshes both involved sides for new and retested pairs while leaving unrelated pairs untouched', async () => {
    const h = createHarness()
    const a = await h.createRoom('A')
    const b = await h.joinRoom(a.data.roomId, 'B')
    const c = await h.joinRoom(a.data.roomId, 'C')
    const cliA = await h.connectCli(a.data.roomId, h.extractCliToken(a.data.cliCommand))
    const cliB = await h.connectCli(a.data.roomId, h.extractCliToken(b.data.cliCommand))
    const hello = (d: string) => JSON.stringify({ type: 'cli_hello', cliVersion: '0.1.0', deviceName: d, platform: 'linux', arch: 'x64', nodeVersion: '24' })
    const cand = (id: string, port: number, gen: number) => JSON.stringify({ type: 'candidates_update', generation: gen, candidates: [{ candidateId: id, ip: '192.168.1.2', port, family: 4, kind: 'physical', networkLabel: 'eth0' }] })
    const refs = (ws: MockSocket) => ws.messages<ServerToCliMessage>().filter((m) => m.type === 'refresh_candidates')
    const pairState = (m1: string, m2: string) => (h.db.prepare('SELECT state FROM probe_paths WHERE pair_key = ?').get([m1, m2].sort().join('|')) as { state: string } | undefined)?.state

    await h.hub.webSocketMessage(cliA, hello('PC-A'))
    expect(refs(cliA)).toHaveLength(0)
    await h.hub.webSocketMessage(cliB, hello('PC-B'))
    expect(refs(cliA)).toHaveLength(1)
    expect(refs(cliB)).toHaveLength(1)
    const g1 = refs(cliB)[0]!.type === 'refresh_candidates' ? refs(cliB)[0]!.generation : 1
    await h.hub.webSocketMessage(cliA, cand(`a_g${g1}`, 40001, g1))
    expect(pairState(a.data.memberId, b.data.memberId)).toBeUndefined()
    await h.hub.webSocketMessage(cliB, cand(`b_g${g1}`, 40002, g1))
    expect(pairState(a.data.memberId, b.data.memberId)).toBe('running')
    h.db.exec("UPDATE probe_paths SET state = 'reachable'")

    // C joins: A, B, C refresh for A<->C and B<->C; finished A<->B stays reachable.
    const cliC = await h.connectCli(a.data.roomId, h.extractCliToken(c.data.cliCommand))
    await h.hub.webSocketMessage(cliC, hello('PC-C'))
    const g2 = refs(cliC)[0]!.type === 'refresh_candidates' ? refs(cliC)[0]!.generation : 2
    await h.hub.webSocketMessage(cliA, cand(`a_g${g2}`, 40011, g2))
    await h.hub.webSocketMessage(cliB, cand(`b_g${g2}`, 40012, g2))
    await h.hub.webSocketMessage(cliC, cand(`c_g${g2}`, 40013, g2))
    expect(pairState(a.data.memberId, b.data.memberId)).toBe('reachable')
    expect(pairState(a.data.memberId, c.data.memberId)).toBe('running')
    h.db.exec("UPDATE probe_paths SET state = 'reachable'")

    // Full self retest from A leaves B<->C untouched.
    const fullRes = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${a.data.roomId}/retest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.data.webToken}` }, body: '{}' }))
    expect(fullRes.status).toBe(200)
    expect(pairState(b.data.memberId, c.data.memberId)).toBe('reachable')
    const g3 = refs(cliA).at(-1)!.type === 'refresh_candidates' ? (refs(cliA).at(-1) as { generation: number }).generation : 3
    await h.hub.webSocketMessage(cliA, cand(`a_g${g3}`, 41001, g3))
    await h.hub.webSocketMessage(cliB, cand(`b_g${g3}`, 41002, g3))
    await h.hub.webSocketMessage(cliC, cand(`c_g${g3}`, 41003, g3))
    h.db.exec("UPDATE probe_paths SET state = 'reachable'")

    // Single-pair retest A<->B refreshes ONLY A and B (not C) and waits for both.
    const cRefsBefore = refs(cliC).length
    const pairRes = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${a.data.roomId}/retest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.data.webToken}` }, body: JSON.stringify({ targetMemberId: b.data.memberId }) }))
    expect(pairRes.status).toBe(200)
    expect(refs(cliC)).toHaveLength(cRefsBefore)
    const g4 = refs(cliA).at(-1)!.type === 'refresh_candidates' ? (refs(cliA).at(-1) as { generation: number }).generation : 4
    await h.hub.webSocketMessage(cliA, cand(`a_g${g4}`, 42001, g4))
    expect(pairState(a.data.memberId, b.data.memberId)).toBeUndefined()
    await h.hub.webSocketMessage(cliB, cand(`b_g${g4}`, 42002, g4))
    expect(pairState(a.data.memberId, b.data.memberId)).toBe('running')
    expect(pairState(a.data.memberId, c.data.memberId)).toBe('reachable')
    expect(pairState(b.data.memberId, c.data.memberId)).toBe('reachable')

    // Offline peer rejects single-pair retest with 409.
    await h.hub.webSocketMessage(cliB, JSON.stringify({ type: 'cli_graceful_disconnect', reason: 'tui-exit' }))
    const offRes = await h.hub.fetch(new Request(`https://p2p-diag.internal/rooms/${a.data.roomId}/retest`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.data.webToken}` }, body: JSON.stringify({ targetMemberId: b.data.memberId }) }))
    expect(offRes.status).toBe(409)
  })
})
