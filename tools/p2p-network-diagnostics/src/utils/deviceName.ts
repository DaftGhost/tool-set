export const NICKNAME_STORAGE_KEY = 'p2p_diag_nickname'
export const NICKNAME_CUSTOM_KEY = 'p2p_diag_nickname_custom'

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

interface NavigatorWithHints {
  userAgentData?: {
    platform?: string
    getHighEntropyValues?: (hints: string[]) => Promise<{ platform?: string; platformVersion?: string }>
  }
  platform?: string
  userAgent?: string
}

export interface StoredNickname {
  nickname: string
  isCustom: boolean
}

function createTimestampSeed(): number {
  const nowMs = Date.now()
  const perfUs = typeof performance !== 'undefined' ? Math.floor(performance.now() * 1000) : 0
  return (Math.imul(nowMs ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(perfUs + 1, 0xc2b2ae35)) >>> 0
}

/**
 * Generates a 4-character unambiguous device code seeded from the call-time timestamp.
 * Excludes 0, O, 1, I, L to avoid visual confusion.
 */
export function generateDeviceCodeFromTimestamp(seed: number = createTimestampSeed()): string {
  let state = seed >>> 0
  let out = ''
  for (let i = 0; i < 4; i += 1) {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const unit = ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    out += CODE_ALPHABET[Math.floor(unit * CODE_ALPHABET.length)]!
  }
  return out
}

const LINUX_DISTRO_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\bfedora\b/i, label: 'Fedora' },
  { pattern: /\bubuntu\b/i, label: 'Ubuntu' },
  { pattern: /\bdebian\b/i, label: 'Debian' },
  { pattern: /\barch\b/i, label: 'Arch' },
  { pattern: /\bmanjaro\b/i, label: 'Manjaro' },
  { pattern: /\bopensuse\b/i, label: 'openSUSE' },
  { pattern: /\bcentos\b/i, label: 'CentOS' },
]

function detectBaseOsLabel(nav: NavigatorWithHints): string {
  const ua = nav.userAgent || ''
  for (const distro of LINUX_DISTRO_PATTERNS) {
    if (distro.pattern.test(ua)) return distro.label
  }
  const raw = (nav.userAgentData?.platform || nav.platform || ua).toLowerCase()
  if (raw.includes('win')) return 'Win'
  if (raw.includes('mac')) return 'macOS'
  if (raw.includes('android')) return 'Android'
  if (raw.includes('iphone') || raw.includes('ipad') || raw.includes('ios')) return 'iOS'
  if (raw.includes('linux')) return 'Linux'
  return 'Device'
}

export function formatOsLabelWithVersion(
  basePlatform: string,
  platformVersion?: string,
  userAgent = '',
): string {
  for (const distro of LINUX_DISTRO_PATTERNS) {
    if (distro.pattern.test(userAgent)) return distro.label
  }
  const p = basePlatform.toLowerCase()
  const ver = (platformVersion ?? '').trim()
  const parts = ver.split('.').map((part) => Number.parseInt(part, 10))
  const major = parts[0]
  const minor = parts[1]

  if (p.includes('win')) {
    if (Number.isFinite(major) && major! >= 13) return 'Win11'
    if (Number.isFinite(major) && major! >= 1) return 'Win10'
    return 'Win'
  }
  if (p.includes('mac')) {
    if (Number.isFinite(major) && major! > 0) return `macOS${major}`
    return 'macOS'
  }
  if (p.includes('android')) {
    if (Number.isFinite(major) && major! > 0) return `Android${major}`
    return 'Android'
  }
  if (p.includes('ios') || p.includes('iphone') || p.includes('ipad')) {
    if (Number.isFinite(major) && major! > 0) return `iOS${major}`
    return 'iOS'
  }
  if (p.includes('linux')) {
    if (Number.isFinite(major) && major! > 0 && Number.isFinite(minor) && minor! >= 0) {
      return `Linux${major}.${minor}`
    }
    return 'Linux'
  }
  return basePlatform.trim().slice(0, 12) || 'Device'
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function generateAutoDeviceNickname(
  nav: NavigatorWithHints = typeof navigator !== 'undefined' ? navigator as NavigatorWithHints : {},
  seed?: number,
): string {
  const osLabel = detectBaseOsLabel(nav)
  const code = generateDeviceCodeFromTimestamp(seed)
  return `${osLabel}-${code}`.slice(0, 24)
}

export function loadOrGenerateNickname(
  storage: Storage | null = defaultStorage(),
  nav: NavigatorWithHints = typeof navigator !== 'undefined' ? navigator as NavigatorWithHints : {},
): StoredNickname {
  if (storage) {
    const saved = storage.getItem(NICKNAME_STORAGE_KEY)?.trim()
    if (saved) {
      return {
        nickname: saved.slice(0, 24),
        isCustom: storage.getItem(NICKNAME_CUSTOM_KEY) === '1',
      }
    }
  }
  const generated = generateAutoDeviceNickname(nav)
  try {
    storage?.setItem(NICKNAME_STORAGE_KEY, generated)
    storage?.setItem(NICKNAME_CUSTOM_KEY, '0')
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
  return { nickname: generated, isCustom: false }
}

export function saveCustomNickname(
  nickname: string,
  storage: Storage | null = defaultStorage(),
): string {
  const trimmed = nickname.trim().slice(0, 24)
  if (!trimmed) return ''
  try {
    storage?.setItem(NICKNAME_STORAGE_KEY, trimmed)
    storage?.setItem(NICKNAME_CUSTOM_KEY, '1')
  } catch {
    // Ignore storage restrictions.
  }
  return trimmed
}

/**
 * Best-effort async upgrade of an auto-generated nickname using Client Hints
 * high-entropy platformVersion (e.g. Win -> Win11, Linux -> Linux6.17).
 * Preserves the existing 4-char device code and never overwrites custom names.
 */
export async function refineStoredNicknameIfAuto(
  storage: Storage | null = defaultStorage(),
  nav: NavigatorWithHints = typeof navigator !== 'undefined' ? navigator as NavigatorWithHints : {},
): Promise<string | null> {
  if (!storage || storage.getItem(NICKNAME_CUSTOM_KEY) === '1') return null
  const current = storage.getItem(NICKNAME_STORAGE_KEY)?.trim()
  if (!current || !nav.userAgentData?.getHighEntropyValues) return null
  const match = current.match(/^(.*)-([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})$/)
  if (!match) return null
  const code = match[2]!
  try {
    const hints = await nav.userAgentData.getHighEntropyValues(['platform', 'platformVersion'])
    if (storage.getItem(NICKNAME_CUSTOM_KEY) === '1') return null
    const basePlatform = hints.platform || nav.userAgentData.platform || nav.platform || ''
    const refinedOs = formatOsLabelWithVersion(basePlatform, hints.platformVersion, nav.userAgent || '')
    const refined = `${refinedOs}-${code}`.slice(0, 24)
    if (refined === current) return null
    storage.setItem(NICKNAME_STORAGE_KEY, refined)
    return refined
  } catch {
    return null
  }
}
