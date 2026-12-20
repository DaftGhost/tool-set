import { describe, expect, it } from 'vitest'
import { computeSafetyCode, extractDtlsFingerprint } from './safetyCode.ts'

function sdpWithFingerprint(hexByte: string): string {
  const octets = Array.from({ length: 32 }, () => hexByte.toUpperCase()).join(':')
  return [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    `a=fingerprint:sha-256 ${octets}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  ].join('\r\n')
}

describe('safetyCode', () => {
  it('extracts and normalizes SHA-256 DTLS fingerprints case-insensitively', () => {
    const fp = extractDtlsFingerprint(sdpWithFingerprint('ab'))
    expect(fp).toBe('AB'.repeat(32))
    const upper = sdpWithFingerprint('cd').replace('sha-256', 'SHA-256')
    expect(extractDtlsFingerprint(upper)).toBe('CD'.repeat(32))
    expect(extractDtlsFingerprint('v=0\r\nm=application 9')).toBeNull()
  })

  it('computes identical 6-char codes regardless of peer order', async () => {
    const sdpA = sdpWithFingerprint('11')
    const sdpB = sdpWithFingerprint('22')
    const codeAB = await computeSafetyCode(sdpA, sdpB)
    const codeBA = await computeSafetyCode(sdpB, sdpA)

    expect(codeAB).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}$/)
    expect(codeAB).toBe(codeBA)
  })

  it('produces mismatched codes when a MITM sits between peers', async () => {
    const sdpA = sdpWithFingerprint('aa')
    const sdpB = sdpWithFingerprint('bb')
    const sdpMitm = sdpWithFingerprint('cc')

    const codeSeenByA = await computeSafetyCode(sdpA, sdpMitm)
    const codeSeenByB = await computeSafetyCode(sdpB, sdpMitm)
    expect(codeSeenByA).not.toBe(codeSeenByB)
  })
})
