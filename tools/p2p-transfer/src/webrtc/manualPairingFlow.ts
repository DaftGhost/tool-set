import { encodeCompactSdp, extractOfferTag, decodeManualPayloadWithMeta } from './compactSdp.ts'
import type { ConnectionProgressTracker } from './connectionProgress.ts'
import {
  MANUAL_ANSWER_MISMATCH_MESSAGE,
  MANUAL_CONNECT_TIMEOUT_MS,
  MANUAL_GATHER_TIMEOUT_MS,
  MANUAL_WAIT_TIMEOUT_MS,
  waitForIceGathering,
} from './peerConnectionConfig.ts'
import type { CandidateTracker } from './peerDiagnostics.ts'
import type { FailureTrigger } from './peerDiagnostics.ts'

export interface ManualFlowContext {
  resetForManual(slot: 'A' | 'B'): void
  ensureCertificate(): Promise<void>
  createPeerConnection(): RTCPeerConnection
  attachDataChannel(channel: RTCDataChannel): void
  getPeerConnection(): RTCPeerConnection | null
  getOfferTag(): string | null
  setOfferTag(tag: string | null): void
  candidates: CandidateTracker
  progress: ConnectionProgressTracker
  emitProgress(): void
  onPhase(phase: 'waiting-peer' | 'connecting', detail?: string): void
  startConnectTimeout(timeoutMs: number, trigger: FailureTrigger): void
  refreshSafetyCode(): Promise<void>
}

export async function runCreateManualOffer(ctx: ManualFlowContext): Promise<string> {
  ctx.resetForManual('A')
  ctx.progress.setManualGathering()
  ctx.emitProgress()
  await ctx.ensureCertificate()

  const pc = ctx.createPeerConnection()
  ctx.attachDataChannel(pc.createDataChannel('p2p-transfer', { ordered: true }))
  const offer = await pc.createOffer()
  await pc.setLocalDescription(offer)
  await waitForIceGathering(pc, MANUAL_GATHER_TIMEOUT_MS)
  const localSdp = pc.localDescription?.sdp ?? ''
  ctx.candidates.recordLocalSdp(localSdp)
  ctx.setOfferTag(extractOfferTag(localSdp))
  ctx.progress.setManualReady()
  ctx.emitProgress()
  ctx.onPhase('waiting-peer', '等待对方扫码或粘贴应答码')
  return encodeCompactSdp('offer', localSdp)
}

export async function runAcceptManualOffer(ctx: ManualFlowContext, rawOffer: string): Promise<string> {
  const parsed = decodeManualPayloadWithMeta(rawOffer, 'offer')
  const offerTag = extractOfferTag(parsed.description.sdp ?? '')
  ctx.resetForManual('B')
  ctx.progress.setManualGathering()
  ctx.emitProgress()
  await ctx.ensureCertificate()

  const pc = ctx.createPeerConnection()
  ctx.candidates.recordRemoteSdp(parsed.description.sdp)
  await pc.setRemoteDescription(parsed.description)
  const answer = await pc.createAnswer()
  await pc.setLocalDescription(answer)
  await waitForIceGathering(pc, MANUAL_GATHER_TIMEOUT_MS)
  ctx.candidates.recordLocalSdp(pc.localDescription?.sdp)
  ctx.progress.setManualReady()
  ctx.emitProgress()
  ctx.onPhase('connecting', '等待对方扫描回执二维码…')
  ctx.startConnectTimeout(MANUAL_WAIT_TIMEOUT_MS, 'wait-timeout')
  return encodeCompactSdp('answer', pc.localDescription?.sdp ?? '', { offerTag })
}

export async function runApplyManualAnswer(ctx: ManualFlowContext, rawAnswer: string): Promise<void> {
  const parsed = decodeManualPayloadWithMeta(rawAnswer, 'answer')
  const pc = ctx.getPeerConnection()
  if (!pc) throw new Error('请先生成邀请二维码。')
  const localTag = ctx.getOfferTag()
  if (parsed.offerTag && localTag && parsed.offerTag !== localTag) {
    throw new Error(MANUAL_ANSWER_MISMATCH_MESSAGE)
  }
  ctx.candidates.recordRemoteSdp(parsed.description.sdp)
  await pc.setRemoteDescription(parsed.description)
  ctx.progress.setManualAnswerApplied()
  ctx.emitProgress()
  ctx.onPhase('connecting')
  ctx.startConnectTimeout(MANUAL_CONNECT_TIMEOUT_MS, 'connect-timeout')
  await ctx.refreshSafetyCode()
}
