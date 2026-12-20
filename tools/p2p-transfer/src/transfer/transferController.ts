import {
  decodeChunkFrame,
  encodeChunkFrame,
  FILE_ACK_INTERVAL_BYTES,
  FILE_CHUNK_SIZE,
  MAX_FILE_SIZE_BYTES,
  MAX_TIMELINE_ITEMS,
  MAX_TRACKED_CHAT_IDS,
  parseControlMessage,
  safeDownloadMimeType,
  sanitizeFileName,
} from '../protocol/channelProtocol.ts'
import type { ControlMessage } from '../protocol/channelProtocol.ts'
import { formatBytes, validateIncomingOfferLimits, WakeLockManager } from './transferHelpers.ts'
import type { ChatTimelineItem, FileTimelineItem, FileTransferStatus, TimelineItem } from './transferHelpers.ts'

export { formatBytes }
export type { ChatTimelineItem, FileTimelineItem, FileTransferStatus, TimelineItem }

export interface TransferTransport {
  sendText(text: string): boolean
  sendBinary(buffer: ArrayBuffer): boolean
  getBufferedAmount(): number
  waitForBufferedLow(threshold: number): Promise<void>
  onPong?(sentTs: number): void
}

interface OutgoingFileState {
  file: File
  fileId: string
  transferTag: number
  chunkSize: number
  offset: number
  ackedBytes: number
  sending: boolean
  cancelled: boolean
  lastSampleAt: number
  lastSampleBytes: number
}

interface IncomingFileState {
  fileId: string
  transferTag: number
  name: string
  size: number
  mimeType: string
  chunks: BlobPart[]
  receivedBytes: number
  lastAckBytes: number
  accepted: boolean
  cancelled: boolean
  lastSampleAt: number
  lastSampleBytes: number
}

export class TransferController {
  private readonly transport: TransferTransport
  private readonly onChange: (items: TimelineItem[]) => void
  private readonly onNotice: (message: string) => void
  private items: TimelineItem[] = []
  private readonly outgoingFiles = new Map<string, OutgoingFileState>()
  private readonly incomingFiles = new Map<string, IncomingFileState>()
  private readonly tagToFileId = new Map<number, string>()
  private readonly receivedChatIds = new Set<string>()
  private readonly pendingChats = new Map<string, ControlMessage & { type: 'chat' }>()
  private nextTransferTag = 1
  private channelOpen = false
  private readonly wakeLock = new WakeLockManager()

  constructor(
    transport: TransferTransport,
    onChange: (items: TimelineItem[]) => void,
    onNotice: (message: string) => void,
  ) {
    this.transport = transport
    this.onChange = onChange
    this.onNotice = onNotice
  }

  getItems(): TimelineItem[] {
    return this.items
  }

  private appendTimelineItem(item: TimelineItem): void {
    const next = [...this.items, item]
    if (next.length > MAX_TIMELINE_ITEMS) {
      const evicted = next.splice(0, next.length - MAX_TIMELINE_ITEMS)
      for (const old of evicted) {
        if (old.kind === 'file' && old.downloadUrl) {
          URL.revokeObjectURL(old.downloadUrl)
        }
      }
    }
    this.items = next
    this.emit()
  }

  private emit(): void {
    this.onChange([...this.items])
    void this.syncWakeLock()
  }

  private updateFileItem(fileId: string, updater: (item: FileTimelineItem) => FileTimelineItem): void {
    this.items = this.items.map((item) => item.kind === 'file' && item.fileId === fileId ? updater(item) : item)
    this.emit()
  }

  private updateChatItem(id: string, updater: (item: ChatTimelineItem) => ChatTimelineItem): void {
    this.items = this.items.map((item) => item.kind === 'chat' && item.id === id ? updater(item) : item)
    this.emit()
  }

  private sendControl(message: ControlMessage): boolean {
    if (!this.channelOpen) return false
    return this.transport.sendText(JSON.stringify(message))
  }

  handleChannelOpen(isReconnect: boolean): void {
    this.channelOpen = true
    for (const message of this.pendingChats.values()) {
      this.sendControl(message)
    }
    if (isReconnect) {
      const receiving = [...this.incomingFiles.values()]
        .filter((state) => state.accepted && !state.cancelled && state.receivedBytes < state.size)
        .map((state) => ({ fileId: state.fileId, receivedBytes: state.receivedBytes }))
      this.sendControl({ type: 'sync-state', receiving })
    }
  }

  handleChannelClose(): void {
    this.channelOpen = false
    for (const state of this.outgoingFiles.values()) {
      if (state.sending) state.sending = false
      if (!state.cancelled && state.ackedBytes < state.file.size) {
        this.updateFileItem(state.fileId, (item) =>
          item.status === 'transferring'
            ? { ...item, status: 'paused-reconnecting', speedBytesPerSec: 0 }
            : item,
        )
      }
    }
    for (const state of this.incomingFiles.values()) {
      if (!state.cancelled && state.receivedBytes < state.size) {
        this.updateFileItem(state.fileId, (item) =>
          item.status === 'transferring'
            ? { ...item, status: 'paused-reconnecting', speedBytesPerSec: 0 }
            : item,
        )
      }
    }
  }

  sendChat(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    const id = crypto.randomUUID()
    const sentAt = Date.now()
    const payload: ControlMessage & { type: 'chat' } = { type: 'chat', id, text: trimmed, sentAt }
    this.pendingChats.set(id, payload)
    this.appendTimelineItem({ kind: 'chat', id, direction: 'self', text: trimmed, sentAt, delivery: 'pending' })
    this.sendControl(payload)
  }

  queueFile(file: File): boolean {
    if (file.size <= 0) {
      this.onNotice(`「${file.name}」是空文件，无法传输。`)
      return false
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      this.onNotice(`「${file.name}」超过单文件 256 MB 上限（当前 ${formatBytes(file.size)}）。`)
      return false
    }
    const fileId = crypto.randomUUID()
    const transferTag = this.nextTransferTag++
    const sentAt = Date.now()
    const state: OutgoingFileState = {
      file,
      fileId,
      transferTag,
      chunkSize: FILE_CHUNK_SIZE,
      offset: 0,
      ackedBytes: 0,
      sending: false,
      cancelled: false,
      lastSampleAt: sentAt,
      lastSampleBytes: 0,
    }
    this.outgoingFiles.set(fileId, state)
    this.appendTimelineItem({
      kind: 'file',
      fileId,
      direction: 'self',
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      sentAt,
      status: 'awaiting-accept',
      transferredBytes: 0,
      speedBytesPerSec: 0,
    })
    this.sendControl({
      type: 'file-offer',
      fileId,
      transferTag,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      chunkSize: FILE_CHUNK_SIZE,
      sentAt,
    })
    return true
  }

  acceptFile(fileId: string): void {
    const state = this.incomingFiles.get(fileId)
    if (!state || state.cancelled) return
    state.accepted = true
    state.lastSampleAt = Date.now()
    state.lastSampleBytes = state.receivedBytes
    this.updateFileItem(fileId, (item) => ({ ...item, status: 'transferring' }))
    this.sendControl({ type: 'file-accept', fileId, offset: state.receivedBytes })
  }

  rejectFile(fileId: string): void {
    const state = this.incomingFiles.get(fileId)
    if (!state) return
    state.cancelled = true
    this.tagToFileId.delete(state.transferTag)
    this.incomingFiles.delete(fileId)
    this.updateFileItem(fileId, (item) => ({ ...item, status: 'rejected', speedBytesPerSec: 0 }))
    this.sendControl({ type: 'file-reject', fileId })
  }

  cancelFile(fileId: string): void {
    const outgoing = this.outgoingFiles.get(fileId)
    if (outgoing) {
      outgoing.cancelled = true
      outgoing.sending = false
      this.outgoingFiles.delete(fileId)
      this.updateFileItem(fileId, (item) => ({ ...item, status: 'cancelled', speedBytesPerSec: 0 }))
      this.sendControl({ type: 'file-cancel', fileId })
      return
    }
    const incoming = this.incomingFiles.get(fileId)
    if (incoming) {
      incoming.cancelled = true
      incoming.chunks = []
      this.tagToFileId.delete(incoming.transferTag)
      this.incomingFiles.delete(fileId)
      this.updateFileItem(fileId, (item) => ({ ...item, status: 'cancelled', speedBytesPerSec: 0 }))
      this.sendControl({ type: 'file-cancel', fileId })
    }
  }

  handleMessage(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') {
      const message = parseControlMessage(data)
      if (message) this.handleControl(message)
      return
    }
    this.handleChunk(data)
  }

  private handleControl(message: ControlMessage): void {
    switch (message.type) {
      case 'ping':
        this.sendControl({ type: 'pong', ts: message.ts })
        return
      case 'pong':
        this.transport.onPong?.(message.ts)
        return
      case 'chat':
        this.sendControl({ type: 'chat-ack', id: message.id })
        if (this.receivedChatIds.has(message.id)) return
        if (this.receivedChatIds.size >= MAX_TRACKED_CHAT_IDS) {
          const oldestId = this.receivedChatIds.values().next().value
          if (oldestId !== undefined) this.receivedChatIds.delete(oldestId)
        }
        this.receivedChatIds.add(message.id)
        this.appendTimelineItem({
          kind: 'chat',
          id: message.id,
          direction: 'peer',
          text: message.text,
          sentAt: message.sentAt,
          delivery: 'received',
        })
        return
      case 'chat-ack':
        this.pendingChats.delete(message.id)
        this.updateChatItem(message.id, (item) => ({ ...item, delivery: 'sent' }))
        return
      case 'file-offer':
        this.handleFileOffer(message)
        return
      case 'file-accept':
        this.startSending(message.fileId, message.offset)
        return
      case 'file-reject': {
        const out = this.outgoingFiles.get(message.fileId)
        if (out) {
          out.cancelled = true
          this.outgoingFiles.delete(message.fileId)
        }
        this.updateFileItem(message.fileId, (item) => ({ ...item, status: 'rejected', speedBytesPerSec: 0 }))
        return
      }
      case 'file-ack': {
        const out = this.outgoingFiles.get(message.fileId)
        if (!out) return
        if (message.receivedBytes > out.ackedBytes) out.ackedBytes = Math.min(message.receivedBytes, out.file.size)
        if (out.ackedBytes >= out.file.size && !out.cancelled) {
          this.finalizeOutgoingFile(message.fileId, out.file.size)
        }
        return
      }
      case 'file-complete':
        this.finalizeIncomingFile(message.fileId)
        return
      case 'file-cancel':
        this.handleRemoteCancel(message.fileId)
        return
      case 'sync-state':
        for (const entry of message.receiving) {
          const out = this.outgoingFiles.get(entry.fileId)
          if (!out || out.cancelled) continue
          if (entry.receivedBytes >= out.file.size) {
            this.finalizeOutgoingFile(entry.fileId, out.file.size)
          } else {
            this.startSending(entry.fileId, entry.receivedBytes)
          }
        }
        return
    }
  }

  private handleFileOffer(message: ControlMessage & { type: 'file-offer' }): void {
    const safeName = sanitizeFileName(message.name)
    if (this.incomingFiles.has(message.fileId)) return
    let activeBytes = 0
    for (const active of this.incomingFiles.values()) activeBytes += active.size
    const rejection = validateIncomingOfferLimits(
      message.size,
      safeName,
      this.incomingFiles.size,
      activeBytes,
      this.tagToFileId.has(message.transferTag),
    )
    if (rejection) {
      this.sendControl({ type: 'file-reject', fileId: message.fileId, reason: rejection.reason })
      if (rejection.notice) this.onNotice(rejection.notice)
      return
    }
    const safeMime = safeDownloadMimeType(message.mimeType)
    const state: IncomingFileState = {
      fileId: message.fileId,
      transferTag: message.transferTag,
      name: safeName,
      size: message.size,
      mimeType: safeMime,
      chunks: [],
      receivedBytes: 0,
      lastAckBytes: 0,
      accepted: false,
      cancelled: false,
      lastSampleAt: Date.now(),
      lastSampleBytes: 0,
    }
    this.incomingFiles.set(message.fileId, state)
    this.tagToFileId.set(message.transferTag, message.fileId)
    this.appendTimelineItem({
      kind: 'file',
      fileId: message.fileId,
      direction: 'peer',
      name: safeName,
      size: message.size,
      mimeType: safeMime,
      sentAt: message.sentAt,
      status: 'pending-approval',
      transferredBytes: 0,
      speedBytesPerSec: 0,
    })
  }

  private handleRemoteCancel(fileId: string): void {
    const out = this.outgoingFiles.get(fileId)
    if (out) {
      out.cancelled = true
      out.sending = false
      this.outgoingFiles.delete(fileId)
    }
    const incoming = this.incomingFiles.get(fileId)
    if (incoming) {
      incoming.cancelled = true
      incoming.chunks = []
      this.tagToFileId.delete(incoming.transferTag)
      this.incomingFiles.delete(fileId)
    }
    this.updateFileItem(fileId, (item) => ({ ...item, status: 'cancelled', speedBytesPerSec: 0 }))
  }

  private startSending(fileId: string, startOffset: number): void {
    const state = this.outgoingFiles.get(fileId)
    if (!state || state.cancelled || state.sending) return
    state.offset = Math.max(0, Math.min(startOffset, state.file.size))
    state.ackedBytes = state.offset
    state.sending = true
    state.lastSampleAt = Date.now()
    state.lastSampleBytes = state.offset
    this.updateFileItem(fileId, (item) => ({
      ...item,
      status: 'transferring',
      transferredBytes: state.offset,
    }))
    void this.pumpOutgoingFile(state)
  }

  private async pumpOutgoingFile(state: OutgoingFileState): Promise<void> {
    const maxBuffer = 1024 * 1024
    const lowThreshold = 256 * 1024

    try {
      while (state.sending && !state.cancelled && this.channelOpen && state.offset < state.file.size) {
        if (this.transport.getBufferedAmount() > maxBuffer) {
          await this.transport.waitForBufferedLow(lowThreshold)
          if (!state.sending || state.cancelled || !this.channelOpen) break
        }
        const end = Math.min(state.offset + state.chunkSize, state.file.size)
        const sliceBuffer = await state.file.slice(state.offset, end).arrayBuffer()
        if (!state.sending || state.cancelled || !this.channelOpen) break

        const frame = encodeChunkFrame(state.transferTag, state.offset, new Uint8Array(sliceBuffer))
        if (!this.transport.sendBinary(frame)) {
          state.sending = false
          this.updateFileItem(state.fileId, (item) => ({ ...item, status: 'paused-reconnecting', speedBytesPerSec: 0 }))
          return
        }
        state.offset = end

        const now = Date.now()
        const elapsed = now - state.lastSampleAt
        if (elapsed >= 250 || state.offset === state.file.size) {
          const speed = elapsed > 0 ? Math.round(((state.offset - state.lastSampleBytes) * 1000) / elapsed) : 0
          state.lastSampleAt = now
          state.lastSampleBytes = state.offset
          this.updateFileItem(state.fileId, (item) => ({
            ...item,
            transferredBytes: state.offset,
            speedBytesPerSec: speed,
          }))
        }
      }

      if (state.offset === state.file.size && !state.cancelled && this.channelOpen) {
        state.sending = false
        this.sendControl({ type: 'file-complete', fileId: state.fileId, totalBytes: state.file.size })
        if (state.ackedBytes >= state.file.size) {
          this.finalizeOutgoingFile(state.fileId, state.file.size)
        }
      }
    } catch {
      state.sending = false
      if (!state.cancelled) {
        this.updateFileItem(state.fileId, (item) => ({
          ...item,
          status: 'failed',
          speedBytesPerSec: 0,
          error: '读取本地文件失败。',
        }))
      }
    }
  }

  private handleChunk(raw: ArrayBuffer | ArrayBufferView): void {
    const frame = decodeChunkFrame(raw)
    if (!frame) return
    const fileId = this.tagToFileId.get(frame.transferTag)
    if (!fileId) return
    const state = this.incomingFiles.get(fileId)
    if (!state || !state.accepted || state.cancelled) return

    if (frame.offset < state.receivedBytes) return
    if (frame.offset > state.receivedBytes) return
    if (state.receivedBytes + frame.payload.byteLength > state.size) {
      state.cancelled = true
      state.chunks = []
      this.tagToFileId.delete(state.transferTag)
      this.incomingFiles.delete(fileId)
      this.sendControl({ type: 'file-cancel', fileId, reason: 'SIZE_OVERFLOW' })
      this.updateFileItem(fileId, (item) => ({ ...item, status: 'failed', error: '文件大小校验失败。' }))
      return
    }

    state.chunks.push(frame.payload.slice().buffer)
    state.receivedBytes += frame.payload.byteLength

    if (state.receivedBytes - state.lastAckBytes >= FILE_ACK_INTERVAL_BYTES || state.receivedBytes === state.size) {
      state.lastAckBytes = state.receivedBytes
      this.sendControl({ type: 'file-ack', fileId, receivedBytes: state.receivedBytes })
    }

    const now = Date.now()
    const elapsed = now - state.lastSampleAt
    if (elapsed >= 250 || state.receivedBytes === state.size) {
      const speed = elapsed > 0 ? Math.round(((state.receivedBytes - state.lastSampleBytes) * 1000) / elapsed) : 0
      state.lastSampleAt = now
      state.lastSampleBytes = state.receivedBytes
      this.updateFileItem(fileId, (item) => ({
        ...item,
        status: 'transferring',
        transferredBytes: state.receivedBytes,
        speedBytesPerSec: speed,
      }))
    }
    if (state.receivedBytes === state.size) this.finalizeIncomingFile(fileId)
  }

  private finalizeOutgoingFile(fileId: string, totalBytes: number): void {
    const out = this.outgoingFiles.get(fileId)
    if (!out) return
    out.sending = false
    out.ackedBytes = totalBytes
    this.outgoingFiles.delete(fileId)
    this.updateFileItem(fileId, (item) => ({
      ...item,
      status: 'completed',
      transferredBytes: totalBytes,
      speedBytesPerSec: 0,
    }))
  }

  private finalizeIncomingFile(fileId: string): void {
    const state = this.incomingFiles.get(fileId)
    if (!state || state.cancelled || state.receivedBytes !== state.size) return
    const blob = new Blob(state.chunks, { type: state.mimeType })
    const downloadUrl = URL.createObjectURL(blob)
    state.chunks = []
    this.tagToFileId.delete(state.transferTag)
    this.incomingFiles.delete(fileId)
    this.updateFileItem(fileId, (item) => ({
      ...item,
      status: 'completed',
      transferredBytes: state.size,
      speedBytesPerSec: 0,
      downloadUrl,
    }))
  }

  private hasActiveTransfers(): boolean {
    return [...this.outgoingFiles.values()].some((state) => state.sending)
      || [...this.incomingFiles.values()].some((state) => state.accepted && state.receivedBytes < state.size)
  }

  private syncWakeLock(): Promise<void> {
    return this.wakeLock.sync(this.hasActiveTransfers())
  }

  dispose(): void {
    for (const item of this.items) {
      if (item.kind === 'file' && item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl)
      }
    }
    this.outgoingFiles.clear()
    this.incomingFiles.clear()
    this.tagToFileId.clear()
    this.pendingChats.clear()
    this.items = []
    void this.syncWakeLock()
  }
}
