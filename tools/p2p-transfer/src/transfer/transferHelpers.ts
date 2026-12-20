interface WakeLockSentinelLike {
  release(): Promise<void>
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 1 : 2)} MB`
}

export class WakeLockManager {
  private sentinel: WakeLockSentinelLike | null = null

  async sync(needsLock: boolean): Promise<void> {
    const wakeLockApi = (
      globalThis.navigator as { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } } | undefined
    )?.wakeLock

    if (needsLock && !this.sentinel && wakeLockApi) {
      try {
        this.sentinel = await wakeLockApi.request('screen')
      } catch {
        // Wake lock is optional best-effort.
      }
    } else if (!needsLock && this.sentinel) {
      const lock = this.sentinel
      this.sentinel = null
      await lock.release().catch(() => {})
    }
  }
}
