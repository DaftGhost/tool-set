import crypto from 'node:crypto'
import type dgram from 'node:dgram'
import dns from 'node:dns/promises'
import type { IpFamily } from '../../shared/protocol.ts'

const STUN_BINDING_REQUEST = 0x0001
const STUN_BINDING_RESPONSE = 0x0101
const STUN_MAGIC_COOKIE = 0x2112a442
const ATTR_MAPPED_ADDRESS = 0x0001
const ATTR_XOR_MAPPED_ADDRESS = 0x0020

export interface StunMapping {
  ip: string
  port: number
  family: IpFamily
}

export function buildStunBindingRequest(transactionId: Buffer = crypto.randomBytes(12)): Buffer {
  const packet = Buffer.alloc(20)
  packet.writeUInt16BE(STUN_BINDING_REQUEST, 0)
  packet.writeUInt16BE(0, 2)
  packet.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
  transactionId.copy(packet, 8, 0, 12)
  return packet
}

function formatIpv6(bytes: Buffer): string {
  const parts: string[] = []
  for (let i = 0; i < 16; i += 2) {
    parts.push(bytes.readUInt16BE(i).toString(16))
  }
  return parts.join(':')
}

export function parseStunBindingResponse(packet: Buffer, expectedTransactionId: Buffer): StunMapping | null {
  if (packet.length < 20) return null
  if (packet.readUInt16BE(0) !== STUN_BINDING_RESPONSE) return null
  if (packet.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null
  if (!packet.subarray(8, 20).equals(expectedTransactionId)) return null

  const messageLength = packet.readUInt16BE(2)
  if (messageLength % 4 !== 0 || packet.length < 20 + messageLength) return null
  const end = 20 + messageLength
  let offset = 20
  let fallback: StunMapping | null = null

  while (offset + 4 <= end) {
    const attrType = packet.readUInt16BE(offset)
    const attrLen = packet.readUInt16BE(offset + 2)
    const valueStart = offset + 4
    const valueEnd = valueStart + attrLen
    if (valueEnd > end) break

    if (attrType === ATTR_XOR_MAPPED_ADDRESS && attrLen >= 8) {
      const addrFamily = packet[valueStart + 1]
      const port = packet.readUInt16BE(valueStart + 2) ^ (STUN_MAGIC_COOKIE >>> 16)
      if (addrFamily === 0x01 && attrLen >= 8) {
        const cookieBytes = Buffer.alloc(4)
        cookieBytes.writeUInt32BE(STUN_MAGIC_COOKIE, 0)
        const ip = [0, 1, 2, 3].map((i) => packet[valueStart + 4 + i]! ^ cookieBytes[i]!).join('.')
        return { ip, port, family: 4 }
      }
      if (addrFamily === 0x02 && attrLen >= 20) {
        const mask = Buffer.concat([Buffer.alloc(4), expectedTransactionId])
        mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0)
        const raw = Buffer.alloc(16)
        for (let i = 0; i < 16; i += 1) raw[i] = packet[valueStart + 4 + i]! ^ mask[i]!
        return { ip: formatIpv6(raw), port, family: 6 }
      }
    }

    if (attrType === ATTR_MAPPED_ADDRESS && attrLen >= 8 && !fallback) {
      const addrFamily = packet[valueStart + 1]
      const port = packet.readUInt16BE(valueStart + 2)
      if (addrFamily === 0x01) {
        const ip = [0, 1, 2, 3].map((i) => packet[valueStart + 4 + i]!).join('.')
        fallback = { ip, port, family: 4 }
      } else if (addrFamily === 0x02 && attrLen >= 20) {
        fallback = { ip: formatIpv6(packet.subarray(valueStart + 4, valueStart + 20)), port, family: 6 }
      }
    }

    offset = valueEnd + ((4 - (attrLen % 4)) % 4)
  }

  return fallback
}

/**
 * Discovers the public UDP mapping using the caller's existing bound dgram.Socket.
 * The socket stays open and MUST be reused for subsequent probes against this candidate.
 */
export async function discoverStunMappingOnSocket(
  socket: dgram.Socket,
  server: { host: string; port: number },
  family: IpFamily,
  timeoutMs = 2000,
): Promise<StunMapping | null> {
  let targetAddress = server.host
  try {
    const resolved = await dns.lookup(server.host, { family })
    targetAddress = resolved.address
  } catch {
    return null
  }

  const transactionId = crypto.randomBytes(12)
  const request = buildStunBindingRequest(transactionId)

  return new Promise<StunMapping | null>((resolve) => {
    let settled = false
    const finish = (mapping: StunMapping | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(retryTimer)
      socket.off('message', onMessage)
      resolve(mapping)
    }

    const onMessage = (message: Buffer) => {
      const parsed = parseStunBindingResponse(message, transactionId)
      if (parsed) finish(parsed)
    }

    const sendOnce = () => {
      try {
        socket.send(request, server.port, targetAddress)
      } catch {
        finish(null)
      }
    }

    socket.on('message', onMessage)
    const timer = setTimeout(() => finish(null), timeoutMs)
    const retryTimer = setInterval(sendOnce, 450)
    sendOnce()
  })
}
