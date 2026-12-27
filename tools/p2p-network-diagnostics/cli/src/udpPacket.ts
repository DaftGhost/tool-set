export const UDP_MAGIC = 0x5044 // "PD"
export const UDP_VERSION = 0x01
export const UDP_HEADER_BYTES = 28

export const PacketType = {
  PUNCH: 0x01,
  PUNCH_ACK: 0x02,
  PROBE: 0x10,
  ECHO: 0x11,
  DONE: 0x20,
  DONE_ACK: 0x21,
} as const

export type UdpPacketType = (typeof PacketType)[keyof typeof PacketType]

const VALID_PACKET_TYPES = new Set<number>(Object.values(PacketType))

export interface DecodedUdpPacket {
  type: UdpPacketType
  sessionId: bigint
  direction: 0 | 1
  flags: number
  seq: number
  senderMonotonicUs: bigint
  payloadLen: number
}

export interface EncodeUdpPacketInput {
  type: UdpPacketType
  sessionId: bigint
  direction: 0 | 1
  seq: number
  senderMonotonicUs: bigint
  totalLength?: number
  flags?: number
}

export function sessionIdHexToBigInt(sessionIdHex: string): bigint {
  const cleaned = sessionIdHex.replace(/[^0-9a-f]/gi, '').slice(0, 16).padStart(16, '0')
  return BigInt(`0x${cleaned}`)
}

export function monotonicUs(): bigint {
  return process.hrtime.bigint() / 1000n
}

export function encodeUdpPacket(input: EncodeUdpPacketInput): Buffer {
  const totalLength = Math.max(UDP_HEADER_BYTES, Math.min(65535, input.totalLength ?? UDP_HEADER_BYTES))
  const buffer = Buffer.alloc(totalLength)
  buffer.writeUInt16BE(UDP_MAGIC, 0)
  buffer.writeUInt8(UDP_VERSION, 2)
  buffer.writeUInt8(input.type, 3)
  buffer.writeBigUInt64BE(input.sessionId, 4)
  buffer.writeUInt8(input.direction, 12)
  buffer.writeUInt8(input.flags ?? 0, 13)
  buffer.writeUInt16BE(input.seq & 0xffff, 14)
  buffer.writeBigUInt64BE(input.senderMonotonicUs, 16)
  buffer.writeUInt16BE(totalLength, 24)
  buffer.writeUInt16BE(0, 26)
  return buffer
}

export function decodeUdpPacket(buffer: Buffer, expectedSessionId?: bigint): DecodedUdpPacket | null {
  if (buffer.length < UDP_HEADER_BYTES) return null
  if (buffer.readUInt16BE(0) !== UDP_MAGIC) return null
  if (buffer.readUInt8(2) !== UDP_VERSION) return null
  const type = buffer.readUInt8(3)
  if (!VALID_PACKET_TYPES.has(type)) return null
  const sessionId = buffer.readBigUInt64BE(4)
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) return null
  const payloadLen = buffer.readUInt16BE(24)
  if (payloadLen !== buffer.length || payloadLen < UDP_HEADER_BYTES) return null
  const rawDirection = buffer.readUInt8(12)
  if (rawDirection !== 0 && rawDirection !== 1) return null
  return {
    type: type as UdpPacketType,
    sessionId,
    direction: rawDirection,
    flags: buffer.readUInt8(13),
    seq: buffer.readUInt16BE(14),
    senderMonotonicUs: buffer.readBigUInt64BE(16),
    payloadLen,
  }
}
