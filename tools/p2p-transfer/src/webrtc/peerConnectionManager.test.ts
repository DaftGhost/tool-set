// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MANUAL_ANSWER_MISMATCH_MESSAGE,
  MANUAL_WAIT_TIMEOUT_MESSAGE,
  PeerConnectionManager,
  WEBRTC_UNAVAILABLE_MESSAGE,
} from './peerConnectionManager.ts'
import type { ConnectionPhase } from './peerConnectionManager.ts'
import { sanitizeOutgoingIceCandidate, sanitizeOutgoingSdp } from './peerConnectionConfig.ts'
import { SignalingClient } from './signalingClient.ts'
import { WS_AUTH_PROTOCOL_PREFIX, WS_SUBPROTOCOL } from '../protocol/signalingTypes.ts'
import type { ServerSignalMessage } from '../protocol/signalingTypes.ts'

const FP_A = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')
const FP_B = Array.from({ length: 32 }, (_, i) => (255 - i).toString(16).padStart(2, '0').toUpperCase()).join(':')

class MockDataChannel {
  readyState = 'connecting'
  binaryType = 'arraybuffer'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  close() {
    this.readyState = 'closed'
  }
  send() {}
}

class MockRTCPeerConnection {
  static instances: MockRTCPeerConnection[] = []
  iceGatheringState = 'complete'
  iceConnectionState = 'new'
  connectionState = 'new'
  signalingState = 'stable'
  localDescription: RTCSessionDescriptionInit | null = null
  remoteDescription: RTCSessionDescriptionInit | null = null
  onicecandidate: ((event: unknown) => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  onnegotiationneeded: (() => void) | null = null
  ondatachannel: ((event: { channel: MockDataChannel }) => void) | null = null
  closed = false
  setRemoteCalls: RTCSessionDescriptionInit[] = []
  statsEntries: Array<Record<string, unknown>> = []
  offerSdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n'
  answerSdp = 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\n'
  readonly config: RTCConfiguration | undefined

  constructor(config?: RTCConfiguration) {
    this.config = config
    MockRTCPeerConnection.instances.push(this)
  }

  addEventListener() {}
  removeEventListener() {}
  createDataChannel() {
    return new MockDataChannel()
  }
  async createOffer() {
    return { type: 'offer' as const, sdp: this.offerSdp }
  }
  async createAnswer() {
    return { type: 'answer' as const, sdp: this.answerSdp }
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.setRemoteCalls.push(desc)
    this.remoteDescription = desc
  }
  async addIceCandidate() {}
  async getStats() {
    const map = new Map<string, Record<string, unknown>>()
    for (const [idx, entry] of this.statsEntries.entries()) {
      map.set(String(idx), entry)
    }
    return map as unknown as RTCStatsReport
  }
  close() {
    this.closed = true
    this.connectionState = 'closed'
  }
}

class MockWebSocket {
  static OPEN = 1
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null

  constructor(public readonly url: string, public readonly protocols?: string | string[]) {
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close(code = 1000, reason = '') {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code, reason })
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }

  triggerMessage(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) })
  }
}

afterEach(() => {
  MockRTCPeerConnection.instances = []
  MockWebSocket.instances = []
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('PeerConnectionManager and SignalingClient', () => {
  it('keeps remote candidates intact on manual answerer (matching online mode) and ignores transient failed states until 3-minute wait timeout', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    const events: Array<{ phase: ConnectionPhase; detail?: string }> = []
    const manager = new PeerConnectionManager({
      onPhase: (phase, detail) => events.push({ phase, detail }),
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    const offerSdp = [
      'v=0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'a=ice-ufrag:abcd',
      'a=ice-pwd:abcdefghijklmnopqrstuvwx',
      `a=fingerprint:sha-256 ${FP_A}`,
      'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
      'a=end-of-candidates',
      '',
    ].join('\r\n')
    const answerJson = await manager.acceptManualOffer(JSON.stringify({ type: 'offer', sdp: offerSdp }))
    const parsedAnswer = JSON.parse(answerJson) as { type: string; offerTag: string }
    expect(parsedAnswer.type).toBe('answer')
    expect(parsedAnswer.offerTag).toBe('00010203')

    const pc = MockRTCPeerConnection.instances[0]!
    expect(pc.setRemoteCalls[0]?.sdp).toContain('a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host')
    expect(pc.setRemoteCalls[0]?.sdp).not.toContain('a=end-of-candidates')

    // Simulate Chromium going checking -> disconnected -> failed while waiting for initiator to scan.
    pc.iceConnectionState = 'checking'
    pc.oniceconnectionstatechange?.()
    await vi.advanceTimersByTimeAsync(25_000)
    pc.iceConnectionState = 'disconnected'
    pc.oniceconnectionstatechange?.()
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()
    expect(events.some((e) => e.phase === 'failed')).toBe(false)

    await vi.advanceTimersByTimeAsync(95_000)
    expect(events.some((e) => e.phase === 'failed')).toBe(false)

    await vi.advanceTimersByTimeAsync(60_001)
    expect(events.at(-1)).toEqual({ phase: 'failed', detail: MANUAL_WAIT_TIMEOUT_MESSAGE })
  })

  it('recovers manual answerer after transient conn:failed once initiator scans late', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    const phases: ConnectionPhase[] = []
    const manager = new PeerConnectionManager({
      onPhase: (phase) => phases.push(phase),
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    await manager.acceptManualOffer(JSON.stringify({ type: 'offer', sdp: 'v=0\r\nm=application 9' }))
    const pc = MockRTCPeerConnection.instances[0]!
    pc.iceConnectionState = 'checking'
    pc.oniceconnectionstatechange?.()
    await vi.advanceTimersByTimeAsync(25_000)
    pc.iceConnectionState = 'disconnected'
    pc.oniceconnectionstatechange?.()
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()
    expect(phases).not.toContain('failed')

    await vi.advanceTimersByTimeAsync(20_000)
    pc.iceConnectionState = 'checking'
    pc.oniceconnectionstatechange?.()
    const channel = new MockDataChannel()
    channel.readyState = 'open'
    pc.ondatachannel?.({ channel })
    channel.onopen?.()
    expect(phases).toContain('connected')

    await vi.advanceTimersByTimeAsync(150_000)
    expect(phases).not.toContain('failed')
  })

  it('rejects mismatched manual answer immediately and reports exact getStats diagnostics after 30s', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    const events: Array<{ phase: ConnectionPhase; detail?: string }> = []
    const manager = new PeerConnectionManager({
      onPhase: (phase, detail) => events.push({ phase, detail }),
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    class OfferMockPc extends MockRTCPeerConnection {
      override offerSdp = [
        'v=0',
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
        'a=ice-ufrag:abcd',
        'a=ice-pwd:abcdefghijklmnopqrstuvwx',
        `a=fingerprint:sha-256 ${FP_A}`,
        '',
      ].join('\r\n')
    }
    vi.stubGlobal('RTCPeerConnection', OfferMockPc)

    await manager.createManualOffer()
    const pc = MockRTCPeerConnection.instances[0]!
    pc.statsEntries = [
      { type: 'local-candidate', address: '192.168.1.2', candidateType: 'host' },
      { type: 'remote-candidate', address: '550e8400-e29b-41d4-a716-446655440000.local', candidateType: 'host' },
      { type: 'candidate-pair', state: 'failed', requestsSent: 0, responsesReceived: 0 },
    ]

    const mismatchedAnswer = JSON.stringify({
      type: 'answer',
      sdp: `v=0\r\na=fingerprint:sha-256 ${FP_B}\r\n`,
      offerTag: 'DEADBEEF',
    })
    await expect(manager.applyManualAnswer(mismatchedAnswer)).rejects.toThrow(MANUAL_ANSWER_MISMATCH_MESSAGE)

    const matchingAnswer = JSON.stringify({
      type: 'answer',
      sdp: `v=0\r\na=fingerprint:sha-256 ${FP_B}\r\n`,
      offerTag: '00010203',
    })
    await manager.applyManualAnswer(matchingAnswer)

    await vi.advanceTimersByTimeAsync(15_001)
    expect(events.some((e) => e.phase === 'failed')).toBe(false)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(events.at(-1)?.phase).toBe('failed')
    expect(events.at(-1)?.detail).toContain('mDNS')
  })

  it('reports mDNS failure via CandidateTracker when Chromium getStats omits unresolved .local remote candidates', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    const events: Array<{ phase: ConnectionPhase; detail?: string }> = []
    const manager = new PeerConnectionManager({
      onPhase: (phase, detail) => events.push({ phase, detail }),
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    await manager.createManualOffer()
    const pc = MockRTCPeerConnection.instances[0]!
    pc.statsEntries = [
      { type: 'local-candidate', address: '192.168.5.14', candidateType: 'host' },
      { type: 'local-candidate', address: '203.0.113.8', candidateType: 'srflx' },
    ]
    const answerWithMdns = JSON.stringify({
      type: 'answer',
      sdp: [
        'v=0',
        `a=fingerprint:sha-256 ${FP_B}`,
        'a=candidate:1 1 udp 2122260223 550e8400-e29b-41d4-a716-446655440000.local 50000 typ host',
        '',
      ].join('\r\n'),
    })
    await manager.applyManualAnswer(answerWithMdns)

    await vi.advanceTimersByTimeAsync(30_001)
    expect(events.at(-1)?.phase).toBe('failed')
    expect(events.at(-1)?.detail).toContain('mDNS')
    expect(events.at(-1)?.detail).toContain('UDP 5353')
    expect(events.at(-1)?.detail).not.toContain('确实未收到')
  })

  it('recreates B peer connection on fresh offer and enforces impolite collision handling on A', async () => {
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    vi.stubGlobal('WebSocket', MockWebSocket)

    const managerB = new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })
    await managerB.startOnline('123456', 'B', 'token-b', true)
    const wsB = MockWebSocket.instances[0]!
    wsB.triggerOpen()
    wsB.triggerMessage({ type: 'welcome', code: '123456', slot: 'B', peerOnline: true, expiresAt: null })
    const firstPcB = MockRTCPeerConnection.instances[0]!

    wsB.triggerMessage({
      type: 'signal',
      from: 'A',
      signalType: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\nrebuilt', fresh: true },
    })
    await Promise.resolve()
    const secondPcB = MockRTCPeerConnection.instances[1]!
    expect(firstPcB.closed).toBe(true)
    expect(secondPcB).toBeDefined()

    // Impolite A ignores colliding offer while signalingState is not stable.
    MockRTCPeerConnection.instances = []
    MockWebSocket.instances = []
    const managerA = new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })
    await managerA.startOnline('123456', 'A', 'token-a', true)
    const wsA = MockWebSocket.instances[0]!
    wsA.triggerOpen()
    wsA.triggerMessage({ type: 'welcome', code: '123456', slot: 'A', peerOnline: true, expiresAt: null })
    const pcA = MockRTCPeerConnection.instances[0]!
    pcA.signalingState = 'have-local-offer'
    wsA.triggerMessage({
      type: 'signal',
      from: 'B',
      signalType: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\ncolliding' },
    })
    await Promise.resolve()
    expect(pcA.setRemoteCalls).toHaveLength(0)
  })

  it('stops SignalingClient reconnect loop on replaced close and after max reconnect window', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', MockWebSocket)

    const received: ServerSignalMessage[] = []
    const client = new SignalingClient('123456', 'tok', {
      onMessage: (msg) => received.push(msg),
      onSocketState: () => {},
    })
    client.start()
    const ws1 = MockWebSocket.instances[0]!
    ws1.triggerOpen()
    ws1.close(1000, 'replaced')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(received[0]).toMatchObject({ type: 'error', error: 'REPLACED' })

    // Bounded reconnect when socket keeps dropping without opening.
    MockWebSocket.instances = []
    const received2: ServerSignalMessage[] = []
    const client2 = new SignalingClient('123456', 'tok', {
      onMessage: (msg) => received2.push(msg),
      onSocketState: () => {},
    })
    client2.start()
    for (let i = 0; i < 20; i += 1) {
      const latest = MockWebSocket.instances.at(-1)
      if (!latest || latest.readyState === MockWebSocket.CLOSED) break
      latest.close(1006, '')
      await vi.advanceTimersByTimeAsync(9_000)
    }
    expect(received2.some((m) => m.type === 'room-closed' && m.reason === 'grace-timeout')).toBe(true)
  })

  it('rejects with friendly Chinese guidance when RTCPeerConnection is disabled or overwritten', async () => {
    const createManager = () => new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    for (const replacement of [undefined, null, () => {}]) {
      vi.stubGlobal('RTCPeerConnection', replacement)
      await expect(createManager().createManualOffer()).rejects.toThrow(WEBRTC_UNAVAILABLE_MESSAGE)
    }
  })

  it('closes signaling socket without sending leave when initial online connection fails', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    vi.stubGlobal('WebSocket', MockWebSocket)

    const phases: ConnectionPhase[] = []
    const manager = new PeerConnectionManager({
      onPhase: (phase) => phases.push(phase),
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    await manager.startOnline('123456', 'A', 'token-a', true)
    const ws = MockWebSocket.instances[0]!
    ws.triggerOpen()
    ws.triggerMessage({ type: 'welcome', code: '123456', slot: 'A', peerOnline: true, expiresAt: null })

    await vi.advanceTimersByTimeAsync(15_001)
    expect(phases.at(-1)).toBe('failed')
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(ws.sent.some((raw) => raw.includes('"type":"leave"'))).toBe(false)
  })

  it('uses zero STUN servers offline, sanitizes outgoing ICE, rotates certificates per session, and sends WS token via subprotocol', async () => {
    const generateCertificate = vi.fn(async () => ({ expires: Date.now() + 86_400_000 }) as unknown as RTCCertificate)
    class CertMockPc extends MockRTCPeerConnection {
      static generateCertificate = generateCertificate
    }
    vi.stubGlobal('RTCPeerConnection', CertMockPc)
    vi.stubGlobal('WebSocket', MockWebSocket)

    const manager = new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
    })

    await manager.createManualOffer()
    expect(MockRTCPeerConnection.instances.at(-1)?.config?.iceServers).toEqual([])
    expect(generateCertificate).toHaveBeenCalledTimes(1)

    await manager.acceptManualOffer(JSON.stringify({ type: 'offer', sdp: 'v=0\r\nm=application 9' }))
    expect(MockRTCPeerConnection.instances.at(-1)?.config?.iceServers).toEqual([])
    expect(generateCertificate).toHaveBeenCalledTimes(2)

    await manager.startOnline('123456', 'A', 'abcdef0123456789', true)
    expect(generateCertificate).toHaveBeenCalledTimes(3)
    const ws = MockWebSocket.instances[0]!
    expect(ws.url).not.toContain('token=')
    expect(ws.protocols).toEqual([WS_SUBPROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}abcdef0123456789`])
    ws.triggerOpen()
    ws.triggerMessage({ type: 'welcome', code: '123456', slot: 'A', peerOnline: true, expiresAt: null })
    expect(MockRTCPeerConnection.instances.at(-1)?.config?.iceServers?.length).toBeGreaterThan(0)

    expect(sanitizeOutgoingIceCandidate({ candidate: 'candidate:1 1 udp 100 127.0.0.1 5000 typ host' })).toBeNull()
    expect(sanitizeOutgoingIceCandidate({ candidate: 'candidate:2 1 udp 100 fe80::1 5000 typ host' })).toBeNull()
    expect(sanitizeOutgoingIceCandidate({
      candidate: 'candidate:3 1 udp 100 203.0.113.8 54321 typ srflx raddr 192.168.5.14 rport 51234',
      sdpMid: '0',
      sdpMLineIndex: 0,
    })).toEqual({
      candidate: 'candidate:3 1 udp 100 203.0.113.8 54321 typ srflx raddr 0.0.0.0 rport 0',
      sdpMid: '0',
      sdpMLineIndex: 0,
    })

    const scrubbedSdp = sanitizeOutgoingSdp([
      'v=0',
      'a=candidate:1 1 udp 100 127.0.0.1 5000 typ host',
      'a=candidate:2 1 udp 100 203.0.113.8 54321 typ srflx raddr 192.168.5.14 rport 51234',
      '',
    ].join('\r\n'))
    expect(scrubbedSdp).not.toContain('127.0.0.1')
    expect(scrubbedSdp).not.toContain('192.168.5.14')
    expect(scrubbedSdp).toContain('raddr 0.0.0.0 rport 0')

    manager.disconnect()
    await manager.createManualOffer()
    expect(generateCertificate).toHaveBeenCalledTimes(4)
  })
})
