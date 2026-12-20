import { SignalingClient } from './signalingClient.ts'
import { computeSafetyCode } from './safetyCode.ts'
import type { PeerSlot, ServerSignalMessage, SignalDescriptionPayload, SignalIcePayload } from '../protocol/signalingTypes.ts'

export type ConnectionPhase =
  | 'idle'
  | 'waiting-peer'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'closed'

export interface PeerCallbacks {
  onPhase(phase: ConnectionPhase, detail?: string): void
  onChannelOpen(isReconnect: boolean): void
  onChannelClose(): void
  onChannelMessage(data: string | ArrayBuffer): void
  onSafetyCode(code: string | null): void
  onRtt(rttMs: number | null): void
  onPeerOnline(online: boolean): void
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
}

const CONNECT_TIMEOUT_MS = 15_000
const HEARTBEAT_INTERVAL_MS = 10_000
const MAX_MISSED_PONGS = 2
const MANUAL_GATHER_TIMEOUT_MS = 4_000

const NAT_FAIL_MESSAGE = '当前网络环境限制了点对点直连（未配置中继服务器）。建议切换到同一 Wi-Fi / 局域网或更换网络后重试。'

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onStateChange)
      resolve()
    }
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') finish()
    }
    const timer = window.setTimeout(finish, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onStateChange)
  })
}

export class PeerConnectionManager {
  private readonly callbacks: PeerCallbacks
  private slot: PeerSlot = 'A'
  private mode: 'online' | 'manual' = 'online'
  private signaling: SignalingClient | null = null
  private pc: RTCPeerConnection | null = null
  private channel: RTCDataChannel | null = null
  private sessionCertificate: RTCCertificate | null = null
  private hasConnectedOnce = false
  private disposed = false
  private makingOffer = false
  private ignoreOffer = false
  private suppressNegotiationNeeded = false
  private peerOnline = false
  private connectTimer: number | null = null
  private heartbeatTimer: number | null = null
  private lastPongAt = 0
  private missedPongs = 0
  private iceRestartAttempts = 0
  private pendingCandidates: RTCIceCandidateInit[] = []

  private readonly handleOnline = () => {
    if (this.mode !== 'online' || this.disposed) return
    if (this.hasConnectedOnce && this.channel?.readyState !== 'open') {
      this.signaling?.reconnectSoon()
      this.attemptRecovery()
    }
  }
  private readonly handleVisibility = () => {
    if (document.visibilityState === 'visible') this.handleOnline()
  }

  constructor(callbacks: PeerCallbacks) {
    this.callbacks = callbacks
  }

  getDataChannel(): RTCDataChannel | null {
    return this.channel
  }

  sendRaw(data: string | ArrayBuffer): boolean {
    if (!this.channel || this.channel.readyState !== 'open') return false
    if (typeof data === 'string') this.channel.send(data)
    else this.channel.send(data)
    return true
  }

  notifyPong(sentTs: number): void {
    this.lastPongAt = Date.now()
    this.missedPongs = 0
    const rtt = Math.max(0, this.lastPongAt - sentTs)
    this.callbacks.onRtt(rtt)
  }

  async startOnline(code: string, slot: PeerSlot, peerToken: string, initialPeerOnline = false): Promise<void> {
    this.cleanupSession()
    this.disposed = false
    this.mode = 'online'
    this.slot = slot
    this.hasConnectedOnce = false
    this.peerOnline = initialPeerOnline
    this.iceRestartAttempts = 0
    this.callbacks.onSafetyCode(null)
    this.callbacks.onRtt(null)
    await this.ensureCertificate()

    window.addEventListener('online', this.handleOnline)
    document.addEventListener('visibilitychange', this.handleVisibility)

    this.callbacks.onPhase(slot === 'A' ? 'waiting-peer' : 'connecting')
    this.signaling = new SignalingClient(code, peerToken, {
      onMessage: (message) => { void this.handleServerMessage(message) },
      onSocketState: (state) => {
        if (state === 'open' && this.hasConnectedOnce && this.channel?.readyState !== 'open') {
          this.attemptRecovery()
        }
      },
    })
    this.signaling.start()
  }

  async createManualOffer(): Promise<string> {
    this.cleanupSession()
    this.disposed = false
    this.mode = 'manual'
    this.slot = 'A'
    this.hasConnectedOnce = false
    this.callbacks.onSafetyCode(null)
    await this.ensureCertificate()

    const pc = this.createPeerConnection()
    this.attachDataChannel(pc.createDataChannel('p2p-transfer', { ordered: true }))
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await waitForIceGathering(pc, MANUAL_GATHER_TIMEOUT_MS)
    this.callbacks.onPhase('waiting-peer', '等待对方粘贴应答文本')
    return JSON.stringify({ type: 'offer', sdp: pc.localDescription?.sdp ?? '' })
  }

  async acceptManualOffer(rawOffer: string): Promise<string> {
    const parsed = this.parseManualPayload(rawOffer, 'offer')
    this.cleanupSession()
    this.disposed = false
    this.mode = 'manual'
    this.slot = 'B'
    this.hasConnectedOnce = false
    this.callbacks.onSafetyCode(null)
    await this.ensureCertificate()

    const pc = this.createPeerConnection()
    await pc.setRemoteDescription(parsed)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitForIceGathering(pc, MANUAL_GATHER_TIMEOUT_MS)
    this.callbacks.onPhase('connecting', '正在等待对方完成配对')
    return JSON.stringify({ type: 'answer', sdp: pc.localDescription?.sdp ?? '' })
  }

  async applyManualAnswer(rawAnswer: string): Promise<void> {
    const parsed = this.parseManualPayload(rawAnswer, 'answer')
    if (!this.pc) throw new Error('请先生成邀请文本。')
    await this.pc.setRemoteDescription(parsed)
    this.callbacks.onPhase('connecting')
    this.startConnectTimeout()
    await this.refreshSafetyCode()
  }

  retryConnection(): void {
    if (this.mode !== 'online' || this.disposed) return
    this.iceRestartAttempts = 0
    this.signaling?.reconnectSoon()
    this.rebuildPeerConnectionAndNegotiate()
  }

  disconnect(): void {
    this.disposed = true
    this.signaling?.close(true)
    this.signaling = null
    this.cleanupSession()
    this.callbacks.onPhase('closed')
  }

  private parseManualPayload(raw: string, expectedType: 'offer' | 'answer'): RTCSessionDescriptionInit {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.trim())
    } catch {
      throw new Error('握手文本格式无效，请确认完整复制了 JSON 内容。')
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('握手文本内容为空。')
    const record = parsed as Record<string, unknown>
    if (record.type !== expectedType || typeof record.sdp !== 'string' || !record.sdp.includes('v=0')) {
      throw new Error(expectedType === 'offer' ? '请输入有效的邀请文本（offer）。' : '请输入有效的应答文本（answer）。')
    }
    return { type: expectedType, sdp: record.sdp }
  }

  private async ensureCertificate(): Promise<void> {
    if (this.sessionCertificate) return
    if (typeof RTCPeerConnection === 'undefined' || typeof RTCPeerConnection.generateCertificate !== 'function') return
    try {
      const keygen: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' }
      this.sessionCertificate = await RTCPeerConnection.generateCertificate(keygen)
    } catch {
      this.sessionCertificate = null
    }
  }

  private isPolite(): boolean {
    return this.slot === 'B'
  }

  private createPeerConnection(): RTCPeerConnection {
    if (this.pc) {
      this.pc.onicecandidate = null
      this.pc.oniceconnectionstatechange = null
      this.pc.onconnectionstatechange = null
      this.pc.onnegotiationneeded = null
      this.pc.ondatachannel = null
      this.pc.close()
    }
    this.pendingCandidates = []
    this.makingOffer = false
    this.ignoreOffer = false

    const config: RTCConfiguration = this.sessionCertificate
      ? { ...RTC_CONFIG, certificates: [this.sessionCertificate] }
      : RTC_CONFIG
    const pc = new RTCPeerConnection(config)
    this.pc = pc

    pc.onicecandidate = (event) => {
      if (this.mode !== 'online' || !event.candidate) return
      const payload: SignalIcePayload = event.candidate.toJSON() as SignalIcePayload
      this.signaling?.send({ type: 'ice', payload })
    }

    pc.onnegotiationneeded = () => {
      if (this.mode !== 'online' || !this.peerOnline || this.suppressNegotiationNeeded) return
      void this.sendOffer(false, false)
    }

    pc.ondatachannel = (event) => {
      this.attachDataChannel(event.channel)
    }

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.disposed) return
      const state = pc.iceConnectionState
      if (state === 'checking' && this.mode === 'manual' && !this.hasConnectedOnce) {
        this.startConnectTimeout()
      } else if (state === 'disconnected' || state === 'failed') {
        if (this.hasConnectedOnce && this.mode === 'online') {
          this.callbacks.onPhase('reconnecting', '网络波动，正在自动尝试恢复直连…')
          this.attemptRecovery()
        } else if (state === 'failed') {
          this.clearConnectTimeout()
          this.callbacks.onPhase('failed', NAT_FAIL_MESSAGE)
        }
      }
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.disposed) return
      if (pc.connectionState === 'connected') {
        this.iceRestartAttempts = 0
        void this.refreshSafetyCode()
      } else if (pc.connectionState === 'failed' && !this.hasConnectedOnce) {
        this.clearConnectTimeout()
        this.callbacks.onPhase('failed', NAT_FAIL_MESSAGE)
      }
    }

    return pc
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    if (this.channel && this.channel !== channel) {
      this.channel.onopen = null
      this.channel.onclose = null
      this.channel.onmessage = null
      this.channel.close()
    }
    this.channel = channel
    channel.binaryType = 'arraybuffer'

    channel.onopen = () => {
      if (this.channel !== channel || this.disposed) return
      this.clearConnectTimeout()
      const isReconnect = this.hasConnectedOnce
      this.hasConnectedOnce = true
      this.iceRestartAttempts = 0
      this.startHeartbeat()
      void this.refreshSafetyCode()
      this.callbacks.onPhase('connected')
      this.callbacks.onChannelOpen(isReconnect)
    }

    channel.onclose = () => {
      if (this.channel !== channel || this.disposed) return
      this.stopHeartbeat()
      this.callbacks.onChannelClose()
      if (this.hasConnectedOnce && this.mode === 'online') {
        this.callbacks.onPhase('reconnecting', '连接暂时中断，正在尝试续连…')
        this.attemptRecovery()
      } else if (!this.disposed) {
        this.callbacks.onPhase('closed')
      }
    }

    channel.onmessage = (event) => {
      if (this.channel !== channel || this.disposed) return
      this.callbacks.onChannelMessage(event.data as string | ArrayBuffer)
    }
  }

  private async handleServerMessage(message: ServerSignalMessage): Promise<void> {
    if (this.disposed) return
    if (message.type === 'welcome') {
      this.peerOnline = message.peerOnline
      this.callbacks.onPeerOnline(message.peerOnline)
      if (message.peerOnline) {
        if (!this.pc) this.setupInitialPeerConnection()
        else if (this.hasConnectedOnce && this.channel?.readyState !== 'open') this.attemptRecovery()
      } else {
        this.callbacks.onPhase(this.hasConnectedOnce ? 'reconnecting' : 'waiting-peer')
      }
      return
    }
    if (message.type === 'peer-status') {
      this.peerOnline = message.peerOnline
      this.callbacks.onPeerOnline(message.peerOnline)
      if (message.peerOnline) {
        if (!this.pc) this.setupInitialPeerConnection()
        else if (this.channel?.readyState !== 'open') this.attemptRecovery()
      } else if (this.hasConnectedOnce) {
        this.callbacks.onPhase('reconnecting', '对方网络波动，保留名额等待恢复（60 秒）…')
      }
      return
    }
    if (message.type === 'room-closed') {
      this.disposed = true
      this.cleanupSession()
      const detail = message.reason === 'peer-left'
        ? '对方已断开连接。'
        : message.reason === 'grace-timeout'
          ? '断线超时，配对通道已自动释放。'
          : '配对码已过期，请重新创建。'
      this.callbacks.onPhase('closed', detail)
      return
    }
    if (message.type === 'error') {
      this.callbacks.onPhase('failed', message.message)
      return
    }
    if (message.type === 'signal') {
      await this.handleRemoteSignal(message.signalType, message.payload)
    }
  }

  private setupInitialPeerConnection(): void {
    const pc = this.createPeerConnection()
    this.callbacks.onPhase('connecting')
    this.startConnectTimeout()
    if (this.slot === 'A') {
      this.attachDataChannel(pc.createDataChannel('p2p-transfer', { ordered: true }))
    }
  }

  private async sendOffer(iceRestart: boolean, fresh: boolean): Promise<void> {
    if (!this.pc || this.makingOffer || !this.signaling) return
    try {
      this.makingOffer = true
      const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined)
      if (this.pc.signalingState !== 'stable' && !iceRestart) return
      await this.pc.setLocalDescription(offer)
      this.signaling.send({
        type: 'offer',
        payload: {
          type: 'offer',
          sdp: this.pc.localDescription?.sdp ?? '',
          ...(fresh ? { fresh: true } : {}),
        },
      })
    } catch {
      // Recovery timeout handles persistent failures.
    } finally {
      this.makingOffer = false
    }
  }

  private async handleRemoteSignal(
    signalType: 'offer' | 'answer' | 'ice' | 'renegotiate',
    payload?: SignalDescriptionPayload | SignalIcePayload | { reason?: string },
  ): Promise<void> {
    if (signalType === 'renegotiate') {
      if (this.slot === 'A') this.rebuildPeerConnectionAndNegotiate()
      return
    }

    const shouldRebuildForOffer = signalType === 'offer' && payload && 'sdp' in payload && (
      payload.fresh === true
      || this.pc?.connectionState === 'failed'
      || this.pc?.connectionState === 'closed'
      || this.pc?.iceConnectionState === 'failed'
      || this.pc?.iceConnectionState === 'closed'
    )
    if (!this.pc) this.setupInitialPeerConnection()
    else if (shouldRebuildForOffer) {
      this.createPeerConnection()
      this.startConnectTimeout()
    }
    const pc = this.pc!

    if (signalType === 'ice' && payload && 'candidate' in payload) {
      try {
        if (pc.remoteDescription) await pc.addIceCandidate(payload)
        else this.pendingCandidates.push(payload)
      } catch {
        if (!this.ignoreOffer) {
          // Ignore stale candidates during restart.
        }
      }
      return
    }

    if ((signalType === 'offer' || signalType === 'answer') && payload && 'sdp' in payload) {
      const offerCollision = signalType === 'offer' && (this.makingOffer || pc.signalingState !== 'stable')
      this.ignoreOffer = !this.isPolite() && offerCollision
      if (this.ignoreOffer) return

      try {
        await pc.setRemoteDescription(payload)
        for (const candidate of this.pendingCandidates.splice(0)) {
          await pc.addIceCandidate(candidate).catch(() => {})
        }
        if (signalType === 'offer') {
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          this.signaling?.send({
            type: 'answer',
            payload: { type: 'answer', sdp: pc.localDescription?.sdp ?? '' },
          })
        }
        await this.refreshSafetyCode()
      } catch {
        if (this.slot === 'A') this.rebuildPeerConnectionAndNegotiate()
        else this.signaling?.send({ type: 'renegotiate' })
      }
    }
  }

  private attemptRecovery(): void {
    if (this.mode !== 'online' || this.disposed || !this.peerOnline) return
    if (this.channel?.readyState === 'open') return
    if (this.slot === 'A') {
      if (this.pc && this.iceRestartAttempts < 2) {
        this.iceRestartAttempts += 1
        this.startConnectTimeout()
        void this.sendOffer(true, false)
      } else {
        this.rebuildPeerConnectionAndNegotiate()
      }
    } else {
      this.signaling?.send({ type: 'renegotiate' })
    }
  }

  private rebuildPeerConnectionAndNegotiate(): void {
    if (this.mode !== 'online' || this.disposed || !this.peerOnline) return
    this.suppressNegotiationNeeded = true
    try {
      const pc = this.createPeerConnection()
      this.callbacks.onPhase('reconnecting', '正在重建点对点加密通道…')
      this.startConnectTimeout()
      if (this.slot === 'A') {
        this.attachDataChannel(pc.createDataChannel('p2p-transfer', { ordered: true }))
        void this.sendOffer(false, true)
      }
    } finally {
      this.suppressNegotiationNeeded = false
    }
  }

  private async refreshSafetyCode(): Promise<void> {
    if (!this.pc?.localDescription?.sdp || !this.pc.remoteDescription?.sdp) return
    const code = await computeSafetyCode(this.pc.localDescription.sdp, this.pc.remoteDescription.sdp)
    if (!this.disposed) this.callbacks.onSafetyCode(code)
  }

  private startConnectTimeout(): void {
    this.clearConnectTimeout()
    this.connectTimer = window.setTimeout(() => {
      if (this.disposed || this.channel?.readyState === 'open') return
      this.callbacks.onPhase('failed', NAT_FAIL_MESSAGE)
    }, CONNECT_TIMEOUT_MS)
  }

  private clearConnectTimeout(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.lastPongAt = Date.now()
    this.missedPongs = 0
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.channel || this.channel.readyState !== 'open') return
      if (Date.now() - this.lastPongAt > HEARTBEAT_INTERVAL_MS * 1.5) {
        this.missedPongs += 1
        if (this.missedPongs >= MAX_MISSED_PONGS && this.mode === 'online') {
          this.stopHeartbeat()
          this.callbacks.onPhase('reconnecting', '心跳超时，正在尝试自动续连…')
          this.attemptRecovery()
          return
        }
      }
      this.sendRaw(JSON.stringify({ type: 'ping', ts: Date.now() }))
    }, HEARTBEAT_INTERVAL_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private cleanupSession(): void {
    this.clearConnectTimeout()
    this.stopHeartbeat()
    window.removeEventListener('online', this.handleOnline)
    document.removeEventListener('visibilitychange', this.handleVisibility)
    if (this.channel) {
      this.channel.onopen = null
      this.channel.onclose = null
      this.channel.onmessage = null
      this.channel.close()
      this.channel = null
    }
    if (this.pc) {
      this.pc.onicecandidate = null
      this.pc.oniceconnectionstatechange = null
      this.pc.onconnectionstatechange = null
      this.pc.onnegotiationneeded = null
      this.pc.ondatachannel = null
      this.pc.close()
      this.pc = null
    }
    this.callbacks.onRtt(null)
  }
}
