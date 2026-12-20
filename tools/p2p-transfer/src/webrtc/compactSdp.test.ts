import { describe, expect, it } from 'vitest'
import {
  COMPACT_SDP_PREFIX,
  decodeManualPayload,
  decodeManualPayloadWithMeta,
  encodeCompactSdp,
  extractOfferTag,
  inspectScannedPayload,
} from './compactSdp.ts'
import { computeSafetyCode } from './safetyCode.ts'

const FP_A = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')
const FP_B = Array.from({ length: 32 }, (_, i) => (255 - i).toString(16).padStart(2, '0').toUpperCase()).join(':')

function buildSampleSdp(opts: {
  fp: string
  setup: 'actpass' | 'active' | 'passive'
  ufrag: string
  pwd: string
  candidates: string[]
}): string {
  return [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${opts.ufrag}`,
    `a=ice-pwd:${opts.pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${opts.fp}`,
    `a=setup:${opts.setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    ...opts.candidates,
    'a=end-of-candidates',
    '',
  ].join('\r\n')
}

describe('compactSdp', () => {
  it('encodes and decodes IPv4, mDNS UUID, srflx, and IPv6 candidates compactly while preserving safety codes', async () => {
    const offerSdp = buildSampleSdp({
      fp: FP_A,
      setup: 'actpass',
      ufrag: 'abCD',
      pwd: 'abcdefghijklmnopqrstuvwx',
      candidates: [
        'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
        'a=candidate:2 1 udp 2122194687 550e8400-e29b-41d4-a716-446655440000.local 54322 typ host',
      ],
    })
    const answerSdp = buildSampleSdp({
      fp: FP_B,
      setup: 'active',
      ufrag: 'wXyZ',
      pwd: 'zyxwvutsrqponmlkjihgfedc',
      candidates: [
        'a=candidate:1 1 udp 1686052607 203.0.113.8 61234 typ srflx raddr 192.168.1.10 rport 50000',
        'a=candidate:2 1 udp 2122260223 2001:db8::1 61235 typ host',
      ],
    })

    const offerToken = encodeCompactSdp('offer', offerSdp)
    const answerToken = encodeCompactSdp('answer', answerSdp)

    expect(offerToken.startsWith(COMPACT_SDP_PREFIX)).toBe(true)
    expect(answerToken.startsWith(COMPACT_SDP_PREFIX)).toBe(true)
    expect(offerToken.length).toBeLessThan(200)
    expect(answerToken.length).toBeLessThan(200)

    const decodedOffer = decodeManualPayload(offerToken, 'offer')
    const decodedAnswer = decodeManualPayload(answerToken, 'answer')

    expect(decodedOffer.type).toBe('offer')
    expect(decodedOffer.sdp).toContain('a=ice-options:trickle')
    expect(decodedOffer.sdp).not.toContain('a=end-of-candidates')
    expect(decodedOffer.sdp).toContain('192.168.1.42 54321 typ host')
    expect(decodedOffer.sdp).toContain('550e8400-e29b-41d4-a716-446655440000.local 54322 typ host')
    expect(decodedOffer.sdp).toContain('a=setup:actpass')

    expect(decodedAnswer.type).toBe('answer')
    expect(decodedAnswer.sdp).toContain('a=end-of-candidates')
    expect(decodedAnswer.sdp).toContain('203.0.113.8 61234 typ srflx')
    expect(decodedAnswer.sdp).toContain('2001:db8:0:0:0:0:0:1 61235 typ host')
    expect(decodedAnswer.sdp).toContain('a=setup:active')

    // Safety verification codes remain identical after compact round-trip.
    const origCode = await computeSafetyCode(offerSdp, answerSdp)
    const roundTripCode = await computeSafetyCode(decodedOffer.sdp!, decodedAnswer.sdp!)
    expect(roundTripCode).toBe(origCode)
  })

  it('decodes shareable URL query tokens and legacy raw JSON payloads', () => {
    const offerSdp = buildSampleSdp({
      fp: FP_A,
      setup: 'actpass',
      ufrag: 'abcd',
      pwd: 'abcdefghijklmnopqrstuvwx',
      candidates: ['a=candidate:1 1 udp 2122260223 10.0.0.5 40000 typ host'],
    })
    const compact = encodeCompactSdp('offer', offerSdp)
    const shareUrl = `https://example.com/tools/p2p-transfer/?manualOffer=${encodeURIComponent(compact)}`

    expect(decodeManualPayload(shareUrl, 'offer').sdp).toContain('10.0.0.5 40000 typ host')
    const legacyOffer = decodeManualPayload(JSON.stringify({ type: 'offer', sdp: offerSdp }), 'offer')
    expect(legacyOffer.type).toBe('offer')
    expect(legacyOffer.sdp).not.toContain('a=end-of-candidates')

    expect(() => decodeManualPayload(compact, 'answer')).toThrow()
    expect(() => decodeManualPayload('P2P1:!!!', 'offer')).toThrow()
  })

  it('round-trips answer offerTag and keeps 192.168 LAN + srflx candidates ahead of competing private interfaces', () => {
    const offerSdp = buildSampleSdp({
      fp: FP_A,
      setup: 'actpass',
      ufrag: 'abcd',
      pwd: 'abcdefghijklmnopqrstuvwx',
      candidates: [
        'a=candidate:1 1 udp 2122260223 10.18.211.169 50001 typ host',
        'a=candidate:2 1 udp 2122260223 172.17.0.1 50002 typ host',
        'a=candidate:3 1 udp 2122260223 172.18.0.1 50003 typ host',
        'a=candidate:4 1 udp 2122260223 172.19.0.1 50004 typ host',
        'a=candidate:5 1 udp 2122260223 172.20.0.1 50005 typ host',
        'a=candidate:6 1 udp 2122260223 172.21.0.1 50006 typ host',
        'a=candidate:7 1 udp 2122194687 192.168.5.3 50007 typ host',
        'a=candidate:8 1 udp 1686052607 203.0.113.8 50008 typ srflx raddr 192.168.5.3 rport 50007',
      ],
    })
    const answerSdp = buildSampleSdp({
      fp: FP_B,
      setup: 'active',
      ufrag: 'wxyz',
      pwd: 'zyxwvutsrqponmlkjihgfedc',
      candidates: ['a=candidate:1 1 udp 2122260223 192.168.1.11 50001 typ host'],
    })
    const offerTag = extractOfferTag(offerSdp)
    expect(offerTag).toBe('00010203')

    const compactOffer = encodeCompactSdp('offer', offerSdp)
    const decodedOffer = decodeManualPayloadWithMeta(compactOffer, 'offer')
    expect(decodedOffer.description.sdp).toContain('192.168.5.3 50007 typ host')
    expect(decodedOffer.description.sdp).toContain('203.0.113.8 50008 typ srflx')
    expect(decodedOffer.description.sdp).not.toContain('a=end-of-candidates')

    const compactAnswer = encodeCompactSdp('answer', answerSdp, { offerTag })
    const decodedCompact = decodeManualPayloadWithMeta(compactAnswer, 'answer')
    expect(decodedCompact.offerTag).toBe(offerTag)
    expect(decodedCompact.description.sdp).toContain('192.168.1.11 50001 typ host')

    const legacyAnswerWithoutTag = encodeCompactSdp('answer', answerSdp)
    expect(decodeManualPayloadWithMeta(legacyAnswerWithoutTag, 'answer').offerTag).toBeNull()

    const fallbackAnswer = encodeCompactSdp('answer', 'v=0\r\nm=application 9', { offerTag })
    expect(decodeManualPayloadWithMeta(fallbackAnswer, 'answer').offerTag).toBe(offerTag)
  })

  it('falls back to raw JSON when SDP lacks required DTLS, ICE, or candidate fields', () => {
    const raw = 'v=0\r\nm=application 9'
    const encoded = encodeCompactSdp('offer', raw)
    expect(JSON.parse(encoded)).toEqual({ type: 'offer', sdp: raw })

    const noCandidates = buildSampleSdp({
      fp: FP_A,
      setup: 'actpass',
      ufrag: 'abcd',
      pwd: 'abcdefghijklmnopqrstuvwx',
      candidates: ['a=candidate:1 1 udp 2122260223 127.0.0.1 40000 typ host'],
    })
    expect(JSON.parse(encodeCompactSdp('offer', noCandidates))).toEqual({ type: 'offer', sdp: noCandidates })
  })

  it('rejects SDP line injection, trailing garbage bytes, and unknown address kinds', () => {
    const base64Url = (bytes: number[]) =>
      btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '')

    // Helper to build a P2P1 token with arbitrary ufrag / extra bytes / addrKind.
    const buildRawToken = (opts: { ufrag: string; addrKind?: number; trailing?: number[] }) => {
      const ufragBytes = Array.from(new TextEncoder().encode(opts.ufrag))
      const pwdBytes = Array.from(new TextEncoder().encode('abcdefghijklmnopqrstuvwx'))
      const fpBytes = Array<number>(32).fill(0xab)
      const addrKind = opts.addrKind ?? 0
      const candBytes = addrKind === 0 ? [addrKind << 1, 0x9c, 0x40, 10, 0, 0, 1] : [addrKind << 1, 0x9c, 0x40]
      const payload = [
        1, // version 1, offer, actpass
        0x13, 0x88, // sctp-port 5000
        1, 0x30, // mid "0"
        ufragBytes.length, ...ufragBytes,
        pwdBytes.length, ...pwdBytes,
        ...fpBytes,
        1, ...candBytes,
        ...(opts.trailing ?? []),
      ]
      return `${COMPACT_SDP_PREFIX}${base64Url(payload)}`
    }

    expect(() => decodeManualPayload(buildRawToken({ ufrag: 'ab\r\na=evil:1' }), 'offer')).toThrow()
    expect(() => decodeManualPayload(buildRawToken({ ufrag: 'abcd', trailing: [0x00] }), 'offer')).toThrow()
    expect(() => decodeManualPayload(buildRawToken({ ufrag: 'abcd', addrKind: 5 }), 'offer')).toThrow()
  })

  it('classifies online codes, URLs, offline offers, offline answers, and unknown payloads', () => {
    const offerSdp = buildSampleSdp({
      fp: FP_A,
      setup: 'actpass',
      ufrag: 'abcd',
      pwd: 'abcdefghijklmnopqrstuvwx',
      candidates: ['a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host'],
    })
    const answerSdp = buildSampleSdp({
      fp: FP_B,
      setup: 'active',
      ufrag: 'wxyz',
      pwd: 'zyxwvutsrqponmlkjihgfedc',
      candidates: ['a=candidate:1 1 udp 2122260223 192.168.1.6 50001 typ host'],
    })
    const offerToken = encodeCompactSdp('offer', offerSdp)
    const answerToken = encodeCompactSdp('answer', answerSdp)

    expect(inspectScannedPayload('482910')).toEqual({ kind: 'online-code', code: '482910' })
    expect(inspectScannedPayload('https://example.com/tools/p2p-transfer/?code=482910')).toEqual({
      kind: 'online-code',
      code: '482910',
    })
    expect(inspectScannedPayload(offerToken)).toEqual({ kind: 'offline-offer', raw: offerToken })
    expect(inspectScannedPayload(`https://example.com/tools/p2p-transfer/?manualOffer=${encodeURIComponent(offerToken)}`)).toEqual({
      kind: 'offline-offer',
      raw: offerToken,
    })
    expect(inspectScannedPayload(`https://example.com/tools/p2p-transfer/#manualOffer=${encodeURIComponent(offerToken)}`)).toEqual({
      kind: 'offline-offer',
      raw: offerToken,
    })
    expect(inspectScannedPayload(answerToken)).toEqual({ kind: 'offline-answer', raw: answerToken })
    expect(inspectScannedPayload(JSON.stringify({ type: 'offer', sdp: offerSdp })).kind).toBe('offline-offer')
    expect(inspectScannedPayload('hello world')).toEqual({ kind: 'unknown' })
    expect(inspectScannedPayload('')).toEqual({ kind: 'unknown' })
  })
})
