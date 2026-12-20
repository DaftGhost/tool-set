// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MANUAL_CONNECT_TIMEOUT_MESSAGE,
  MANUAL_WAIT_TIMEOUT_MESSAGE,
  PeerConnectionManager,
  WEBRTC_UNAVAILABLE_MESSAGE,
} from './peerConnectionManager.ts'
import type { ConnectionPhase } from './peerConnectionManager.ts'
import { SignalingClient } from './signalingClient.ts'
import type { ServerSignalMessage } from '../protocol/signalingTypes.ts'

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

  constructor() {
    MockRTCPeerConnection.instances.push(this)
  }

  addEventListener() {}
  removeEventListener() {}
  createDataChannel() {
    return new MockDataChannel()
  }
  async createOffer() {
    return { type: 'offer' as const, sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' }
  }
  async createAnswer() {
    return { type: 'answer' as const, sdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\n' }
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.setRemoteCalls.push(desc)
    this.remoteDescription = desc
  }
  async addIceCandidate() {}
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

  constructor(public readonly url: string) {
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
  it('allows manual answerer to wait past 2 minutes while ICE checks before timing out at 3 minutes', async () => {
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

    const answerJson = await manager.acceptManualOffer(JSON.stringify({ type: 'offer', sdp: 'v=0\r\nm=application 9' }))
    expect(JSON.parse(answerJson).type).toBe('answer')

    const pc = MockRTCPeerConnection.instances[0]!
    pc.iceConnectionState = 'checking'
    pc.oniceconnectionstatechange?.()

    await vi.advanceTimersByTimeAsync(120_000)
    expect(events.some((e) => e.phase === 'failed')).toBe(false)

    await vi.advanceTimersByTimeAsync(60_001)
    expect(events.at(-1)).toEqual({ phase: 'failed', detail: MANUAL_WAIT_TIMEOUT_MESSAGE })
  })

  it('connects manual answerer when data channel opens late without firing wait timeout', async () => {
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

    await vi.advanceTimersByTimeAsync(90_000)
    expect(phases).not.toContain('failed')

    const channel = new MockDataChannel()
    channel.readyState = 'open'
    pc.ondatachannel?.({ channel })
    channel.onopen?.()
    expect(phases).toContain('connected')

    await vi.advanceTimersByTimeAsync(120_000)
    expect(phases).not.toContain('failed')
  })

  it('uses a 30s timeout and manual failure copy on initiator after applyManualAnswer', async () => {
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
    await manager.applyManualAnswer(JSON.stringify({ type: 'answer', sdp: 'v=0\r\nm=application 9' }))

    await vi.advanceTimersByTimeAsync(15_001)
    expect(events.some((e) => e.phase === 'failed')).toBe(false)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(events.at(-1)).toEqual({ phase: 'failed', detail: MANUAL_CONNECT_TIMEOUT_MESSAGE })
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
})
