import { COMPACT_SDP_PREFIX } from './compactSdp.ts'

export function readInitialJoinCode(): string {
  if (typeof window === 'undefined') return ''
  const raw = new URLSearchParams(window.location.search).get('code') ?? ''
  return /^\d{6}$/.test(raw) ? raw : ''
}

export function readInitialManualOffer(): string {
  if (typeof window === 'undefined') return ''
  const hashRaw = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('manualOffer')?.trim() ?? ''
  if (hashRaw.startsWith(COMPACT_SDP_PREFIX)) return hashRaw
  const searchRaw = new URLSearchParams(window.location.search).get('manualOffer')?.trim() ?? ''
  return searchRaw.startsWith(COMPACT_SDP_PREFIX) ? searchRaw : ''
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function buildShareUrl(code: string): string {
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = ''
  url.searchParams.set('code', code)
  return url.toString()
}

export function buildManualOfferUrl(token: string): string {
  if (!token.startsWith(COMPACT_SDP_PREFIX) || typeof window === 'undefined') return ''
  if (isLoopbackHost(window.location.hostname)) return ''
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = `manualOffer=${encodeURIComponent(token)}`
  return url.toString()
}

export function clearPairingParamsFromUrl(): void {
  if (typeof window === 'undefined') return
  const hasQuery = window.location.search.includes('manualOffer=') || window.location.search.includes('code=')
  const hasHash = window.location.hash.includes('manualOffer=')
  if (!hasQuery && !hasHash) return
  const cleanUrl = new URL(window.location.href)
  cleanUrl.searchParams.delete('manualOffer')
  cleanUrl.searchParams.delete('code')
  if (cleanUrl.hash) {
    const hashParams = new URLSearchParams(cleanUrl.hash.replace(/^#/, ''))
    if (hashParams.has('manualOffer')) {
      hashParams.delete('manualOffer')
      const nextHash = hashParams.toString()
      cleanUrl.hash = nextHash ? `#${nextHash}` : ''
    }
  }
  window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`)
}
