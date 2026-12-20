import { MANUAL_WAIT_TIMEOUT_MESSAGE } from './peerConnectionConfig.ts'
import type { FailureHint } from './peerConnectionConfig.ts'

export type FailureTrigger = 'wait-timeout' | 'connect-timeout' | 'ice-failed' | 'connection-failed'

export interface PeerFailureDiagnosis {
  message: string
  hint?: FailureHint
}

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
  requestsSent: number | null
  responsesReceived: number | null
}

type CameraPermissionState = 'granted' | 'prompt' | 'denied' | 'unsupported'

async function queryCameraPermissionState(): Promise<CameraPermissionState> {
  if (typeof navigator === 'undefined' || typeof navigator.permissions?.query !== 'function') {
    return 'unsupported'
  }
  try {
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName })
    if (status.state === 'granted' || status.state === 'prompt' || status.state === 'denied') {
      return status.state
    }
    return 'unsupported'
  } catch {
    return 'unsupported'
  }
}

function buildLocalMdnsDiagnosis(
  localSummary: string,
  remoteSummary: string,
  cameraState: CameraPermissionState,
): PeerFailureDiagnosis {
  if (cameraState === 'granted') {
    return {
      message: `直连未成功：本机浏览器仍将局域网 IP 隐藏为 .local（本机：${localSummary}；对方：${remoteSummary}）。请检查浏览器 WebRTC 本地 IP 隐藏设置/隐私扩展，或开启 VPN“绕过局域网”后重试。`,
    }
  }
  return {
    message: `直连未成功：本机浏览器当前将局域网 IP 隐藏为 .local（本机：${localSummary}；对方：${remoteSummary}）。若两台设备在同一局域网，请开启 VPN“绕过局域网”，或授予本站持久摄像头权限（不要选“仅此次允许”）以放开局域网 IP 后重试。`,
    hint: 'grant-camera-for-lan-ip',
  }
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

function isPublicIpv6(address: string): boolean {
  if (classifyIpFamily(address) !== 'ipv6') return false
  return !/^(?:fe80|fc|fd)/i.test(address.trim())
}

function hasPublicCandidate(list: CandidateStat[]): boolean {
  return list.some((item) => {
    if (item.candidateType === 'srflx') return true
    if (isPublicIpv6(item.address)) return true
    return classifyIpFamily(item.address) === 'ipv4' && privateIpv4Prefix(item.address) === null
  })
}

function buildCrossNetworkMessage(
  prefix: string,
  localSummary: string,
  remoteSummary: string,
  flags: {
    localHasSrflx: boolean
    remoteHasSrflx: boolean
    localHasPublicIpv6: boolean
    remoteHasPublicIpv6: boolean
    remoteHasPublic: boolean
  },
): string {
  if (!flags.remoteHasSrflx && flags.remoteHasPublicIpv6) {
    return `${prefix}（本机：${localSummary}；对方：${remoteSummary}），对方未获取到公网 IPv4（STUN 无响应），且 IPv6 直连未打通。请检查双方 VPN/代理是否拦截了 UDP 或 IPv6，或切换至同一局域网后重试。`
  }
  if (!flags.localHasSrflx && flags.localHasPublicIpv6 && flags.remoteHasPublic) {
    return `${prefix}（本机：${localSummary}；对方：${remoteSummary}），本机未获取到公网 IPv4（STUN 无响应），且 IPv6 直连未打通。请检查本机 VPN/代理是否拦截了 UDP 或 IPv6，或切换至同一局域网后重试。`
  }
  return `${prefix}（本机：${localSummary}；对方：${remoteSummary}），当前网络防火墙、对称型 NAT 或 VPN/代理拦截了点对点 UDP/IPv6 流量（未配置中继服务器）。可尝试关闭或调整代理，或切换至同一局域网后重试。`
}

function formatCandidateSummary(list: CandidateStat[]): string {
  if (list.length === 0) return '0 个'
  let mdns = 0
  let srflx = 0
  let privateIpv4 = 0
  let publicIpv4 = 0
  let hostIpv6 = 0
  let other = 0
  for (const item of list) {
    const family = classifyIpFamily(item.address)
    if (item.candidateType === 'srflx') srflx += 1
    else if (family === 'mdns') mdns += 1
    else if (family === 'ipv4') {
      if (privateIpv4Prefix(item.address) !== null) privateIpv4 += 1
      else publicIpv4 += 1
    }
    else if (family === 'ipv6') hostIpv6 += 1
    else other += 1
  }
  const parts: string[] = []
  if (privateIpv4 > 0) parts.push(`${privateIpv4} 个私网 IPv4`)
  if (publicIpv4 > 0) parts.push(`${publicIpv4} 个公网 IPv4`)
  if (hostIpv6 > 0) parts.push(`${hostIpv6} 个 IPv6`)
  if (mdns > 0) parts.push(`${mdns} 个 .local`)
  if (srflx > 0) parts.push(`${srflx} 个公网 srflx`)
  if (other > 0) parts.push(`${other} 个其他候选`)
  return parts.join('、')
}

export async function diagnosePeerFailureDetailed(
  pc: RTCPeerConnection | null,
  opts: {
    mode: 'online' | 'manual'
    slot: 'A' | 'B'
    trigger: FailureTrigger
    observed?: ObservedCandidates
    cameraPermission?: CameraPermissionState
  },
): Promise<PeerFailureDiagnosis> {
  if (opts.trigger === 'wait-timeout') {
    return { message: MANUAL_WAIT_TIMEOUT_MESSAGE }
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
            requestsSent: typeof entry.requestsSent === 'number' ? entry.requestsSent : null,
            responsesReceived: typeof entry.responsesReceived === 'number' ? entry.responsesReceived : null,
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
    return { message: '网络直连路径已打通，但端到端加密通道（DTLS/SCTP）握手失败，请重试。' }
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
    return { message: '未能获取本机可用网络地址（本机候选 0 个），请检查网络连接或浏览器 WebRTC 隐私设置/扩展。' }
  }
  if (allRemote.length === 0) {
    if (opts.mode === 'manual' && opts.slot === 'B') return { message: MANUAL_WAIT_TIMEOUT_MESSAGE }
    return { message: `确实未收到对方的任何网络候选地址（本机：${localSummary}；收到对方：0 个）。请检查对方浏览器的 WebRTC 隐私设置/扩展或网络连接。` }
  }

  const remoteOnlyMdns = allRemote.every((c) => classifyIpFamily(c.address) === 'mdns')
  const localHasSrflx = allLocal.some((c) => c.candidateType === 'srflx')
  const remoteHasSrflx = allRemote.some((c) => c.candidateType === 'srflx')
  const localHasPublicIpv6 = allLocal.some((c) => isPublicIpv6(c.address))
  const remoteHasPublicIpv6 = allRemote.some((c) => isPublicIpv6(c.address))
  const localHasPublic = hasPublicCandidate(allLocal)
  const remoteHasPublic = hasPublicCandidate(allRemote)
  const crossNetworkFlags = {
    localHasSrflx,
    remoteHasSrflx,
    localHasPublicIpv6,
    remoteHasPublicIpv6,
    remoteHasPublic,
  }
  const familyMismatch = hasIpFamilyMismatch(allLocal, allRemote)
  const localHasMdns = allLocal.some((c) => classifyIpFamily(c.address) === 'mdns')
  const localHasPrivateIpv4 = allLocal.some((c) => privateIpv4Prefix(c.address) !== null)
  const remoteHasLanCandidate = allRemote.some((c) => privateIpv4Prefix(c.address) !== null || classifyIpFamily(c.address) === 'mdns')
  const localConcealingLan = localHasMdns && !localHasPrivateIpv4 && remoteHasLanCandidate

  const resolveLocalMdns = async () => {
    const cameraState = opts.cameraPermission ?? await queryCameraPermissionState()
    return buildLocalMdnsDiagnosis(localSummary, remoteSummary, cameraState)
  }

  if (statsRemote.length === 0 && pairs.length === 0) {
    if (remoteOnlyMdns) {
      return { message: `已收到对方的局域网 mDNS 地址（${remoteSummary}），但本机未能解析为 IP（本机：${localSummary}）。请检查跨设备 mDNS（UDP 5353）、路由器组播隔离或代理设置。` }
    }
    if (familyMismatch) {
      return { message: `双方网络地址族不兼容（本机：${localSummary}；对方：${remoteSummary}），未能形成候选对。请检查双方网络的 IPv4/IPv6 支持或代理设置，或切换至同一局域网后重试。` }
    }
    if (localConcealingLan) return resolveLocalMdns()
    return { message: `已收到对方网络地址（${remoteSummary}），但浏览器未能建立任何候选对（本机：${localSummary}）。请检查浏览器 WebRTC 策略或代理设置。` }
  }

  const hasRequestStats = pairs.some((pair) => pair.requestsSent !== null)
  const totalRequestsSent = pairs.reduce((sum, pair) => sum + (pair.requestsSent ?? 0), 0)
  const totalResponsesReceived = pairs.reduce((sum, pair) => sum + (pair.responsesReceived ?? 0), 0)

  if (pairs.length === 0 || !hasRequestStats) {
    if (localConcealingLan) return resolveLocalMdns()
    if (sharesPrivateSubnet(allLocal, allRemote)) {
      return { message: `双方已在同一局域网，但点对点直连探测均未得到响应（本机：${localSummary}；对方：${remoteSummary}）。请检查是否开启了 VPN/代理（TUN 接管局域网流量）或路由器 AP 隔离。` }
    }
    if (remoteHasPublic || localHasPublic) {
      return { message: buildCrossNetworkMessage('跨网直连未能建立', localSummary, remoteSummary, crossNetworkFlags) }
    }
    return { message: `向对方内网地址建连失败（本机：${localSummary}；对方：${remoteSummary}），双方未获取到公网地址且不在同一网段。请检查是否开启了 AP 隔离，或确认双方网络可达后重试。` }
  }

  if (totalRequestsSent === 0) {
    if (remoteOnlyMdns) {
      return { message: `对方仅提供了局域网 mDNS 地址（${remoteSummary}）且本机无法解析，探测包未能发出（本机：${localSummary}）。请检查系统防火墙/mDNS 服务或代理设置。` }
    }
    if (familyMismatch) {
      return { message: `双方网络地址族不兼容（本机：${localSummary}；对方：${remoteSummary}），探测包未能发出。请检查双方网络的 IPv4/IPv6 支持或代理设置，或切换至同一局域网后重试。` }
    }
    if (localConcealingLan) return resolveLocalMdns()
    return { message: `本机未能发出直连探测包（本机：${localSummary}；对方：${remoteSummary}），请检查系统防火墙或代理软件是否拦截了本地 UDP 流量。` }
  }

  if (totalResponsesReceived === 0) {
    if (sharesPrivateSubnet(allLocal, allRemote)) {
      return { message: `双方已在同一局域网，但向对方发送 ${totalRequestsSent} 次直连探测均无响应（本机：${localSummary}；对方：${remoteSummary}）。请检查是否开启了 VPN/代理（TUN 接管局域网流量）或路由器 AP 隔离。` }
    }
    if (localConcealingLan) return resolveLocalMdns()
    if (remoteHasPublic || localHasPublic) {
      return { message: buildCrossNetworkMessage(`已向对方发送 ${totalRequestsSent} 次直连探测均无响应`, localSummary, remoteSummary, crossNetworkFlags) }
    }
    return { message: `已向对方内网地址发送 ${totalRequestsSent} 次探测均无响应（本机：${localSummary}；对方：${remoteSummary}），双方未获取到公网地址且不在同一网段，数据包未能到达对方主机。请检查是否开启了 AP 隔离或双方是否在同一网段。` }
  }

  return { message: `已收到对方探测响应，但双向直连路径协商失败（本机：${localSummary}；对方：${remoteSummary}，可能被单向防火墙或对称型 NAT 拦截）。可尝试关闭或调整代理（允许 UDP/IPv6），或切换至同一局域网后重试。` }
}

export async function diagnosePeerFailure(
  pc: RTCPeerConnection | null,
  opts: {
    mode: 'online' | 'manual'
    slot: 'A' | 'B'
    trigger: FailureTrigger
    observed?: ObservedCandidates
    cameraPermission?: CameraPermissionState
  },
): Promise<string> {
  return (await diagnosePeerFailureDetailed(pc, opts)).message
}
