export const MAX_FILE_SIZE_BYTES = 256 * 1024 * 1024
export const FILE_CHUNK_SIZE = 64 * 1024
export const FILE_ACK_INTERVAL_BYTES = 1024 * 1024
export const CHUNK_HEADER_BYTES = 12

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

export function parseControlMessage(raw: string): ControlMessage | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const message = parsed as Record<string, unknown>
  if (typeof message.type !== 'string') return null
  return message as unknown as ControlMessage
}
