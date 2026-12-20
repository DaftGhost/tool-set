import { MAX_CONCURRENT_INCOMING_FILES, MAX_FILE_SIZE_BYTES, MAX_TOTAL_INCOMING_BYTES } from '../protocol/channelProtocol.ts'

export type FileTransferStatus =
  | 'awaiting-accept'
  | 'pending-approval'
  | 'transferring'
  | 'paused-reconnecting'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed'

export interface ChatTimelineItem {
  kind: 'chat'
  id: string
  direction: 'self' | 'peer'
  text: string
  sentAt: number
  delivery: 'pending' | 'sent' | 'received'
}

export interface FileTimelineItem {
  kind: 'file'
  fileId: string
  direction: 'self' | 'peer'
  name: string
  size: number
  mimeType: string
  sentAt: number
  status: FileTransferStatus
  transferredBytes: number
  speedBytesPerSec: number
  downloadUrl?: string
  error?: string
}

export type TimelineItem = ChatTimelineItem | FileTimelineItem

export function validateIncomingOfferLimits(
  size: number,
  safeName: string,
  incomingCount: number,
  activeBytes: number,
  hasTag: boolean,
): { reason: string; notice?: string } | null {
  if (size <= 0 || size > MAX_FILE_SIZE_BYTES) {
    return { reason: 'SIZE_LIMIT_EXCEEDED', notice: `已自动拒绝超限文件「${safeName}」（上限 256 MB）。` }
  }
  if (hasTag) return { reason: 'DUPLICATE_TAG' }
  if (incomingCount >= MAX_CONCURRENT_INCOMING_FILES) {
    return { reason: 'TOO_MANY_FILES', notice: `待处理接收文件过多，已自动拒绝「${safeName}」。` }
  }
  if (activeBytes + size > MAX_TOTAL_INCOMING_BYTES) {
    return { reason: 'MEMORY_LIMIT_EXCEEDED', notice: `当前待接收文件总大小超过上限（512 MB），已自动拒绝「${safeName}」。` }
  }
  return null
}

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
