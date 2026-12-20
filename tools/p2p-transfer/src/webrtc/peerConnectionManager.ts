import {
  decodeManualPayloadWithMeta,
  encodeCompactSdp,
  extractOfferTag,
  stripRemoteCandidates,
} from './compactSdp.ts'
import {
  CONNECT_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  isWebRtcAvailable,
  MANUAL_ANSWER_MISMATCH_MESSAGE,
  MANUAL_CONNECT_TIMEOUT_MS,
  MANUAL_GATHER_TIMEOUT_MS,
  MANUAL_WAIT_TIMEOUT_MESSAGE,
  MANUAL_WAIT_TIMEOUT_MS,
  MAX_MISSED_PONGS,
  RTC_CONFIG,
  waitForIceGathering,
  WEBRTC_UNAVAILABLE_MESSAGE,
} from './peerConnectionConfig.ts'
import type { ConnectionPhase, PeerCallbacks } from './peerConnectionConfig.ts'
import { diagnosePeerFailure } from './peerDiagnostics.ts'
import type { FailureTrigger } from './peerDiagnostics.ts'
import { SignalingClient } from './signalingClient.ts'
import { computeSafetyCode } from './safetyCode.ts'
import type { PeerSlot, ServerSignalMessage, SignalDescriptionPayload, SignalIcePayload } from '../protocol/signalingTypes.ts'

export {
  isWebRtcAvailable,
  MANUAL_ANSWER_MISMATCH_MESSAGE,
  MANUAL_WAIT_TIMEOUT_MESSAGE,
  WEBRTC_UNAVAILABLE_MESSAGE,
}
export type { ConnectionPhase, PeerCallbacks }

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
  private localManualOfferTag: string | null = null
  private failureReported = false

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
    if (!isWebRtcAvailable()) {
      throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
    }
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
    const localSdp = pc.localDescription?.sdp ?? ''
    this.localManualOfferTag = extractOfferTag(localSdp)
    this.callbacks.onPhase('waiting-peer', '等待对方扫码或粘贴应答码')
    return encodeCompactSdp('offer', localSdp)
  }

  async acceptManualOffer(rawOffer: string): Promise<string> {
    const parsed = decodeManualPayloadWithMeta(rawOffer, 'offer')
    const offerTag = extractOfferTag(parsed.description.sdp ?? '')
    this.cleanupSession()
    this.disposed = false
    this.mode = 'manual'
    this.slot = 'B'
    this.hasConnectedOnce = false
    this.callbacks.onSafetyCode(null)
    await this.ensureCertificate()

    const pc = this.createPeerConnection()
    const passiveOffer: RTCSessionDescriptionInit = {
      type: 'offer',
      sdp: stripRemoteCandidates(parsed.description.sdp ?? ''),
    }
    await pc.setRemoteDescription(passiveOffer)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitForIceGathering(pc, MANUAL_GATHER_TIMEOUT_MS)
    this.callbacks.onPhase('connecting', '等待对方扫描回执二维码…')
    this.startConnectTimeout(MANUAL_WAIT_TIMEOUT_MS, 'wait-timeout')
    return encodeCompactSdp('answer', pc.localDescription?.sdp ?? '', { offerTag })
  }

  async applyManualAnswer(rawAnswer: string): Promise<void> {
    const parsed = decodeManualPayloadWithMeta(rawAnswer, 'answer')
    if (!this.pc) throw new Error('请先生成邀请二维码。')
    if (parsed.offerTag && this.localManualOfferTag && parsed.offerTag !== this.localManualOfferTag) {
      throw new Error(MANUAL_ANSWER_MISMATCH_MESSAGE)
    }
    await this.pc.setRemoteDescription(parsed.description)
    this.callbacks.onPhase('connecting')
    this.startConnectTimeout(MANUAL_CONNECT_TIMEOUT_MS, 'connect-timeout')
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

  private async ensureCertificate(): Promise<void> {
    if (this.sessionCertificate) return
    if (!isWebRtcAvailable() || typeof RTCPeerConnection.generateCertificate !== 'function') return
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
    this.failureReported = false

    const config: RTCConfiguration = this.sessionCertificate
      ? { ...RTC_CONFIG, certificates: [this.sessionCertificate] }
      : RTC_CONFIG
    if (!isWebRtcAvailable()) {
      throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
    }
    let pc: RTCPeerConnection
    try {
      pc = new RTCPeerConnection(config)
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
      }
      throw error
    }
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
      if (state === 'checking' && this.mode === 'manual' && this.slot === 'B' && !this.hasConnectedOnce) {
        this.callbacks.onPhase('connecting', '对方已扫码，正在建立加密直连…')
        this.startConnectTimeout(MANUAL_CONNECT_TIMEOUT_MS, 'connect-timeout')
      } else if (state === 'disconnected' || state === 'failed') {
        if (this.hasConnectedOnce && this.mode === 'online') {
          this.callbacks.onPhase('reconnecting', '网络波动，正在自动尝试恢复直连…')
          this.attemptRecovery()
        } else if (state === 'failed') {
          void this.reportFailure(pc, 'ice-failed')
        }
      }
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.disposed) return
      if (pc.connectionState === 'connected') {
        this.iceRestartAttempts = 0
        void this.refreshSafetyCode()
      } else if (pc.connectionState === 'failed' && !this.hasConnectedOnce) {
        void this.reportFailure(pc, 'connection-failed')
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
      this.failureReported = false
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

  private startConnectTimeout(timeoutMs = CONNECT_TIMEOUT_MS, trigger: FailureTrigger = 'connect-timeout'): void {
    this.clearConnectTimeout()
    const targetPc = this.pc
    this.connectTimer = window.setTimeout(() => {
      void this.reportFailure(targetPc, trigger)
    }, timeoutMs)
  }

  private isChannelOpen(): boolean {
    return this.channel?.readyState === 'open'
  }

  private async reportFailure(targetPc: RTCPeerConnection | null, trigger: FailureTrigger): Promise<void> {
    if (this.failureReported || this.disposed || this.isChannelOpen()) return
    if (targetPc && this.pc !== targetPc) return
    this.failureReported = true
    this.clearConnectTimeout()
    const detail = await diagnosePeerFailure(targetPc, {
      mode: this.mode,
      slot: this.slot,
      trigger,
    })
    if (this.disposed || (targetPc && this.pc !== targetPc) || this.isChannelOpen()) return
    this.callbacks.onPhase('failed', detail)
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
    this.localManualOfferTag = null
    this.failureReported = false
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
