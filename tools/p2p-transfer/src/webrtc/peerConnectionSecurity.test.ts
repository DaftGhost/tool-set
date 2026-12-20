// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeOutgoingIceCandidate, sanitizeOutgoingSdp } from './peerConnectionConfig.ts'
import { PeerConnectionManager } from './peerConnectionManager.ts'
import type { ConnectionProgress } from './peerConnectionManager.ts'
import { WS_AUTH_PROTOCOL_PREFIX, WS_SUBPROTOCOL } from '../protocol/signalingTypes.ts'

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
    return { type: 'offer' as const, sdp: 'v=0\r\nm=application 9\r\n' }
  }
  async createAnswer() {
    return { type: 'answer' as const, sdp: 'v=0\r\nm=application 9\r\n' }
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc
  }
  async addIceCandidate() {}
  async getStats() {
    return new Map() as unknown as RTCStatsReport
  }
  close() {
    this.connectionState = 'closed'
  }
}

class MockWebSocket {
  static OPEN = 1
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null

  constructor(public readonly url: string, public readonly protocols?: string | string[]) {
    MockWebSocket.instances.push(this)
  }

  send() {}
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

describe('PeerConnectionManager security and progress stages', () => {
  it('uses zero STUN servers offline, sanitizes outgoing ICE/SDP, rotates certificates per session, and sends WS token via subprotocol', async () => {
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

  it('emits live connection progress stages for online failure and keeps offline B on wait-scan during local checking', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    vi.stubGlobal('WebSocket', MockWebSocket)

    const onlineSnapshots: Array<ConnectionProgress | null> = []
    const managerA = new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
      onProgress: (p) => onlineSnapshots.push(p),
    })

    await managerA.startOnline('123456', 'A', 'abcdef0123456789', false)
    const ws = MockWebSocket.instances[0]!
    ws.triggerOpen()
    ws.triggerMessage({ type: 'welcome', code: '123456', slot: 'A', peerOnline: true, expiresAt: null })
    const pcA = MockRTCPeerConnection.instances[0]!
    pcA.onnegotiationneeded?.()
    await Promise.resolve()
    ws.triggerMessage({
      type: 'signal',
      from: 'B',
      signalType: 'answer',
      payload: { type: 'answer', sdp: 'v=0\r\na=candidate:1 1 udp 100 192.168.1.9 5000 typ host\r\n' },
    })
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(15_001)
    expect(onlineSnapshots.at(-1)?.steps.map((s) => s.status)).toEqual(['done', 'done', 'failed', 'pending'])

    const offlineSnapshots: Array<ConnectionProgress | null> = []
    const managerB = new PeerConnectionManager({
      onPhase: () => {},
      onChannelOpen: () => {},
      onChannelClose: () => {},
      onChannelMessage: () => {},
      onSafetyCode: () => {},
      onRtt: () => {},
      onPeerOnline: () => {},
      onProgress: (p) => offlineSnapshots.push(p),
    })
    await managerB.acceptManualOffer(JSON.stringify({ type: 'offer', sdp: 'v=0\r\nm=application 9' }))
    const pcB = MockRTCPeerConnection.instances.at(-1)!
    pcB.iceConnectionState = 'checking'
    pcB.oniceconnectionstatechange?.()
    expect(offlineSnapshots.at(-1)?.steps.map((s) => s.status)).toEqual(['done', 'active', 'pending'])
    expect(offlineSnapshots.at(-1)?.steps[1]?.id).toBe('wait-scan')
  })
})
