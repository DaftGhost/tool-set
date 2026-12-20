import { runAcceptManualOffer, runApplyManualAnswer, runCreateManualOffer } from './manualPairingFlow.ts'
import type { ManualFlowContext } from './manualPairingFlow.ts'
import {
  CONNECT_TIMEOUT_MS,
  createConfiguredPeerConnection,
  createSessionCertificate,
  disposePeerConnection,
  HeartbeatTimer,
  isWebRtcAvailable,
  MANUAL_ANSWER_MISMATCH_MESSAGE,
  MANUAL_WAIT_TIMEOUT_MESSAGE,
  sanitizeOutgoingIceCandidate,
  sanitizeOutgoingSdp,
  WEBRTC_UNAVAILABLE_MESSAGE,
} from './peerConnectionConfig.ts'
import type { ConnectionPhase, ConnectionProgress, FailureHint, PeerCallbacks } from './peerConnectionConfig.ts'
import { ConnectionProgressTracker } from './connectionProgress.ts'
import { CandidateTracker, diagnosePeerFailureDetailed } from './peerDiagnostics.ts'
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
export type { ConnectionPhase, ConnectionProgress, FailureHint, PeerCallbacks }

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
  private readonly heartbeat = new HeartbeatTimer()
  private iceRestartAttempts = 0
  private pendingCandidates: RTCIceCandidateInit[] = []
  private localManualOfferTag: string | null = null
  private failureReported = false
  private inReconnect = false
  private readonly candidates = new CandidateTracker()
  private readonly progress = new ConnectionProgressTracker()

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
    const rtt = Math.max(0, this.heartbeat.recordPong() - sentTs)
    this.callbacks.onRtt(rtt)
  }

  private emitProgress(): void {
    if (this.disposed) return
    const snap = this.candidates.snapshot()
    this.progress.setCandidateCounts(snap.local.length, snap.remote.length)
    this.callbacks.onProgress?.(this.progress.snapshot())
    if (this.inReconnect && this.mode === 'online' && !this.isChannelOpen()) {
      this.callbacks.onPhase('reconnecting', this.progress.reconnectingDetail())
    }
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
    this.inReconnect = false
    this.peerOnline = initialPeerOnline
    this.iceRestartAttempts = 0
    this.sessionCertificate = null
    this.progress.reset('online', slot)
    this.progress.setPeerOnline(initialPeerOnline)
    this.callbacks.onSafetyCode(null)
    this.callbacks.onRtt(null)
    this.emitProgress()
    await this.ensureCertificate()

    window.addEventListener('online', this.handleOnline)
    document.addEventListener('visibilitychange', this.handleVisibility)

    this.callbacks.onPhase(slot === 'A' ? 'waiting-peer' : 'connecting')
    this.signaling = new SignalingClient(code, peerToken, {
      onMessage: (message) => { void this.handleServerMessage(message) },
      onSocketState: (state) => {
        this.progress.setSignalingOpen(state === 'open')
        this.emitProgress()
        if (state === 'open' && this.hasConnectedOnce && this.channel?.readyState !== 'open') {
          this.attemptRecovery()
        }
      },
    })
    this.signaling.start()
  }

  private manualContext(): ManualFlowContext {
    return {
      resetForManual: (slot) => {
        this.cleanupSession()
        this.disposed = false
        this.mode = 'manual'
        this.slot = slot
        this.hasConnectedOnce = false
        this.inReconnect = false
        this.sessionCertificate = null
        this.progress.reset('manual', slot)
        this.callbacks.onSafetyCode(null)
      },
      ensureCertificate: () => this.ensureCertificate(),
      createPeerConnection: () => this.createPeerConnection(),
      attachDataChannel: (channel) => this.attachDataChannel(channel),
      getPeerConnection: () => this.pc,
      getOfferTag: () => this.localManualOfferTag,
      setOfferTag: (tag) => { this.localManualOfferTag = tag },
      candidates: this.candidates,
      progress: this.progress,
      emitProgress: () => this.emitProgress(),
      onPhase: (phase, detail) => this.callbacks.onPhase(phase, detail),
      startConnectTimeout: (timeoutMs, trigger) => this.startConnectTimeout(timeoutMs, trigger),
      refreshSafetyCode: () => this.refreshSafetyCode(),
    }
  }

  async createManualOffer(): Promise<string> {
    return runCreateManualOffer(this.manualContext())
  }

  async acceptManualOffer(rawOffer: string): Promise<string> {
    return runAcceptManualOffer(this.manualContext(), rawOffer)
  }

  async applyManualAnswer(rawAnswer: string): Promise<void> {
    return runApplyManualAnswer(this.manualContext(), rawAnswer)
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
    this.sessionCertificate = null
    this.cleanupSession()
    this.callbacks.onProgress?.(null)
    this.callbacks.onPhase('closed')
  }

  private async ensureCertificate(): Promise<void> {
    if (this.sessionCertificate) return
    this.sessionCertificate = await createSessionCertificate()
  }

  private isPolite(): boolean {
    return this.slot === 'B'
  }

  private isManualAnswererWaiting(): boolean {
    return this.mode === 'manual' && this.slot === 'B' && !this.hasConnectedOnce
  }

  private createPeerConnection(): RTCPeerConnection {
    disposePeerConnection(this.pc)
    this.pendingCandidates = []
    this.makingOffer = false
    this.ignoreOffer = false
    this.failureReported = false
    this.candidates.reset()

    const pc = createConfiguredPeerConnection(this.sessionCertificate, this.mode)
    this.pc = pc

    pc.onicecandidate = (event) => {
      if (event.candidate?.candidate) {
        this.candidates.recordLocalLine(event.candidate.candidate)
        this.emitProgress()
      }
      if (this.mode !== 'online' || !event.candidate) return
      const payload = sanitizeOutgoingIceCandidate(event.candidate.toJSON() as SignalIcePayload)
      if (payload) this.signaling?.send({ type: 'ice', payload })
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
      this.progress.setIceState(state)
      if (state === 'disconnected' || state === 'failed') {
        if (this.hasConnectedOnce && this.mode === 'online') {
          this.inReconnect = true
          this.progress.markReconnecting()
          this.emitProgress()
          this.attemptRecovery()
          return
        }
        if (state === 'failed' && !this.isManualAnswererWaiting()) {
          void this.reportFailure(pc, 'ice-failed')
          return
        }
      }
      this.emitProgress()
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.disposed) return
      if (pc.connectionState === 'connected') {
        this.iceRestartAttempts = 0
        this.progress.setConnectionConnected()
        this.emitProgress()
        void this.refreshSafetyCode()
      } else if (pc.connectionState === 'failed' && !this.hasConnectedOnce && !this.isManualAnswererWaiting()) {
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
      this.inReconnect = false
      this.iceRestartAttempts = 0
      this.progress.setChannelOpen()
      this.emitProgress()
      this.heartbeat.start({
        isOpen: () => Boolean(this.channel && this.channel.readyState === 'open'),
        canRecover: () => this.mode === 'online',
        onTimeout: () => {
          this.inReconnect = true
          this.progress.markReconnecting()
          this.emitProgress()
          this.attemptRecovery()
        },
        onSendPing: (ts) => { this.sendRaw(JSON.stringify({ type: 'ping', ts })) },
      })
      void this.refreshSafetyCode()
      this.callbacks.onPhase('connected')
      this.callbacks.onChannelOpen(isReconnect)
    }

    channel.onclose = () => {
      if (this.channel !== channel || this.disposed) return
      this.heartbeat.stop()
      this.callbacks.onChannelClose()
      if (this.hasConnectedOnce && this.mode === 'online') {
        this.inReconnect = true
        this.progress.markReconnecting()
        this.emitProgress()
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
      this.progress.setPeerOnline(message.peerOnline)
      this.callbacks.onPeerOnline(message.peerOnline)
      this.emitProgress()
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
      this.progress.setPeerOnline(message.peerOnline)
      this.callbacks.onPeerOnline(message.peerOnline)
      if (message.peerOnline) {
        this.emitProgress()
        if (!this.pc) this.setupInitialPeerConnection()
        else if (this.channel?.readyState !== 'open') this.attemptRecovery()
      } else if (this.hasConnectedOnce) {
        this.inReconnect = true
        this.progress.markReconnecting()
        this.emitProgress()
      } else {
        this.emitProgress()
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
          sdp: sanitizeOutgoingSdp(this.pc.localDescription?.sdp ?? ''),
          ...(fresh ? { fresh: true } : {}),
        },
      })
      this.progress.markOfferExchanged()
      this.emitProgress()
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
      this.candidates.recordRemoteLine(payload.candidate)
      this.emitProgress()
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
      this.candidates.recordRemoteSdp(payload.sdp)
      const offerCollision = signalType === 'offer' && (this.makingOffer || pc.signalingState !== 'stable')
      this.ignoreOffer = !this.isPolite() && offerCollision
      if (this.ignoreOffer) return

      try {
        await pc.setRemoteDescription(payload)
        for (const candidate of this.pendingCandidates.splice(0)) {
          await pc.addIceCandidate(candidate).catch(() => {})
        }
        if (signalType === 'offer') {
          this.progress.markOfferExchanged()
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          this.signaling?.send({
            type: 'answer',
            payload: { type: 'answer', sdp: sanitizeOutgoingSdp(pc.localDescription?.sdp ?? '') },
          })
          this.progress.markAnswerExchanged()
        } else {
          this.progress.markAnswerExchanged()
        }
        this.emitProgress()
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
        this.progress.prepareNewAttempt()
        this.emitProgress()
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
      if (this.hasConnectedOnce) this.inReconnect = true
      this.progress.prepareNewAttempt()
      this.emitProgress()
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
    const diagnosis = await diagnosePeerFailureDetailed(targetPc, {
      mode: this.mode,
      slot: this.slot,
      trigger,
      observed: this.candidates.snapshot(),
    })
    if (this.disposed || (targetPc && this.pc !== targetPc) || this.isChannelOpen()) return
    this.inReconnect = false
    this.progress.markFailed()
    this.emitProgress()
    if (this.mode === 'online' && !this.hasConnectedOnce && this.signaling) {
      this.signaling.close(false)
      this.signaling = null
    }
    this.callbacks.onPhase('failed', diagnosis.message, diagnosis.hint)
  }

  private clearConnectTimeout(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private cleanupSession(): void {
    this.clearConnectTimeout()
    this.heartbeat.stop()
    this.inReconnect = false
    this.localManualOfferTag = null
    this.failureReported = false
    this.candidates.reset()
    window.removeEventListener('online', this.handleOnline)
    document.removeEventListener('visibilitychange', this.handleVisibility)
    if (this.channel) {
      this.channel.onopen = null
      this.channel.onclose = null
      this.channel.onmessage = null
      this.channel.close()
      this.channel = null
    }
    disposePeerConnection(this.pc)
    this.pc = null
    this.callbacks.onRtt(null)
  }
}
