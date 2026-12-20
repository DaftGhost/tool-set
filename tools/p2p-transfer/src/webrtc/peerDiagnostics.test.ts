import { describe, expect, it } from 'vitest'
import { MANUAL_WAIT_TIMEOUT_MESSAGE } from './peerConnectionConfig.ts'
import { diagnosePeerFailure } from './peerDiagnostics.ts'

function createMockPc(opts: {
  stats?: Array<Record<string, unknown>>
  iceConnectionState?: string
  localSdp?: string
  remoteSdp?: string
}): RTCPeerConnection {
  const map = new Map<string, Record<string, unknown>>()
  for (const [index, entry] of (opts.stats ?? []).entries()) {
    map.set(String(index), entry)
  }
  return {
    iceConnectionState: opts.iceConnectionState ?? 'checking',
    localDescription: opts.localSdp ? { type: 'offer', sdp: opts.localSdp } : null,
    remoteDescription: opts.remoteSdp ? { type: 'answer', sdp: opts.remoteSdp } : null,
    getStats: async () => map as unknown as RTCStatsReport,
  } as unknown as RTCPeerConnection
}

describe('diagnosePeerFailure', () => {
  it('returns wait timeout message directly when trigger is wait-timeout', async () => {
    const result = await diagnosePeerFailure(null, { mode: 'manual', slot: 'B', trigger: 'wait-timeout' })
    expect(result).toBe(MANUAL_WAIT_TIMEOUT_MESSAGE)
  })

  it('reports DTLS/SCTP handshake failure when ICE succeeded', async () => {
    const pc = createMockPc({
      stats: [{ type: 'candidate-pair', state: 'succeeded', requestsSent: 2, responsesReceived: 2 }],
    })
    const result = await diagnosePeerFailure(pc, { mode: 'manual', slot: 'A', trigger: 'connection-failed' })
    expect(result).toContain('DTLS/SCTP')
  })

  it('reports missing local candidates', async () => {
    const pc = createMockPc({
      stats: [{ type: 'remote-candidate', address: '192.168.1.2', candidateType: 'host' }],
    })
    const result = await diagnosePeerFailure(pc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })
    expect(result).toContain('未能获取本机可用网络地址')
  })

  it('reports missing remote candidates', async () => {
    const pc = createMockPc({
      stats: [{ type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' }],
    })
    const result = await diagnosePeerFailure(pc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })
    expect(result).toContain('未收到对方的可用网络地址')

    const resultB = await diagnosePeerFailure(pc, { mode: 'manual', slot: 'B', trigger: 'ice-failed' })
    expect(resultB).toBe(MANUAL_WAIT_TIMEOUT_MESSAGE)
  })

  it('distinguishes mDNS, IP family mismatch, and generic UDP send failures when requestsSent is 0', async () => {
    const mdnsPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '550e8400-e29b-41d4-a716-446655440000.local', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 0, responsesReceived: 0 },
      ],
    })
    expect(await diagnosePeerFailure(mdnsPc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })).toContain('mDNS')

    const mismatchPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '2001:db8::1', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 0, responsesReceived: 0 },
      ],
    })
    expect(await diagnosePeerFailure(mismatchPc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })).toContain('地址族不兼容')

    const udpPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '192.168.1.9', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 0, responsesReceived: 0 },
      ],
    })
    expect(await diagnosePeerFailure(udpPc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })).toContain('UDP')
  })

  it('distinguishes srflx NAT/firewall drops from host-only LAN drops when responsesReceived is 0', async () => {
    const srflxPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '203.0.113.8', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 7, responsesReceived: 0 },
      ],
    })
    const srflxResult = await diagnosePeerFailure(srflxPc, { mode: 'manual', slot: 'A', trigger: 'connect-timeout' })
    expect(srflxResult).toContain('7 次')
    expect(srflxResult).toContain('NAT')

    const hostPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '192.168.1.9', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 5, responsesReceived: 0 },
      ],
    })
    const hostResult = await diagnosePeerFailure(hostPc, { mode: 'manual', slot: 'A', trigger: 'connect-timeout' })
    expect(hostResult).toContain('5 次')
    expect(hostResult).toContain('AP 隔离')
  })

  it('reports asymmetric/symmetric NAT when responses were received but negotiation failed', async () => {
    const pc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
        { type: 'remote-candidate', address: '203.0.113.8', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 4, responsesReceived: 2 },
      ],
    })
    const result = await diagnosePeerFailure(pc, { mode: 'manual', slot: 'A', trigger: 'ice-failed' })
    expect(result).toContain('对称型 NAT')
  })
})
