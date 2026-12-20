export const MAX_FILE_SIZE_BYTES = 256 * 1024 * 1024
export const MAX_CHAT_TEXT_BYTES = 256 * 1024
export const FILE_CHUNK_SIZE = 64 * 1024
export const FILE_ACK_INTERVAL_BYTES = 1024 * 1024
export const CHUNK_HEADER_BYTES = 12

const DANGEROUS_MIME_TYPES = new Set([
  'text/html',
  'text/javascript',
  'application/javascript',
  'application/xhtml+xml',
  'image/svg+xml',
])

const textEncoder = new TextEncoder()

export type ControlMessage =
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }
  | { type: 'chat'; id: string; text: string; sentAt: number }
  | { type: 'chat-ack'; id: string }
  | {
    type: 'file-offer'
    fileId: string
    transferTag: number
    name: string
    size: number
    mimeType: string
    chunkSize: number
    sentAt: number
  }
  | { type: 'file-accept'; fileId: string; offset: number }
  | { type: 'file-reject'; fileId: string; reason?: string }
  | { type: 'file-ack'; fileId: string; receivedBytes: number }
  | { type: 'file-complete'; fileId: string; totalBytes: number }
  | { type: 'file-cancel'; fileId: string; reason?: string }
  | { type: 'sync-state'; receiving: Array<{ fileId: string; receivedBytes: number }> }

export interface DecodedChunkFrame {
  transferTag: number
  offset: number
  payload: Uint8Array
}

export function encodeChunkFrame(transferTag: number, offset: number, payload: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(CHUNK_HEADER_BYTES + payload.byteLength)
  const view = new DataView(buffer)
  view.setUint32(0, transferTag >>> 0, false)
  view.setFloat64(4, offset, false)
  new Uint8Array(buffer, CHUNK_HEADER_BYTES).set(payload)
  return buffer
}

export function decodeChunkFrame(data: ArrayBuffer | ArrayBufferView): DecodedChunkFrame | null {
  const bytes = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (bytes.byteLength < CHUNK_HEADER_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const transferTag = view.getUint32(0, false)
  const offset = view.getFloat64(4, false)
  if (!Number.isSafeInteger(offset) || offset < 0) return null
  const payload = bytes.slice(CHUNK_HEADER_BYTES)
  return { transferTag, offset, payload }
}

export function sanitizeFileName(raw: string): string {
  const stripped = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  if (!stripped) return 'download.bin'
  return stripped.length > 200 ? stripped.slice(0, 200) : stripped
}

export function safeDownloadMimeType(raw: string): string {
  const normalized = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!normalized || DANGEROUS_MIME_TYPES.has(normalized)) {
    return 'application/octet-stream'
  }
  return normalized
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

export function parseControlMessage(raw: string): ControlMessage | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const msg = parsed as Record<string, unknown>

  switch (msg.type) {
    case 'ping':
    case 'pong':
      return isFiniteNumber(msg.ts) ? { type: msg.type, ts: msg.ts } : null
    case 'chat':
      if (!isNonEmptyString(msg.id) || typeof msg.text !== 'string' || !isFiniteNumber(msg.sentAt)) return null
      if (textEncoder.encode(msg.text).byteLength > MAX_CHAT_TEXT_BYTES) return null
      return { type: 'chat', id: msg.id, text: msg.text, sentAt: msg.sentAt }
    case 'chat-ack':
      return isNonEmptyString(msg.id) ? { type: 'chat-ack', id: msg.id } : null
    case 'file-offer':
      if (
        !isNonEmptyString(msg.fileId)
        || !isSafeNonNegativeInt(msg.transferTag)
        || msg.transferTag > 0xffffffff
        || typeof msg.name !== 'string'
        || typeof msg.size !== 'number'
        || !Number.isSafeInteger(msg.size)
        || typeof msg.mimeType !== 'string'
        || !isSafeNonNegativeInt(msg.chunkSize)
        || msg.chunkSize === 0
        || !isFiniteNumber(msg.sentAt)
      ) return null
      return {
        type: 'file-offer',
        fileId: msg.fileId,
        transferTag: msg.transferTag,
        name: msg.name,
        size: msg.size,
        mimeType: msg.mimeType,
        chunkSize: msg.chunkSize,
        sentAt: msg.sentAt,
      }
    case 'file-accept':
      if (!isNonEmptyString(msg.fileId) || !isSafeNonNegativeInt(msg.offset)) return null
      return { type: 'file-accept', fileId: msg.fileId, offset: msg.offset }
    case 'file-reject':
    case 'file-cancel':
      if (!isNonEmptyString(msg.fileId) || !isOptionalString(msg.reason)) return null
      return { type: msg.type, fileId: msg.fileId, ...(msg.reason !== undefined ? { reason: msg.reason } : {}) }
    case 'file-ack':
      if (!isNonEmptyString(msg.fileId) || !isSafeNonNegativeInt(msg.receivedBytes)) return null
      return { type: 'file-ack', fileId: msg.fileId, receivedBytes: msg.receivedBytes }
    case 'file-complete':
      if (!isNonEmptyString(msg.fileId) || !isSafeNonNegativeInt(msg.totalBytes)) return null
      return { type: 'file-complete', fileId: msg.fileId, totalBytes: msg.totalBytes }
    case 'sync-state': {
      if (!Array.isArray(msg.receiving) || msg.receiving.length > 64) return null
      const receiving: Array<{ fileId: string; receivedBytes: number }> = []
      for (const entry of msg.receiving) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
        const record = entry as Record<string, unknown>
        if (!isNonEmptyString(record.fileId) || !isSafeNonNegativeInt(record.receivedBytes)) return null
        receiving.push({ fileId: record.fileId, receivedBytes: record.receivedBytes })
      }
      return { type: 'sync-state', receiving }
    }
    default:
      return null
  }
}
