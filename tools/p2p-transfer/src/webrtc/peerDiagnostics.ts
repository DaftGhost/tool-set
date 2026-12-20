import { MANUAL_WAIT_TIMEOUT_MESSAGE } from './peerConnectionConfig.ts'

export type FailureTrigger = 'wait-timeout' | 'connect-timeout' | 'ice-failed' | 'connection-failed'

export interface CandidateStat {
  address: string
  candidateType: string
}

export interface ObservedCandidates {
  local: CandidateStat[]
  remote: CandidateStat[]
}

interface PairStat {
  state: string
  requestsSent: number
  responsesReceived: number
}

function isUsableAddress(address: string): boolean {
  const lower = address.trim().toLowerCase()
  if (!lower) return false
  if (lower.startsWith('127.') || lower === '::1') return false
  if (lower.startsWith('169.254.') || lower.startsWith('fe80:')) return false
  return true
}

export function parseCandidateLine(line: string | undefined): CandidateStat | null {
  if (!line) return null
  const match = line.trim().match(/^(?:a=)?candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+\s+typ\s+(\S+)/i)
  if (!match) return null
  const address = match[1]!
  if (!isUsableAddress(address)) return null
  return {
    address,
    candidateType: match[2]!.toLowerCase(),
  }
}

function extractSdpCandidates(sdp: string | undefined): CandidateStat[] {
  if (!sdp) return []
  const result: CandidateStat[] = []
  for (const line of sdp.split(/\r?\n/)) {
    const parsed = parseCandidateLine(line)
    if (parsed) result.push(parsed)
  }
  return result
}

function mergeCandidates(...lists: CandidateStat[][]): CandidateStat[] {
  const seen = new Set<string>()
  const out: CandidateStat[] = []
  for (const list of lists) {
    for (const item of list) {
      if (!isUsableAddress(item.address)) continue
      const key = `${item.candidateType.toLowerCase()}:${item.address.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ address: item.address, candidateType: item.candidateType.toLowerCase() })
    }
  }
  return out
}

export class CandidateTracker {
  private readonly localMap = new Map<string, CandidateStat>()
  private readonly remoteMap = new Map<string, CandidateStat>()

  reset(): void {
    this.localMap.clear()
    this.remoteMap.clear()
  }

  private record(target: Map<string, CandidateStat>, line: string | undefined): void {
    const parsed = parseCandidateLine(line)
    if (!parsed) return
    const key = `${parsed.candidateType}:${parsed.address.toLowerCase()}`
    if (!target.has(key)) target.set(key, parsed)
  }

  recordLocalLine(line: string | undefined): void {
    this.record(this.localMap, line)
  }

  recordRemoteLine(line: string | undefined): void {
    this.record(this.remoteMap, line)
  }

  recordLocalSdp(sdp: string | undefined): void {
    for (const item of extractSdpCandidates(sdp)) {
      const key = `${item.candidateType}:${item.address.toLowerCase()}`
      if (!this.localMap.has(key)) this.localMap.set(key, item)
    }
  }

  recordRemoteSdp(sdp: string | undefined): void {
    for (const item of extractSdpCandidates(sdp)) {
      const key = `${item.candidateType}:${item.address.toLowerCase()}`
      if (!this.remoteMap.has(key)) this.remoteMap.set(key, item)
    }
  }

  snapshot(): ObservedCandidates {
    return {
      local: Array.from(this.localMap.values()),
      remote: Array.from(this.remoteMap.values()),
    }
  }
}

function classifyIpFamily(address: string): 'mdns' | 'ipv4' | 'ipv6' | 'other' {
  const lower = address.toLowerCase()
  if (lower.endsWith('.local')) return 'mdns'
  if (lower.includes(':')) return 'ipv6'
  if (lower.includes('.')) return 'ipv4'
  return 'other'
}

function privateIpv4Prefix(address: string): string | null {
  const parts = address.trim().split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
  if (octets.some((value) => value < 0 || value > 255)) return null
  const [a, b, c] = octets
  const isPrivate = a === 10
    || (a === 192 && b === 168)
    || (a === 172 && b! >= 16 && b! <= 31)
  return isPrivate ? `${a}.${b}.${c}` : null
}

function sharesPrivateSubnet(local: CandidateStat[], remote: CandidateStat[]): boolean {
  const localSubnets = new Set<string>()
  for (const item of local) {
    const prefix = privateIpv4Prefix(item.address)
    if (prefix) localSubnets.add(prefix)
  }
  if (localSubnets.size === 0) return false
  return remote.some((item) => {
    const prefix = privateIpv4Prefix(item.address)
    return prefix !== null && localSubnets.has(prefix)
  })
}

function hasIpFamilyMismatch(local: CandidateStat[], remote: CandidateStat[]): boolean {
  const localFamilies = new Set(local.map((c) => classifyIpFamily(c.address)))
  const remoteFamilies = new Set(remote.map((c) => classifyIpFamily(c.address)))
  return !localFamilies.has('mdns')
    && !remoteFamilies.has('mdns')
    && (localFamilies.has('ipv4') || localFamilies.has('ipv6'))
    && (remoteFamilies.has('ipv4') || remoteFamilies.has('ipv6'))
    && !(localFamilies.has('ipv4') && remoteFamilies.has('ipv4'))
    && !(localFamilies.has('ipv6') && remoteFamilies.has('ipv6'))
}

function formatCandidateSummary(list: CandidateStat[]): string {
  if (list.length === 0) return '0 个'
  let mdns = 0
  let srflx = 0
  let hostIpv4 = 0
  let hostIpv6 = 0
  let other = 0
  for (const item of list) {
    const family = classifyIpFamily(item.address)
    if (item.candidateType === 'srflx') srflx += 1
    else if (family === 'mdns') mdns += 1
    else if (family === 'ipv4') hostIpv4 += 1
    else if (family === 'ipv6') hostIpv6 += 1
    else other += 1
  }
  const parts: string[] = []
  if (hostIpv4 > 0) parts.push(`${hostIpv4} 个局域网 IPv4`)
  if (hostIpv6 > 0) parts.push(`${hostIpv6} 个 IPv6`)
  if (mdns > 0) parts.push(`${mdns} 个 .local`)
  if (srflx > 0) parts.push(`${srflx} 个公网 srflx`)
  if (other > 0) parts.push(`${other} 个其他候选`)
  return parts.join('、')
}

export async function diagnosePeerFailure(
  pc: RTCPeerConnection | null,
  opts: {
    mode: 'online' | 'manual'
    slot: 'A' | 'B'
    trigger: FailureTrigger
    observed?: ObservedCandidates
  },
): Promise<string> {
  if (opts.trigger === 'wait-timeout') {
    return MANUAL_WAIT_TIMEOUT_MESSAGE
  }

  const statsLocal: CandidateStat[] = []
  const statsRemote: CandidateStat[] = []
  const pairs: PairStat[] = []

  if (pc && typeof pc.getStats === 'function') {
    try {
      const report = await pc.getStats()
      report.forEach((raw) => {
        const entry = raw as unknown as Record<string, unknown>
        if (entry.type === 'local-candidate') {
          statsLocal.push({
            address: String(entry.address ?? entry.ip ?? ''),
            candidateType: String(entry.candidateType ?? ''),
          })
        } else if (entry.type === 'remote-candidate') {
          statsRemote.push({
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
      // Fall back to observed/SDP candidates when stats are unavailable.
    }
  }

  const iceSucceeded = pc?.iceConnectionState === 'connected'
    || pc?.iceConnectionState === 'completed'
    || pairs.some((pair) => pair.state === 'succeeded')
  if (iceSucceeded) {
    return '网络直连路径已打通，但端到端加密通道（DTLS/SCTP）握手失败，请重试。'
  }

  const allLocal = mergeCandidates(
    opts.observed?.local ?? [],
    extractSdpCandidates(pc?.localDescription?.sdp),
    statsLocal,
  )
  const allRemote = mergeCandidates(
    opts.observed?.remote ?? [],
    extractSdpCandidates(pc?.remoteDescription?.sdp),
    statsRemote,
  )
  const localSummary = formatCandidateSummary(allLocal)
  const remoteSummary = formatCandidateSummary(allRemote)

  if (allLocal.length === 0) {
    return '未能获取本机可用网络地址（本机候选 0 个），请检查网络连接或浏览器 WebRTC 隐私设置/扩展。'
  }
  if (allRemote.length === 0) {
    if (opts.mode === 'manual' && opts.slot === 'B') return MANUAL_WAIT_TIMEOUT_MESSAGE
    return `确实未收到对方的任何网络候选地址（本机：${localSummary}；收到对方：0 个）。请检查对方浏览器的 WebRTC 隐私设置/扩展或网络连接。`
  }

  const remoteOnlyMdns = allRemote.every((c) => classifyIpFamily(c.address) === 'mdns')
  const remoteHasSrflx = allRemote.some((c) => c.candidateType === 'srflx')
  const familyMismatch = hasIpFamilyMismatch(allLocal, allRemote)

  if (statsRemote.length === 0 && pairs.length === 0) {
    if (remoteOnlyMdns) {
      return `已收到对方的局域网 mDNS 地址（${remoteSummary}），但本机未能解析为 IP（本机：${localSummary}）。请检查跨设备 mDNS（UDP 5353）、路由器组播隔离或代理设置。`
    }
    if (familyMismatch) {
      return `双方网络地址族不兼容（本机：${localSummary}；对方：${remoteSummary}），未能形成候选对。请确保两台设备连接到同一 Wi-Fi。`
    }
    return `已收到对方网络地址（${remoteSummary}），但浏览器未能建立任何候选对（本机：${localSummary}）。请检查浏览器 WebRTC 策略或代理设置。`
  }

  const totalRequestsSent = pairs.reduce((sum, pair) => sum + pair.requestsSent, 0)
  const totalResponsesReceived = pairs.reduce((sum, pair) => sum + pair.responsesReceived, 0)

  if (totalRequestsSent === 0) {
    if (remoteOnlyMdns) {
      return `对方仅提供了局域网 mDNS 地址（${remoteSummary}）且本机无法解析，探测包未能发出（本机：${localSummary}）。请检查系统防火墙/mDNS 服务或代理设置。`
    }
    if (familyMismatch) {
      return `双方网络地址族不兼容（本机：${localSummary}；对方：${remoteSummary}），探测包未能发出。请确保两台设备连接到同一 Wi-Fi。`
    }
    return `本机未能发出直连探测包（本机：${localSummary}；对方：${remoteSummary}），请检查系统防火墙或代理软件是否拦截了本地 UDP 流量。`
  }

  if (totalResponsesReceived === 0) {
    if (sharesPrivateSubnet(allLocal, allRemote)) {
      return `双方已在同一局域网，但向对方发送 ${totalRequestsSent} 次直连探测均无响应（本机：${localSummary}；对方：${remoteSummary}）。请检查是否开启了 VPN/代理（TUN 接管局域网流量）或路由器 AP 隔离。`
    }
    if (remoteHasSrflx) {
      return `已向对方发送 ${totalRequestsSent} 次直连探测均无响应（本机：${localSummary}；对方：${remoteSummary}），当前网络防火墙或 NAT 拦截了点对点流量（未配置中继服务器）。请切换到同一局域网后重试。`
    }
    return `已向对方局域网地址发送 ${totalRequestsSent} 次探测均无响应（本机：${localSummary}；对方：${remoteSummary}），数据包未能到达对方主机。请确认双方在同一局域网（未开启 AP 隔离）且对方未关闭等待页。`
  }

  return `已收到对方探测响应，但双向直连路径协商失败（本机：${localSummary}；对方：${remoteSummary}，可能被单向防火墙或对称型 NAT 拦截）。请切换到同一局域网后重试。`
}
