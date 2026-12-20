import { extractDtlsFingerprint } from './safetyCode.ts'

export const COMPACT_SDP_PREFIX = 'P2P1:'
const CODEC_VERSION = 1
const MAX_CANDIDATES = 6

type SetupRole = 'actpass' | 'active' | 'passive'
type CandidateType = 'host' | 'srflx'

interface ParsedCandidate {
  type: CandidateType
  address: string
  port: number
  rank: number
}

const SETUP_TO_CODE: Record<SetupRole, number> = {
  actpass: 0,
  active: 1,
  passive: 2,
}

const CODE_TO_SETUP: Record<number, SetupRole> = {
  0: 'actpass',
  1: 'active',
  2: 'passive',
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '')
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replaceAll('-', '+').replaceAll('_', '/')
  const padLen = (4 - (padded.length % 4)) % 4
  const binary = atob(`${padded}${'='.repeat(padLen)}`)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  return octets
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets
  return a === 10
    || (a === 192 && b === 168)
    || (a === 172 && b! >= 16 && b! <= 31)
}

function parseMdnsUuid(address: string): Uint8Array | null {
  const match = address.match(/^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i)
  if (!match) return null
  const hex = `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}`
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function formatMdnsUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.local`
}

function parseIpv6(address: string): Uint8Array | null {
  if (!address.includes(':') || address.includes('%')) return null
  const halves = address.split('::')
  if (halves.length > 2) return null

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return []
    const parts = segment.split(':')
    const values: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null
      values.push(Number.parseInt(part, 16))
    }
    return values
  }

  const head = parseGroups(halves[0]!)
  const tail = halves.length === 2 ? parseGroups(halves[1]!) : []
  if (!head || !tail) return null
  const missing = halves.length === 2 ? 8 - (head.length + tail.length) : 0
  if (missing < 0 || (halves.length === 1 && head.length !== 8)) return null

  const groups = [...head, ...Array<number>(missing).fill(0), ...tail]
  if (groups.length !== 8) return null
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i]! >>> 8) & 0xff
    bytes[i * 2 + 1] = groups[i]! & 0xff
  }
  return bytes
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) {
    const value = ((bytes[i]! << 8) | bytes[i + 1]!) >>> 0
    groups.push(value.toString(16))
  }
  return groups.join(':')
}

function rankCandidate(type: CandidateType, address: string): number {
  const ipv4 = parseIpv4(address)
  if (ipv4) {
    if (ipv4[0] === 127 || (ipv4[0] === 169 && ipv4[1] === 254)) return 99
    if (type === 'host' && ipv4[0] === 192 && ipv4[1] === 168) return 1
    if (type === 'host' && isPrivateIpv4(ipv4)) return 2
    if (type === 'srflx') return 4
    return 5
  }
  if (type === 'host' && parseMdnsUuid(address)) return 3
  const lower = address.toLowerCase()
  if (lower === '::1' || lower.startsWith('fe80:')) return 98
  return 6
}

function extractCandidates(sdp: string): ParsedCandidate[] {
  const seen = new Set<string>()
  const candidates: ParsedCandidate[] = []
  const lines = sdp.split(/\r?\n/)

  for (const line of lines) {
    const match = line.match(/^a=candidate:\S+\s+1\s+udp\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+(host|srflx)\b/i)
    if (!match) continue
    const address = match[1]!
    const port = Number(match[2])
    const type = match[3]!.toLowerCase() as CandidateType
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    const key = `${type}:${address.toLowerCase()}:${port}`
    if (seen.has(key)) continue
    seen.add(key)
    const rank = rankCandidate(type, address)
    if (rank >= 90) continue
    candidates.push({ type, address, port, rank })
  }

  candidates.sort((a, b) => a.rank - b.rank)
  const selected = candidates.slice(0, MAX_CANDIDATES)
  const firstSrflx = candidates.find((candidate) => candidate.type === 'srflx')
  if (firstSrflx && !selected.some((candidate) => candidate.type === 'srflx') && selected.length === MAX_CANDIDATES) {
    selected[selected.length - 1] = firstSrflx
  }
  return selected
}

function writeLengthPrefixed(out: number[], value: string): void {
  const bytes = textEncoder.encode(value)
  if (bytes.length > 255) throw new Error('Compact SDP field too long')
  out.push(bytes.length, ...bytes)
}

function readLengthPrefixed(bytes: Uint8Array, cursor: { offset: number }): string {
  if (cursor.offset >= bytes.length) throw new Error('Truncated compact SDP field')
  const len = bytes[cursor.offset]!
  cursor.offset += 1
  if (cursor.offset + len > bytes.length) throw new Error('Truncated compact SDP string')
  const slice = bytes.slice(cursor.offset, cursor.offset + len)
  cursor.offset += len
  return textDecoder.decode(slice)
}

const OFFER_TAG_PATTERN = /^[0-9a-fA-F]{8}$/

export interface DecodedManualPayload {
  description: RTCSessionDescriptionInit
  offerTag: string | null
}

export function extractOfferTag(sdp: string): string | null {
  const fpHex = extractDtlsFingerprint(sdp)
  return fpHex ? fpHex.slice(0, 8).toUpperCase() : null
}

function normalizeOfferTag(raw?: string | null): string | null {
  if (!raw || !OFFER_TAG_PATTERN.test(raw)) return null
  return raw.toUpperCase()
}

export function encodeCompactSdp(
  type: 'offer' | 'answer',
  sdp: string,
  options?: { offerTag?: string | null },
): string {
  const offerTag = type === 'answer' ? normalizeOfferTag(options?.offerTag) : null
  const jsonFallback = () => JSON.stringify(offerTag ? { type, sdp, offerTag } : { type, sdp })
  const fpHex = extractDtlsFingerprint(sdp)
  const ufrag = sdp.match(/^a=ice-ufrag:(\S+)\s*$/m)?.[1]
  const pwd = sdp.match(/^a=ice-pwd:(\S+)\s*$/m)?.[1]
  if (!fpHex || !ufrag || !pwd) {
    return jsonFallback()
  }

  const setupMatch = sdp.match(/^a=setup:(actpass|active|passive)\s*$/im)?.[1]?.toLowerCase() as SetupRole | undefined
  const setup: SetupRole = setupMatch ?? (type === 'offer' ? 'actpass' : 'active')
  const mid = sdp.match(/^a=mid:(\S+)\s*$/m)?.[1] ?? '0'
  const portMatch = Number(sdp.match(/^a=sctp-port:(\d+)\s*$/m)?.[1] ?? '5000')
  const sctpPort = Number.isInteger(portMatch) && portMatch > 0 && portMatch <= 65535 ? portMatch : 5000
  const candidates = extractCandidates(sdp)
  if (candidates.length === 0) {
    return jsonFallback()
  }

  try {
    const out: number[] = []
    const flags = CODEC_VERSION
      | ((type === 'answer' ? 1 : 0) << 4)
      | (SETUP_TO_CODE[setup] << 5)
      | (offerTag ? 0x80 : 0)
    out.push(flags)
    out.push((sctpPort >>> 8) & 0xff, sctpPort & 0xff)
    writeLengthPrefixed(out, mid)
    writeLengthPrefixed(out, ufrag)
    writeLengthPrefixed(out, pwd)

    for (let i = 0; i < 32; i += 1) {
      out.push(Number.parseInt(fpHex.slice(i * 2, i * 2 + 2), 16))
    }

    if (offerTag) {
      for (let i = 0; i < 4; i += 1) {
        out.push(Number.parseInt(offerTag.slice(i * 2, i * 2 + 2), 16))
      }
    }

    out.push(candidates.length)
    for (const candidate of candidates) {
      const typeBit = candidate.type === 'srflx' ? 1 : 0
      const ipv4 = parseIpv4(candidate.address)
      const mdns = !ipv4 ? parseMdnsUuid(candidate.address) : null
      const ipv6 = !ipv4 && !mdns ? parseIpv6(candidate.address) : null

      if (ipv4) {
        out.push(typeBit | (0 << 1), (candidate.port >>> 8) & 0xff, candidate.port & 0xff, ...ipv4)
      } else if (mdns) {
        out.push(typeBit | (1 << 1), (candidate.port >>> 8) & 0xff, candidate.port & 0xff, ...mdns)
      } else if (ipv6) {
        out.push(typeBit | (2 << 1), (candidate.port >>> 8) & 0xff, candidate.port & 0xff, ...ipv6)
      } else {
        out.push(typeBit | (3 << 1), (candidate.port >>> 8) & 0xff, candidate.port & 0xff)
        writeLengthPrefixed(out, candidate.address)
      }
    }

    return `${COMPACT_SDP_PREFIX}${toBase64Url(new Uint8Array(out))}`
  } catch {
    return jsonFallback()
  }
}

function extractManualParamFromUrl(url: URL, key: 'manualOffer' | 'manualAnswer'): string | null {
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''))
  const fromHash = hashParams.get(key)?.trim()
  if (fromHash) return fromHash
  const fromSearch = url.searchParams.get(key)?.trim()
  return fromSearch || null
}

export function extractCompactTokenFromInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const url = new URL(trimmed)
      const offer = extractManualParamFromUrl(url, 'manualOffer')
      if (offer) return offer
      const answer = extractManualParamFromUrl(url, 'manualAnswer')
      if (answer) return answer
    } catch {
      return trimmed
    }
  }
  return trimmed
}

function formatFingerprintColon(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
}

const SDP_TOKEN_PATTERN = /^[A-Za-z0-9+/=_-]{1,128}$/
const HOST_NAME_PATTERN = /^[A-Za-z0-9.-]{1,253}$/

function assertSafeSdpToken(value: string, label: string): string {
  if (!SDP_TOKEN_PATTERN.test(value)) {
    throw new Error(`紧凑配对码 ${label} 字段包含非法字符。`)
  }
  return value
}

function decodeCompactToken(token: string, expectedType: 'offer' | 'answer'): DecodedManualPayload {
  const encoded = token.slice(COMPACT_SDP_PREFIX.length).trim()
  let bytes: Uint8Array
  try {
    bytes = fromBase64Url(encoded)
  } catch {
    throw new Error('紧凑配对码已损坏，请重新复制或扫码。')
  }

  if (bytes.length < 40) throw new Error('紧凑配对码内容不完整。')
  const cursor = { offset: 0 }
  const flags = bytes[cursor.offset++]!
  const version = flags & 0x0f
  if (version !== CODEC_VERSION) throw new Error('不支持的紧凑配对码版本。')
  const role: 'offer' | 'answer' = ((flags >>> 4) & 1) === 1 ? 'answer' : 'offer'
  if (role !== expectedType) {
    throw new Error(expectedType === 'offer' ? '这是回执口令，需要邀请口令。' : '这是邀请口令，需要回执口令。')
  }
  const hasOfferTag = Boolean(flags & 0x80)
  if (hasOfferTag && role !== 'answer') {
    throw new Error('紧凑配对码标志位无效。')
  }
  const setup = CODE_TO_SETUP[(flags >>> 5) & 0x03] ?? (role === 'offer' ? 'actpass' : 'active')
  const sctpPort = ((bytes[cursor.offset++]! << 8) | bytes[cursor.offset++]!) >>> 0
  if (sctpPort < 1 || sctpPort > 65535) throw new Error('紧凑配对码端口无效。')
  const mid = assertSafeSdpToken(readLengthPrefixed(bytes, cursor), 'mid')
  const ufrag = assertSafeSdpToken(readLengthPrefixed(bytes, cursor), 'ice-ufrag')
  const pwd = assertSafeSdpToken(readLengthPrefixed(bytes, cursor), 'ice-pwd')

  if (cursor.offset + 32 > bytes.length) throw new Error('紧凑配对码指纹字段损坏。')
  const fpBytes = bytes.slice(cursor.offset, cursor.offset + 32)
  cursor.offset += 32

  let offerTag: string | null = null
  if (hasOfferTag) {
    if (cursor.offset + 4 > bytes.length) throw new Error('紧凑配对码配对标记损坏。')
    offerTag = Array.from(bytes.slice(cursor.offset, cursor.offset + 4), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
    cursor.offset += 4
  }

  if (cursor.offset >= bytes.length) throw new Error('紧凑配对码候选字段损坏。')
  const candidateCount = bytes[cursor.offset++]!
  if (candidateCount > 16) throw new Error('紧凑配对码候选数量异常。')

  const candidateLines: string[] = []
  for (let i = 0; i < candidateCount; i += 1) {
    if (cursor.offset + 3 > bytes.length) throw new Error('紧凑配对码候选地址不完整。')
    const meta = bytes[cursor.offset++]!
    const type: CandidateType = (meta & 1) === 1 ? 'srflx' : 'host'
    const addrKind = (meta >>> 1) & 0x07
    const port = ((bytes[cursor.offset++]! << 8) | bytes[cursor.offset++]!) >>> 0
    if (port < 1 || port > 65535) throw new Error('紧凑配对码候选端口无效。')

    let address = ''
    if (addrKind === 0) {
      if (cursor.offset + 4 > bytes.length) throw new Error('紧凑配对码 IPv4 地址损坏。')
      address = `${bytes[cursor.offset]!}.${bytes[cursor.offset + 1]!}.${bytes[cursor.offset + 2]!}.${bytes[cursor.offset + 3]!}`
      cursor.offset += 4
    } else if (addrKind === 1) {
      if (cursor.offset + 16 > bytes.length) throw new Error('紧凑配对码 mDNS 地址损坏。')
      address = formatMdnsUuid(bytes.slice(cursor.offset, cursor.offset + 16))
      cursor.offset += 16
    } else if (addrKind === 2) {
      if (cursor.offset + 16 > bytes.length) throw new Error('紧凑配对码 IPv6 地址损坏。')
      address = formatIpv6(bytes.slice(cursor.offset, cursor.offset + 16))
      cursor.offset += 16
    } else if (addrKind === 3) {
      address = readLengthPrefixed(bytes, cursor)
      if (!HOST_NAME_PATTERN.test(address)) throw new Error('紧凑配对码主机名包含非法字符。')
    } else {
      throw new Error('紧凑配对码地址类型不受支持。')
    }

    const priority = type === 'host' ? 2122260223 - i * 100 : 1686052607 - i * 100
    const extra = type === 'srflx' ? ' raddr 0.0.0.0 rport 0' : ''
    candidateLines.push(`a=candidate:${i + 1} 1 udp ${priority} ${address} ${port} typ ${type}${extra}`)
  }

  if (cursor.offset !== bytes.length) {
    throw new Error('紧凑配对码包含多余数据。')
  }

  const sdp = [
    'v=0',
    'o=- 0 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${formatFingerprintColon(fpBytes)}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    'a=max-message-size:262144',
    ...candidateLines,
    ...(role === 'answer' ? ['a=end-of-candidates'] : []),
    '',
  ].join('\r\n')

  return { description: { type: role, sdp }, offerTag }
}

export function decodeManualPayloadWithMeta(raw: string, expectedType: 'offer' | 'answer'): DecodedManualPayload {
  const token = extractCompactTokenFromInput(raw)
  if (!token) throw new Error('握手内容为空。')
  if (token.startsWith(COMPACT_SDP_PREFIX)) {
    return decodeCompactToken(token, expectedType)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(token)
  } catch {
    throw new Error('口令格式无效，请确认完整复制了对方发送的口令。')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('握手内容为空。')
  const record = parsed as Record<string, unknown>
  if (record.type !== expectedType || typeof record.sdp !== 'string' || !record.sdp.includes('v=0')) {
    throw new Error(expectedType === 'offer' ? '未能识别为有效的邀请口令。' : '未能识别为有效的回执口令。')
  }
  const sdp = expectedType === 'offer'
    ? record.sdp.replace(/^a=end-of-candidates\r?\n?/gm, '')
    : record.sdp
  const offerTag = typeof record.offerTag === 'string' && OFFER_TAG_PATTERN.test(record.offerTag)
    ? record.offerTag.toUpperCase()
    : null
  return { description: { type: expectedType, sdp }, offerTag }
}

export function decodeManualPayload(raw: string, expectedType: 'offer' | 'answer'): RTCSessionDescriptionInit {
  return decodeManualPayloadWithMeta(raw, expectedType).description
}

export type ScannedPayload =
  | { kind: 'online-code'; code: string }
  | { kind: 'offline-offer'; raw: string }
  | { kind: 'offline-answer'; raw: string }
  | { kind: 'unknown' }

export function inspectScannedPayload(raw: string): ScannedPayload {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: 'unknown' }
  if (/^\d{6}$/.test(trimmed)) return { kind: 'online-code', code: trimmed }

  let extracted = trimmed
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const url = new URL(trimmed)
      const code = url.searchParams.get('code')?.trim() ?? ''
      if (/^\d{6}$/.test(code)) return { kind: 'online-code', code }
      const offer = extractManualParamFromUrl(url, 'manualOffer')
      if (offer) extracted = offer
      else {
        const answer = extractManualParamFromUrl(url, 'manualAnswer')
        if (answer) extracted = answer
      }
    } catch {
      return { kind: 'unknown' }
    }
  }

  try {
    decodeManualPayload(extracted, 'offer')
    return { kind: 'offline-offer', raw: extracted }
  } catch {
    // Try answer next.
  }

  try {
    decodeManualPayload(extracted, 'answer')
    return { kind: 'offline-answer', raw: extracted }
  } catch {
    return { kind: 'unknown' }
  }
}
