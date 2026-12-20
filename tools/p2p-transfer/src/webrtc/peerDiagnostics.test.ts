import { describe, expect, it } from 'vitest'
import { MANUAL_WAIT_TIMEOUT_MESSAGE } from './peerConnectionConfig.ts'
import { CandidateTracker, diagnosePeerFailure, diagnosePeerFailureDetailed, parseCandidateLine } from './peerDiagnostics.ts'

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

describe('CandidateTracker and parseCandidateLine', () => {
  it('parses usable candidates, deduplicates them, and filters loopback/link-local addresses', () => {
    expect(parseCandidateLine('candidate:1 1 udp 2122260223 127.0.0.1 40000 typ host')).toBeNull()
    expect(parseCandidateLine('a=candidate:2 1 udp 2122260223 fe80::1 40001 typ host')).toBeNull()
    expect(parseCandidateLine('candidate:3 1 udp 2122260223 169.254.1.2 40002 typ host')).toBeNull()
    expect(parseCandidateLine('candidate:4 1 udp 2122260223 ::1 40003 typ host')).toBeNull()
    expect(parseCandidateLine('candidate:5 1 udp 2122260223 550e8400-e29b-41d4-a716-446655440000.local 50000 typ host')).toEqual({
      address: '550e8400-e29b-41d4-a716-446655440000.local',
      candidateType: 'host',
    })

    const tracker = new CandidateTracker()
    tracker.recordLocalLine('candidate:1 1 udp 2122260223 192.168.5.14 50000 typ host')
    tracker.recordLocalSdp([
      'v=0',
      'a=candidate:1 1 udp 2122260223 192.168.5.14 50000 typ host',
      'a=candidate:2 1 udp 1686052607 203.0.113.8 50001 typ srflx raddr 0.0.0.0 rport 0',
      'a=candidate:3 1 udp 2122260223 127.0.0.1 50002 typ host',
    ].join('\r\n'))
    tracker.recordRemoteLine('candidate:1 1 udp 2122260223 550e8400-e29b-41d4-a716-446655440000.local 50003 typ host')
    tracker.recordRemoteLine('candidate:2 1 udp 2122260223 550e8400-e29b-41d4-a716-446655440000.local 50004 typ host')

    const snap = tracker.snapshot()
    expect(snap.local).toHaveLength(2)
    expect(snap.remote).toHaveLength(1)
  })
})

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

  it('distinguishes truly missing remote candidates from unresolved mDNS .local candidates omitted by getStats', async () => {
    const trulyMissingPc = createMockPc({
      stats: [{ type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' }],
    })
    const missingResult = await diagnosePeerFailure(trulyMissingPc, { mode: 'online', slot: 'A', trigger: 'connect-timeout' })
    expect(missingResult).toContain('确实未收到对方的任何网络候选地址')
    expect(missingResult).toContain('1 个私网 IPv4')

    const resultB = await diagnosePeerFailure(trulyMissingPc, { mode: 'manual', slot: 'B', trigger: 'ice-failed' })
    expect(resultB).toBe(MANUAL_WAIT_TIMEOUT_MESSAGE)

    // Chromium omits unresolved .local remote-candidate and candidate-pair from getStats().
    const unresolvedMdnsPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'local-candidate', address: '203.0.113.8', candidateType: 'srflx' },
      ],
    })
    const mdnsResult = await diagnosePeerFailure(unresolvedMdnsPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
      observed: {
        local: [{ address: '192.168.5.14', candidateType: 'host' }],
        remote: [{ address: '550e8400-e29b-41d4-a716-446655440000.local', candidateType: 'host' }],
      },
    })
    expect(mdnsResult).toContain('mDNS')
    expect(mdnsResult).toContain('UDP 5353')
    expect(mdnsResult).toContain('1 个 .local')
    expect(mdnsResult).not.toContain('确实未收到')
  })

  it('reports IP family mismatch and generic unpaired remote candidates when getStats has no pairs', async () => {
    const mismatchPc = createMockPc({
      stats: [{ type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' }],
    })
    const mismatchResult = await diagnosePeerFailure(mismatchPc, {
      mode: 'manual',
      slot: 'A',
      trigger: 'connect-timeout',
      observed: {
        local: [{ address: '192.168.5.14', candidateType: 'host' }],
        remote: [{ address: '2001:db8::1', candidateType: 'host' }],
      },
    })
    expect(mismatchResult).toContain('地址族不兼容')

    const unpairedResult = await diagnosePeerFailure(mismatchPc, {
      mode: 'manual',
      slot: 'A',
      trigger: 'connect-timeout',
      observed: {
        local: [{ address: '192.168.5.14', candidateType: 'host' }],
        remote: [{ address: '192.168.5.20', candidateType: 'host' }],
      },
    })
    expect(unpairedResult).toContain('未能建立任何候选对')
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

  it('distinguishes same-LAN VPN/AP-isolation drops, srflx NAT drops, and host-only drops when responsesReceived is 0', async () => {
    const sameLanVpnPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'remote-candidate', address: '192.168.5.3', candidateType: 'host' },
        { type: 'remote-candidate', address: '14.137.229.61', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 10, responsesReceived: 0 },
      ],
    })
    const sameLanResult = await diagnosePeerFailure(sameLanVpnPc, { mode: 'online', slot: 'A', trigger: 'connect-timeout' })
    expect(sameLanResult).toContain('双方已在同一局域网')
    expect(sameLanResult).toContain('VPN/代理')
    expect(sameLanResult).toContain('10 次')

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
        { type: 'remote-candidate', address: '192.168.2.9', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 5, responsesReceived: 0 },
      ],
    })
    const hostResult = await diagnosePeerFailure(hostPc, { mode: 'manual', slot: 'A', trigger: 'connect-timeout' })
    expect(hostResult).toContain('5 次')
    expect(hostResult).toContain('AP 隔离')
    expect(hostResult).toContain('不在同一网段')
    expect(hostResult).not.toContain('确认双方在同一局域网')
  })

  it('reports cross-network STUN/IPv6 failure accurately for 5G+VPN without blaming LAN', async () => {
    const remoteNoSrflxPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'local-candidate', address: '240e:390:3ca:8941:6d3:742:bd13:624', candidateType: 'host' },
        { type: 'local-candidate', address: '27.102.134.48', candidateType: 'srflx' },
        { type: 'remote-candidate', address: '10.18.211.169', candidateType: 'host' },
        { type: 'remote-candidate', address: '172.19.0.1', candidateType: 'host' },
        { type: 'remote-candidate', address: '240e:471:c10:5d79:18f2:e6fe:f9d0:3f0d', candidateType: 'host' },
        { type: 'remote-candidate', address: '240e:573:c10:61cd:18f2:e6fe:f273:b531', candidateType: 'host' },
        { type: 'remote-candidate', address: '2409:8129:1252:c9db:18f2:71f0:99ef:7cf2', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 234, responsesReceived: 0 },
      ],
    })
    const remoteNoSrflxResult = await diagnosePeerFailure(remoteNoSrflxPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
    })
    expect(remoteNoSrflxResult).toContain('234 次')
    expect(remoteNoSrflxResult).toContain('2 个私网 IPv4')
    expect(remoteNoSrflxResult).toContain('STUN 无响应')
    expect(remoteNoSrflxResult).toContain('IPv6')
    expect(remoteNoSrflxResult).toContain('VPN/代理')
    expect(remoteNoSrflxResult).not.toContain('对方局域网地址')
    expect(remoteNoSrflxResult).not.toContain('确认双方在同一局域网')

    const bothSrflxPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'local-candidate', address: '240e:390:3ca:8941:6d3:742:bd13:624', candidateType: 'host' },
        { type: 'local-candidate', address: '27.102.134.48', candidateType: 'srflx' },
        { type: 'remote-candidate', address: '10.18.211.169', candidateType: 'host' },
        { type: 'remote-candidate', address: '172.19.0.1', candidateType: 'host' },
        { type: 'remote-candidate', address: '240e:471:c10:5d79:18f2:e6fe:f9d0:3f0d', candidateType: 'host' },
        { type: 'remote-candidate', address: '14.137.229.61', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 236, responsesReceived: 0 },
      ],
    })
    const bothSrflxResult = await diagnosePeerFailure(bothSrflxPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
    })
    expect(bothSrflxResult).toContain('236 次')
    expect(bothSrflxResult).toContain('VPN/代理')
    expect(bothSrflxResult).toContain('NAT')
    expect(bothSrflxResult).toContain('关闭或调整代理')

    const localNoSrflxPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '10.18.211.169', candidateType: 'host' },
        { type: 'local-candidate', address: '240e:471:c10:5d79:18f2:e6fe:f9d0:3f0d', candidateType: 'host' },
        { type: 'remote-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'remote-candidate', address: '27.102.134.48', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed', requestsSent: 40, responsesReceived: 0 },
      ],
    })
    const localNoSrflxResult = await diagnosePeerFailure(localNoSrflxPc, {
      mode: 'online',
      slot: 'B',
      trigger: 'connect-timeout',
    })
    expect(localNoSrflxResult).toContain('本机未获取到公网 IPv4（STUN 无响应）')
    expect(localNoSrflxResult).toContain('IPv6')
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

  it('does not falsely report zero probes sent when Firefox omits requestsSent or Chrome prunes pairs', async () => {
    const firefoxPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'remote-candidate', address: '192.168.5.3', candidateType: 'host' },
        { type: 'candidate-pair', state: 'failed' },
      ],
    })
    const firefoxResult = await diagnosePeerFailureDetailed(firefoxPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
    })
    expect(firefoxResult.message).not.toContain('未能发出直连探测包')
    expect(firefoxResult.message).toContain('双方已在同一局域网')

    const prunedPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
        { type: 'remote-candidate', address: '203.0.113.8', candidateType: 'srflx' },
      ],
    })
    const prunedResult = await diagnosePeerFailureDetailed(prunedPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
    })
    expect(prunedResult.message).not.toContain('未能发出直连探测包')
    expect(prunedResult.hint).toBeUndefined()
  })

  it('triggers persistent camera hint only when local LAN IP is hidden as .local, remote has LAN candidate, and camera is not granted', async () => {
    const pc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '27.102.134.48', candidateType: 'srflx' },
        { type: 'remote-candidate', address: '192.168.5.3', candidateType: 'host' },
        { type: 'remote-candidate', address: '14.137.229.61', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed' },
      ],
    })
    const observed = {
      local: [
        { address: '550e8400-e29b-41d4-a716-446655440000.local', candidateType: 'host' },
        { address: '27.102.134.48', candidateType: 'srflx' },
      ],
      remote: [
        { address: '192.168.5.3', candidateType: 'host' },
        { address: '14.137.229.61', candidateType: 'srflx' },
      ],
    }

    const promptResult = await diagnosePeerFailureDetailed(pc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
      observed,
      cameraPermission: 'prompt',
    })
    expect(promptResult.hint).toBe('grant-camera-for-lan-ip')
    expect(promptResult.message).toContain('不要选“仅此次允许”')
    expect(promptResult.message).not.toContain('未能发出直连探测包')

    const grantedResult = await diagnosePeerFailureDetailed(pc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
      observed,
      cameraPermission: 'granted',
    })
    expect(grantedResult.hint).toBeUndefined()
    expect(grantedResult.message).toContain('隐私扩展')

    const publicOnlyPc = createMockPc({
      stats: [
        { type: 'local-candidate', address: '27.102.134.48', candidateType: 'srflx' },
        { type: 'remote-candidate', address: '14.137.229.61', candidateType: 'srflx' },
        { type: 'candidate-pair', state: 'failed' },
      ],
    })
    const publicOnlyRemoteResult = await diagnosePeerFailureDetailed(publicOnlyPc, {
      mode: 'online',
      slot: 'A',
      trigger: 'connect-timeout',
      observed: {
        local: observed.local,
        remote: [{ address: '14.137.229.61', candidateType: 'srflx' }],
      },
      cameraPermission: 'prompt',
    })
    expect(publicOnlyRemoteResult.hint).toBeUndefined()
  })
})
