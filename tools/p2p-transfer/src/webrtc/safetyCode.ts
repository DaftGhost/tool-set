const SAFE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

export function extractDtlsFingerprint(sdp: string): string | null {
  const match = sdp.match(/^a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)\s*$/im)
  if (!match) return null
  const normalized = match[1]!.replaceAll(':', '').toUpperCase()
  return /^[0-9A-F]{64}$/.test(normalized) ? normalized : null
}

export async function computeSafetyCode(localSdp: string, remoteSdp: string): Promise<string | null> {
  const localFp = extractDtlsFingerprint(localSdp)
  const remoteFp = extractDtlsFingerprint(remoteSdp)
  if (!localFp || !remoteFp) return null

  const [first, second] = localFp <= remoteFp ? [localFp, remoteFp] : [remoteFp, localFp]
  const input = new TextEncoder().encode(`${first}|${second}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))

  // Use the first 30 bits to produce 6 unambiguous Base32 characters (XXX-XXX).
  const value = (
    ((digest[0]! & 0xff) << 22)
    | ((digest[1]! & 0xff) << 14)
    | ((digest[2]! & 0xff) << 6)
    | ((digest[3]! & 0xfc) >>> 2)
  ) >>> 0

  let chars = ''
  for (let i = 5; i >= 0; i -= 1) {
    const index = (value >>> (i * 5)) & 0x1f
    chars += SAFE_ALPHABET[index]!
  }
  return `${chars.slice(0, 3)}-${chars.slice(3)}`
}
