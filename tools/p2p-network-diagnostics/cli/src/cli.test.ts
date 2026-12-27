import dgram from 'node:dgram'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyInterface, isExcludedAddress } from './network.ts'
import { runUdpPathProbe } from './probeEngine.ts'
import { DiagRoomClient } from './roomClient.ts'
import { LocalTempStorage } from './storage.ts'
import { parseStunBindingResponse } from './stun.ts'
import { renderTuiFrame, TerminalTui } from './tui.ts'
import { decodeUdpPacket, encodeUdpPacket, PacketType } from './udpPacket.ts'

async function bindLoopback(): Promise<dgram.Socket> {
  const socket = dgram.createSocket('udp4')
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve))
  return socket
}

describe('CLI network, STUN, UDP probe, storage, and TUI', () => {
  it('classifies interfaces cleanly without inferring relays', () => {
    expect(isExcludedAddress('127.0.0.1', 4, false)).toBe(true)
    expect(isExcludedAddress('169.254.1.2', 4, false)).toBe(true)
    expect(isExcludedAddress('fe80::1', 6, false)).toBe(true)
    expect(isExcludedAddress('192.168.1.5', 4, false)).toBe(false)
    expect(classifyInterface('eth0', '192.168.1.5', 4).kind).toBe('physical')
    expect(classifyInterface('wg0', '10.0.0.2', 4).kind).toBe('vpn')
    expect(classifyInterface('tailscale0', '100.64.0.5', 4).kind).toBe('virtual-lan')
    expect(classifyInterface('utun3', '10.8.0.2', 4).networkLabel).not.toMatch(/中继|relay/i)
  })

  it('parses RFC 5389 XOR-MAPPED-ADDRESS STUN binding responses', () => {
    const txId = Buffer.from('0102030405060708090a0b0c', 'hex')
    const cookie = 0x2112a442
    const packet = Buffer.alloc(32)
    packet.writeUInt16BE(0x0101, 0)
    packet.writeUInt16BE(12, 2)
    packet.writeUInt32BE(cookie, 4)
    txId.copy(packet, 8)
    packet.writeUInt16BE(0x0020, 20)
    packet.writeUInt16BE(8, 22)
    packet.writeUInt8(0x00, 24)
    packet.writeUInt8(0x01, 25)
    packet.writeUInt16BE(45678 ^ (cookie >>> 16), 26)
    const ipBytes = [203, 0, 113, 9]
    const cookieBuf = Buffer.alloc(4)
    cookieBuf.writeUInt32BE(cookie, 0)
    for (let i = 0; i < 4; i += 1) packet.writeUInt8(ipBytes[i]! ^ cookieBuf[i]!, 28 + i)
    expect(parseStunBindingResponse(packet, txId)).toEqual({ ip: '203.0.113.9', port: 45678, family: 4 })
  })

  it('encodes and decodes UDP packets and drops mismatched sessionIds', () => {
    const buf = encodeUdpPacket({
      type: PacketType.PROBE,
      sessionId: 0x123456789abcdef0n,
      direction: 0,
      seq: 42,
      senderMonotonicUs: 999_000n,
      totalLength: 128,
    })
    expect(buf.length).toBe(128)
    expect(decodeUdpPacket(buf, 0x123456789abcdef0n)?.seq).toBe(42)
    expect(decodeUdpPacket(buf, 0x0000000000000001n)).toBeNull()
  })

  it('runs a real loopback two-phase UDP probe and computes symmetric EndpointPathReport', async () => {
    const sockA = await bindLoopback()
    const sockB = await bindLoopback()
    const ctrl = new AbortController()
    try {
      const addrA = sockA.address()
      const addrB = sockB.address()
      const config = {
        packetCount: 12,
        payloadMinBytes: 64,
        payloadMaxBytes: 256,
        intervalMinMs: 2,
        intervalMaxMs: 5,
        packetTimeoutMs: 500,
        connectivityTimeoutMs: 2000,
      }
      const [resA, resB] = await Promise.all([
        runUdpPathProbe({
          pathKey: 'a:l0|b:l0',
          sessionId: '0123456789abcdef',
          role: 'initiator',
          peerDisplayName: 'B',
          localCandidateLabel: 'lo',
          localSocket: sockA,
          remoteCandidate: { candidateId: 'b_l0', memberId: 'b', generation: 1, ip: '127.0.0.1', port: addrB.port, family: 4, kind: 'physical', networkLabel: 'lo' },
          config,
          signal: ctrl.signal,
        }),
        runUdpPathProbe({
          pathKey: 'a:l0|b:l0',
          sessionId: '0123456789abcdef',
          role: 'responder',
          peerDisplayName: 'A',
          localCandidateLabel: 'lo',
          localSocket: sockB,
          remoteCandidate: { candidateId: 'a_l0', memberId: 'a', generation: 1, ip: '127.0.0.1', port: addrA.port, family: 4, kind: 'physical', networkLabel: 'lo' },
          config,
          signal: ctrl.signal,
        }),
      ])
      expect(resA.outcome).toBe('reachable')
      expect(resB.outcome).toBe('reachable')
      expect(resA.report?.outboundSentCount).toBe(12)
      expect(resA.report?.outboundRttP50Ms).not.toBeNull()
      expect(resB.report?.inboundReceivedCount).toBe(12)
    } finally {
      sockA.close()
      sockB.close()
    }
  })

  it('persists batches/logs locally and tolerates deleted temp files', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'p2p-diag-storage-'))
    try {
      const storage = new LocalTempStorage(tmpDir)
      await storage.init()
      storage.log('INFO', 'hello test')
      await storage.saveBatchPath('r_test', 1, {
        pathKey: 'a:l0|b:l0',
        peerDisplayName: 'B',
        localCandidateLabel: 'eth0',
        remoteLabel: 'eth0',
        outcome: 'reachable',
      }, [{ direction: 'outbound', seq: 0, payloadBytes: 128, sendMonotonicUs: '1', recvMonotonicUs: '2000', rttMs: 2, timedOut: false }])
      const listed = await storage.listBatches()
      expect(listed.summaries).toHaveLength(1)
      await storage.close()
      await fsp.rm(storage.runLogPath, { force: true })
      const tail = await storage.readLogFileTail(10)
      expect(tail.notice).toBeTruthy()
      expect(tail.lines.some((line) => line.includes('hello test'))).toBe(true)
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('renders TUI with progress bars and current member count without N/8', () => {
    const frame = renderTuiFrame({
      version: '0.1.0',
      roomId: 'r_abc123',
      displayName: 'Player-A',
      deviceName: 'MacBook',
      memberCount: 4,
      wsStatus: 'connected',
      reusedPairsCount: 0,
      completedPathsInBatch: 3,
      totalPathsInBatch: 6,
      activeProbes: [{ pathKey: 'p1', peerDisplayName: 'Player-B', routeLabel: 'eth0 ↔ wg0', phase: 'sampling', sentCount: 150, totalCount: 300 }],
      activeView: 'status',
      batches: [],
      logs: [],
      logScrollOffset: 0,
    }, 84)
    expect(frame).toContain('当前成员: 4 人')
    expect(frame).not.toContain('4/8')
    expect(frame).toContain('150/300')
    expect(frame).toContain('█')
  })

  it('closes promptly even when WebSocket handshake never completes and stops TUI cleanly', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'p2p-diag-close-'))
    const storage = new LocalTempStorage(tmpDir)
    await storage.init()
    const client = new DiagRoomClient({
      serverOrigin: 'https://example.invalid',
      cliToken: 'ybr28EL9g3_nunGO8z6Z4w',
      storage,
      onStateChange: () => {},
      onRoomClosed: () => {},
    })
    const listeners = new Map<string, () => void>()
    const fakeWs = {
      readyState: WebSocket.CONNECTING,
      send() {},
      close() {},
      addEventListener(event: string, fn: () => void) { listeners.set(event, fn) },
    }
    ;(client as unknown as { ws: unknown }).ws = fakeWs

    const tui = new TerminalTui({
      version: '0.1.1',
      roomId: 'r_test',
      displayName: 'A',
      deviceName: 'pc',
      memberCount: 1,
      wsStatus: 'connecting',
      reusedPairsCount: 0,
      completedPathsInBatch: 0,
      totalPathsInBatch: 0,
      activeProbes: [],
      activeView: 'status',
      batches: [],
      logs: [],
      logScrollOffset: 0,
    }, { onRetest: () => {}, onRefreshResults: () => {}, onRefreshLogs: () => {}, onExit: () => {} })
    tui.start()

    const started = Date.now()
    await client.close('tui-exit')
    expect(Date.now() - started).toBeLessThan(600)
    tui.stop()
    await storage.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  })
})
