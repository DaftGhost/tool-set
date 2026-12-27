import { describe, expect, it } from 'vitest'
import {
  formatOsLabelWithVersion,
  generateAutoDeviceNickname,
  generateDeviceCodeFromTimestamp,
  loadOrGenerateNickname,
  NICKNAME_CUSTOM_KEY,
  NICKNAME_STORAGE_KEY,
  refineStoredNicknameIfAuto,
  saveCustomNickname,
} from './deviceName.ts'

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key) { return map.get(key) ?? null },
    key(index) { return [...map.keys()][index] ?? null },
    removeItem(key) { map.delete(key) },
    setItem(key, value) { map.set(key, value) },
  }
}

describe('device nickname generation and localStorage persistence', () => {
  it('generates unambiguous 4-char code from timestamp seed without browser names', () => {
    const code = generateDeviceCodeFromTimestamp(1_735_000_000_123)
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/)
    expect(code).toBe(generateDeviceCodeFromTimestamp(1_735_000_000_123))

    const name = generateAutoDeviceNickname({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0' }, 42)
    expect(name).toMatch(/^Linux-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/)
    expect(name).not.toMatch(/chrome|firefox|safari|edge/i)
  })

  it('persists generated nickname in localStorage and reuses it across reloads', () => {
    const storage = createMemoryStorage()
    const first = loadOrGenerateNickname(storage, { platform: 'Linux x86_64' })
    const second = loadOrGenerateNickname(storage, { platform: 'Win32' })
    expect(second.nickname).toBe(first.nickname)
    expect(second.isCustom).toBe(false)
    expect(storage.getItem(NICKNAME_STORAGE_KEY)).toBe(first.nickname)
  })

  it('upgrades OS version via high-entropy hints while keeping the 4-char code and respecting custom names', async () => {
    expect(formatOsLabelWithVersion('Windows', '15.0.0')).toBe('Win11')
    expect(formatOsLabelWithVersion('Windows', '10.0.0')).toBe('Win10')
    expect(formatOsLabelWithVersion('Linux', '6.17.2')).toBe('Linux6.17')
    expect(formatOsLabelWithVersion('Linux', '', 'Mozilla/5.0 Fedora/45')).toBe('Fedora')

    const storage = createMemoryStorage()
    storage.setItem(NICKNAME_STORAGE_KEY, 'Linux-7K3M')
    storage.setItem(NICKNAME_CUSTOM_KEY, '0')
    const refined = await refineStoredNicknameIfAuto(storage, {
      userAgentData: {
        platform: 'Linux',
        getHighEntropyValues: async () => ({ platform: 'Linux', platformVersion: '6.17.4' }),
      },
    })
    expect(refined).toBe('Linux6.17-7K3M')
    expect(storage.getItem(NICKNAME_STORAGE_KEY)).toBe('Linux6.17-7K3M')

    saveCustomNickname('My-Rig', storage)
    const skipped = await refineStoredNicknameIfAuto(storage, {
      userAgentData: {
        platform: 'Windows',
        getHighEntropyValues: async () => ({ platform: 'Windows', platformVersion: '15.0.0' }),
      },
    })
    expect(skipped).toBeNull()
    expect(storage.getItem(NICKNAME_STORAGE_KEY)).toBe('My-Rig')
  })
})
