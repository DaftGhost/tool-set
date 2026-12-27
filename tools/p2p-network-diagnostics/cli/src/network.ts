import os from 'node:os'
import type { CandidateKind, IpFamily } from '../../shared/protocol.ts'

export interface LocalInterfaceAddress {
  interfaceName: string
  ip: string
  family: IpFamily
  kind: Exclude<CandidateKind, 'stun-reflexive'>
  networkLabel: string
}

const VIRTUAL_LAN_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /^tailscale/i, label: 'Tailscale' },
  { pattern: /^zt/i, label: 'ZeroTier' },
  { pattern: /radmin/i, label: 'Radmin VPN' },
  { pattern: /hamachi/i, label: 'Hamachi' },
]

const VPN_PATTERN = /^(tun|tap|wg|ppp|utun|ipsec|vpn)|wireguard|openvpn|clash|surge|proton|mullvad|warp/i

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const a = Number(parts[0])
  const b = Number(parts[1])
  return a === 100 && b >= 64 && b <= 127
}

export function isExcludedAddress(ip: string, family: IpFamily, internal: boolean): boolean {
  if (internal) return true
  const lower = ip.toLowerCase()
  if (family === 4) {
    if (lower === '0.0.0.0' || lower.startsWith('127.') || lower.startsWith('169.254.')) return true
    const firstOctet = Number(lower.split('.')[0])
    if (firstOctet >= 224 && firstOctet <= 239) return true
    return false
  }
  if (lower === '::' || lower === '::1') return true
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true
  if (lower.startsWith('ff')) return true
  return false
}

/**
 * Classifies an interface strictly by OS interface name / subnet.
 * Never infers whether a VPN or virtual LAN uses relaying underneath.
 */
export function classifyInterface(
  interfaceName: string,
  ip: string,
  family: IpFamily,
): { kind: Exclude<CandidateKind, 'stun-reflexive'>; networkLabel: string } {
  for (const entry of VIRTUAL_LAN_PATTERNS) {
    if (entry.pattern.test(interfaceName)) {
      return { kind: 'virtual-lan', networkLabel: `${entry.label} (${interfaceName})` }
    }
  }
  if (family === 4 && isTailscaleCgnat(ip)) {
    return { kind: 'virtual-lan', networkLabel: `虚拟组网 (${interfaceName})` }
  }
  if (VPN_PATTERN.test(interfaceName)) {
    return { kind: 'vpn', networkLabel: `VPN (${interfaceName})` }
  }
  return { kind: 'physical', networkLabel: interfaceName }
}

export function enumerateLocalAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LocalInterfaceAddress[] {
  const results: LocalInterfaceAddress[] = []
  const seen = new Set<string>()
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue
    for (const info of entries) {
      const family: IpFamily | null = info.family === 'IPv4' ? 4 : info.family === 'IPv6' ? 6 : null
      if (!family) continue
      const ip = info.address.split('%')[0]!
      if (isExcludedAddress(ip, family, info.internal)) continue
      const dedupeKey = `${family}:${ip}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const { kind, networkLabel } = classifyInterface(interfaceName, ip, family)
      results.push({ interfaceName, ip, family, kind, networkLabel })
    }
  }
  return results
}

export function getDeviceName(): string {
  const name = os.hostname().trim()
  return name.length > 0 ? name.slice(0, 128) : 'unknown-device'
}
