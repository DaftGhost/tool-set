import { MANUAL_WAIT_TIMEOUT_MESSAGE } from './peerConnectionConfig.ts'

export type FailureTrigger = 'wait-timeout' | 'connect-timeout' | 'ice-failed' | 'connection-failed'

interface CandidateStat {
  address: string
  candidateType: string
}

interface PairStat {
  state: string
  requestsSent: number
  responsesReceived: number
}

function countSdpCandidates(sdp: string | undefined): number {
  if (!sdp) return 0
  return sdp.match(/^a=candidate:/gm)?.length ?? 0
}

function classifyIpFamily(address: string): 'mdns' | 'ipv4' | 'ipv6' | 'other' {
  const lower = address.toLowerCase()
  if (lower.endsWith('.local')) return 'mdns'
  if (lower.includes(':')) return 'ipv6'
  if (lower.includes('.')) return 'ipv4'
  return 'other'
}

export async function diagnosePeerFailure(
  pc: RTCPeerConnection | null,
  opts: { mode: 'online' | 'manual'; slot: 'A' | 'B'; trigger: FailureTrigger },
): Promise<string> {
  if (opts.trigger === 'wait-timeout') {
    return MANUAL_WAIT_TIMEOUT_MESSAGE
  }

  const localCandidates: CandidateStat[] = []
  const remoteCandidates: CandidateStat[] = []
  const pairs: PairStat[] = []

  if (pc && typeof pc.getStats === 'function') {
    try {
      const report = await pc.getStats()
      report.forEach((raw) => {
        const entry = raw as unknown as Record<string, unknown>
        if (entry.type === 'local-candidate') {
          localCandidates.push({
            address: String(entry.address ?? entry.ip ?? ''),
            candidateType: String(entry.candidateType ?? ''),
          })
        } else if (entry.type === 'remote-candidate') {
          remoteCandidates.push({
            address: String(entry.address ?? entry.ip ?? ''),
            candidateType: String(entry.candidateType ?? ''),
          })
        } else if (entry.type === 'candidate-pair') {
          pairs.push({
            state: String(entry.state ?? ''),
            requestsSent: Number(entry.requestsSent ?? 0),
            responsesReceived: Number(entry.responsesReceived ?? 0),
          })
        }
      })
    } catch {
      // Fall back to SDP inspection below when stats are unavailable.
    }
  }

  const iceSucceeded = pc?.iceConnectionState === 'connected'
    || pc?.iceConnectionState === 'completed'
    || pairs.some((pair) => pair.state === 'succeeded')
  if (iceSucceeded) {
    return '网络直连路径已打通，但端到端加密通道（DTLS/SCTP）握手失败，请重试。'
  }

  if (localCandidates.length === 0 && remoteCandidates.length === 0 && pairs.length === 0) {
    const localSdp = pc?.localDescription?.sdp
    const remoteSdp = pc?.remoteDescription?.sdp
    if (localSdp && countSdpCandidates(localSdp) === 0) {
      return '未能获取本机可用网络地址，请检查网络连接或浏览器 WebRTC 权限设置。'
    }
    if (remoteSdp && countSdpCandidates(remoteSdp) === 0) {
      if (opts.mode === 'manual' && opts.slot === 'B') return MANUAL_WAIT_TIMEOUT_MESSAGE
      return '未收到对方的可用网络地址，请确认对方页面正常后重试。'
    }
    if (opts.trigger === 'connect-timeout') {
      return opts.mode === 'manual'
        ? '建立点对点连接超时（30 秒内未完成直连握手），请确认对方仍在等待界面且双方网络互通。'
        : '建立点对点连接超时（15 秒内未完成直连握手），请确认双方网络互通后重试。'
    }
    return '点对点 ICE 连接检查失败，双方网络无法直接互通（未配置中继服务器）。'
  }

  if (localCandidates.length === 0) {
    return '未能获取本机可用网络地址，请检查网络连接或浏览器 WebRTC 权限设置。'
  }
  if (remoteCandidates.length === 0) {
    if (opts.mode === 'manual' && opts.slot === 'B') return MANUAL_WAIT_TIMEOUT_MESSAGE
    return '未收到对方的可用网络地址，请确认对方页面正常后重试。'
  }

  const totalRequestsSent = pairs.reduce((sum, pair) => sum + pair.requestsSent, 0)
  const totalResponsesReceived = pairs.reduce((sum, pair) => sum + pair.responsesReceived, 0)
  const remoteOnlyMdns = remoteCandidates.every((c) => classifyIpFamily(c.address) === 'mdns')
  const remoteHasSrflx = remoteCandidates.some((c) => c.candidateType === 'srflx')

  const localFamilies = new Set(localCandidates.map((c) => classifyIpFamily(c.address)))
  const remoteFamilies = new Set(remoteCandidates.map((c) => classifyIpFamily(c.address)))
  const hasIpFamilyMismatch = !localFamilies.has('mdns')
    && !remoteFamilies.has('mdns')
    && (localFamilies.has('ipv4') || localFamilies.has('ipv6'))
    && (remoteFamilies.has('ipv4') || remoteFamilies.has('ipv6'))
    && !(localFamilies.has('ipv4') && remoteFamilies.has('ipv4'))
    && !(localFamilies.has('ipv6') && remoteFamilies.has('ipv6'))

  if (totalRequestsSent === 0) {
    if (remoteOnlyMdns) {
      return '对方仅提供了局域网 mDNS（.local）地址且本机无法解析，探测包未能发出。请检查系统防火墙/mDNS 服务，或改用在线配对。'
    }
    if (hasIpFamilyMismatch) {
      return '双方网络地址族不兼容（IPv4 与 IPv6 不匹配），探测包未能发出。请确保两台设备连接到同一 Wi-Fi。'
    }
    return '本机未能发出直连探测包，请检查系统防火墙或代理软件是否拦截了本地 UDP 流量。'
  }

  if (totalResponsesReceived === 0) {
    if (remoteHasSrflx) {
      return `已向对方发送 ${totalRequestsSent} 次直连探测均无响应，当前网络防火墙或 NAT 拦截了点对点流量（未配置中继服务器）。请切换到同一局域网后重试。`
    }
    return `已向对方局域网地址发送 ${totalRequestsSent} 次探测均无响应，数据包未能到达对方主机。请确认双方在同一局域网（未开启 AP 隔离）且对方未关闭等待页。`
  }

  return '已收到对方探测响应，但双向直连路径协商失败（被单向防火墙或对称型 NAT 拦截）。请切换到同一局域网后重试。'
}
