export type ConnectionPhase =
  | 'idle'
  | 'waiting-peer'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'closed'

export type FailureHint = 'grant-camera-for-lan-ip'

export interface PeerCallbacks {
  onPhase(phase: ConnectionPhase, detail?: string, hint?: FailureHint): void
  onChannelOpen(isReconnect: boolean): void
  onChannelClose(): void
  onChannelMessage(data: string | ArrayBuffer): void
  onSafetyCode(code: string | null): void
  onRtt(rttMs: number | null): void
  onPeerOnline(online: boolean): void
}

export const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
}

export const CONNECT_TIMEOUT_MS = 15_000
export const MANUAL_CONNECT_TIMEOUT_MS = 30_000
export const MANUAL_WAIT_TIMEOUT_MS = 180_000
export const HEARTBEAT_INTERVAL_MS = 10_000
export const MAX_MISSED_PONGS = 2
export const MANUAL_GATHER_TIMEOUT_MS = 4_000

export const NAT_FAIL_MESSAGE = '当前网络环境限制了点对点直连（未配置中继服务器）。建议切换到同一 Wi-Fi / 局域网或更换网络后重试。'
export const MANUAL_WAIT_TIMEOUT_MESSAGE = '等待对方扫描回执超时（已超过 3 分钟），请重新发起离线连接。'
export const MANUAL_ANSWER_MISMATCH_MESSAGE = '此回执二维码与当前邀请不匹配，请扫描当前配对生成的回执二维码。'
export const WEBRTC_UNAVAILABLE_MESSAGE = '当前浏览器的 WebRTC 已被禁用或不受支持（常见原因：防 WebRTC 泄漏/隐私扩展拦截）。请为本站放行或临时关闭相关扩展后重试。'

export function isWebRtcAvailable(): boolean {
  return typeof RTCPeerConnection === 'function'
}

export async function createSessionCertificate(): Promise<RTCCertificate | null> {
  if (!isWebRtcAvailable() || typeof RTCPeerConnection.generateCertificate !== 'function') return null
  try {
    const keygen: EcKeyGenParams = { name: 'ECDSA', namedCurve: 'P-256' }
    return await RTCPeerConnection.generateCertificate(keygen)
  } catch {
    return null
  }
}

export function createConfiguredPeerConnection(certificate: RTCCertificate | null): RTCPeerConnection {
  if (!isWebRtcAvailable()) {
    throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
  }
  const config: RTCConfiguration = certificate
    ? { ...RTC_CONFIG, certificates: [certificate] }
    : RTC_CONFIG
  try {
    return new RTCPeerConnection(config)
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(WEBRTC_UNAVAILABLE_MESSAGE)
    }
    throw error
  }
}

export function disposePeerConnection(pc: RTCPeerConnection | null): void {
  if (!pc) return
  pc.onicecandidate = null
  pc.oniceconnectionstatechange = null
  pc.onconnectionstatechange = null
  pc.onnegotiationneeded = null
  pc.ondatachannel = null
  pc.close()
}

export function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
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
