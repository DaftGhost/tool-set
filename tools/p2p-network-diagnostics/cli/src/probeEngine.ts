import dgram from 'node:dgram'
import { CONNECTIVITY_INTERVAL_MS, DONE_TIMEOUT_MS, generateDeterministicPayloadSizes, STUN_SERVERS } from '../../shared/constants.ts'
import { computeDirectionJitter, computeMedian } from '../../shared/metrics.ts'
import type { PacketArrivalSample } from '../../shared/metrics.ts'
import type { Candidate, EndpointPathReport, ProbeConfig, ProbePhase } from '../../shared/protocol.ts'
import { enumerateLocalAddresses } from './network.ts'
import { discoverStunMappingOnSocket } from './stun.ts'
import type { RawPacketRecord } from './storage.ts'
import { decodeUdpPacket, encodeUdpPacket, monotonicUs, PacketType, sessionIdHexToBigInt } from './udpPacket.ts'

export interface ActiveCandidateHandle {
  candidate: Candidate
  socket: dgram.Socket
}

export interface ProbeProgressUpdate {
  pathKey: string
  peerDisplayName: string
  routeLabel: string
  phase: ProbePhase
  sentCount: number
  totalCount: number
}

export interface ProbeRunInput {
  pathKey: string
  sessionId: string
  role: 'initiator' | 'responder'
  peerDisplayName: string
  localCandidateLabel: string
  localSocket: dgram.Socket
  remoteCandidate: Candidate
  config: ProbeConfig
  signal: AbortSignal
  onProgress?: (update: ProbeProgressUpdate) => void
}

export interface ProbeRunOutput {
  outcome: 'reachable' | 'unreachable' | 'timeout' | 'cancelled' | 'error'
  report?: EndpointPathReport
  rawPackets: RawPacketRecord[]
  errorReason?: string
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function bindSocket(family: 4 | 6, address?: string): Promise<dgram.Socket> {
  const socket = dgram.createSocket(family === 6 ? 'udp6' : 'udp4')
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, address, () => {
      socket.removeListener('error', reject)
      resolve()
    })
  })
  return socket
}

export class CandidateSocketPool {
  private readonly handles = new Map<string, ActiveCandidateHandle>()

  get(candidateId: string): ActiveCandidateHandle | undefined {
    return this.handles.get(candidateId)
  }

  async discoverAndBind(
    memberId: string,
    generation: number,
    stunServers: readonly { host: string; port: number }[] = STUN_SERVERS,
    onLog?: (level: 'INFO' | 'WARN', message: string) => void,
    inUseCandidateIds: ReadonlySet<string> = new Set(),
  ): Promise<Candidate[]> {
    const locals = enumerateLocalAddresses()
    const candidates: Candidate[] = []
    const seenEndpoint = new Set<string>()
    let primaryIpv4Socket: dgram.Socket | null = null
    let primaryIpv4SourceIp: string | null = null

    for (let i = 0; i < locals.length; i += 1) {
      const info = locals[i]!
      let socket: dgram.Socket
      try {
        socket = await bindSocket(info.family, info.ip)
      } catch (error) {
        onLog?.('WARN', `无法绑定本地地址 ${info.ip}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const addr = socket.address()
      const candidateId = `${memberId}_g${generation}_l${i}`
      const candidate: Candidate = {
        candidateId,
        memberId,
        generation,
        ip: info.ip,
        port: addr.port,
        family: info.family,
        kind: info.kind,
        networkLabel: info.networkLabel,
        interfaceName: info.interfaceName,
        sourceIp: info.ip,
      }
      this.handles.set(candidateId, { candidate, socket })
      candidates.push(candidate)
      seenEndpoint.add(`${info.family}:${info.ip}:${addr.port}`)
      if (!primaryIpv4Socket && info.family === 4 && info.kind === 'physical') {
        primaryIpv4Socket = socket
        primaryIpv4SourceIp = info.ip
      }
    }

    // Bind a dedicated IPv4 socket bound to 0.0.0.0 for STUN so it routes via the default gateway,
    // and keep that exact same socket open for probing the reflexive candidate.
    if (stunServers.length > 0) {
      let stunSocket: dgram.Socket | null = null
      try {
        stunSocket = await bindSocket(4, '0.0.0.0')
        const server = stunServers[0]!
        const mapping = await discoverStunMappingOnSocket(stunSocket, server, 4)
        if (mapping) {
          const endpointKey = `${mapping.family}:${mapping.ip}:${mapping.port}`
          if (!seenEndpoint.has(endpointKey)) {
            const candidateId = `${memberId}_g${generation}_stun4`
            const stunCandidate: Candidate = {
              candidateId,
              memberId,
              generation,
              ip: mapping.ip,
              port: mapping.port,
              family: mapping.family,
              kind: 'stun-reflexive',
              networkLabel: `Cloudflare STUN`,
              interfaceName: null,
              sourceIp: primaryIpv4SourceIp ?? (primaryIpv4Socket ? primaryIpv4Socket.address().address : null),
            }
            this.handles.set(candidateId, { candidate: stunCandidate, socket: stunSocket })
            candidates.push(stunCandidate)
            seenEndpoint.add(endpointKey)
            onLog?.('INFO', `STUN 公网映射发现成功: ${mapping.ip}:${mapping.port}`)
          } else {
            stunSocket.close()
          }
        } else {
          stunSocket.close()
          onLog?.('WARN', 'STUN 公网映射超时或不可达，将继续探测本地/VPN/虚拟组网候选。')
        }
      } catch (error) {
        try { stunSocket?.close() } catch { /* ignore */ }
        onLog?.('WARN', `STUN 发现失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    this.pruneUnused(generation, inUseCandidateIds)
    return candidates
  }

  pruneUnused(keepGeneration: number, inUseCandidateIds: ReadonlySet<string>): void {
    for (const [candidateId, handle] of this.handles.entries()) {
      if (handle.candidate.generation < keepGeneration && !inUseCandidateIds.has(candidateId)) {
        try {
          handle.socket.close()
        } catch {
          // Ignore already-closed sockets.
        }
        this.handles.delete(candidateId)
      }
    }
  }

  closeAll(): void {
    for (const handle of this.handles.values()) {
      try {
        handle.socket.close()
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.handles.clear()
  }
}

export async function runUdpPathProbe(input: ProbeRunInput): Promise<ProbeRunOutput> {
  const { localSocket, remoteCandidate, config, signal } = input
  const sessionId = sessionIdHexToBigInt(input.sessionId)
  const myDir: 0 | 1 = input.role === 'initiator' ? 0 : 1
  const routeLabel = `${input.localCandidateLabel} ↔ ${remoteCandidate.networkLabel}`
  const payloadSizes = generateDeterministicPayloadSizes(config.packetCount, config.payloadMinBytes, config.payloadMaxBytes)

  let sawPeerPunchOrAck = false
  let sawAckForMyPunch = false
  let peerDone = false
  let peerDoneAck = false
  let sentCount = 0

  const outboundSendUs = new Map<number, bigint>()
  const outboundRttsMs: number[] = []
  const outboundReceivedEcho = new Set<number>()
  const outboundSize = new Map<number, number>()
  const inboundSeen = new Set<number>()
  const inboundSamples: PacketArrivalSample[] = []
  const rawPackets: RawPacketRecord[] = []

  const sendPacket = (type: typeof PacketType[keyof typeof PacketType], seq: number, totalLength?: number): bigint => {
    const sendUs = monotonicUs()
    const packet = encodeUdpPacket({
      type,
      sessionId,
      direction: myDir,
      seq,
      senderMonotonicUs: sendUs,
      totalLength,
    })
    try {
      localSocket.send(packet, remoteCandidate.port, remoteCandidate.ip)
    } catch {
      // Ignore send errors on closing sockets.
    }
    return sendUs
  }

  const onMessage = (message: Buffer) => {
    const decoded = decodeUdpPacket(message, sessionId)
    if (!decoded) return
    const recvUs = monotonicUs()

    if (decoded.type === PacketType.PUNCH && decoded.direction !== myDir) {
      sawPeerPunchOrAck = true
      sendPacket(PacketType.PUNCH_ACK, decoded.seq)
      return
    }
    if (decoded.type === PacketType.PUNCH_ACK && decoded.direction !== myDir) {
      sawPeerPunchOrAck = true
      sawAckForMyPunch = true
      return
    }
    if (decoded.type === PacketType.PROBE && decoded.direction !== myDir) {
      if (decoded.seq >= config.packetCount) return
      // Reply immediately with a compact 28-byte ECHO so sender closes its own RTT.
      sendPacket(PacketType.ECHO, decoded.seq)
      if (!inboundSeen.has(decoded.seq)) {
        inboundSeen.add(decoded.seq)
        inboundSamples.push({ seq: decoded.seq, sendMonotonicUs: decoded.senderMonotonicUs, recvMonotonicUs: recvUs })
        rawPackets.push({
          direction: 'inbound',
          seq: decoded.seq,
          payloadBytes: decoded.payloadLen,
          sendMonotonicUs: decoded.senderMonotonicUs.toString(),
          recvMonotonicUs: recvUs.toString(),
          rttMs: null,
          timedOut: false,
        })
      }
      return
    }
    if (decoded.type === PacketType.ECHO && decoded.direction !== myDir) {
      if (outboundReceivedEcho.has(decoded.seq)) return
      const sendUs = outboundSendUs.get(decoded.seq)
      if (sendUs === undefined) return
      const rttUs = recvUs - sendUs
      if (rttUs < 0n || rttUs > BigInt(config.packetTimeoutMs) * 1000n) return
      outboundReceivedEcho.add(decoded.seq)
      const rttMs = Number(rttUs) / 1000
      outboundRttsMs.push(rttMs)
      rawPackets.push({
        direction: 'outbound',
        seq: decoded.seq,
        payloadBytes: outboundSize.get(decoded.seq) ?? 0,
        sendMonotonicUs: sendUs.toString(),
        recvMonotonicUs: recvUs.toString(),
        rttMs: Math.round(rttMs * 1000) / 1000,
        timedOut: false,
      })
      return
    }
    if (decoded.type === PacketType.DONE && decoded.direction !== myDir) {
      peerDone = true
      sendPacket(PacketType.DONE_ACK, decoded.seq)
      return
    }
    if (decoded.type === PacketType.DONE_ACK && decoded.direction !== myDir) {
      peerDoneAck = true
    }
  }

  localSocket.on('message', onMessage)
  try {
    // Phase 1: Connectivity verification (hole punching + bidirectional handshake)
    input.onProgress?.({ pathKey: input.pathKey, peerDisplayName: input.peerDisplayName, routeLabel, phase: 'connectivity', sentCount: 0, totalCount: config.packetCount })
    const connectDeadline = Date.now() + config.connectivityTimeoutMs
    let punchSeq = 0
    while (Date.now() < connectDeadline) {
      if (signal.aborted) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
      sendPacket(PacketType.PUNCH, punchSeq)
      punchSeq += 1
      if (sawPeerPunchOrAck && sawAckForMyPunch) break
      const ok = await sleep(CONNECTIVITY_INTERVAL_MS, signal)
      if (!ok) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
    }
    if (!(sawPeerPunchOrAck && sawAckForMyPunch)) {
      return { outcome: 'timeout', rawPackets, errorReason: '阶段一双向连通验证超时' }
    }

    // Phase 2: Quality sampling (300 packets per direction, 64-256B uniform sequence, 10-30ms jittered spacing)
    input.onProgress?.({ pathKey: input.pathKey, peerDisplayName: input.peerDisplayName, routeLabel, phase: 'sampling', sentCount: 0, totalCount: config.packetCount })
    for (let seq = 0; seq < config.packetCount; seq += 1) {
      if (signal.aborted) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
      const size = payloadSizes[seq] ?? config.payloadMinBytes
      outboundSize.set(seq, size)
      const sendUs = sendPacket(PacketType.PROBE, seq, size)
      outboundSendUs.set(seq, sendUs)
      sentCount = seq + 1
      if (sentCount === 1 || sentCount % 5 === 0 || sentCount === config.packetCount) {
        input.onProgress?.({ pathKey: input.pathKey, peerDisplayName: input.peerDisplayName, routeLabel, phase: 'sampling', sentCount, totalCount: config.packetCount })
      }
      if (seq < config.packetCount - 1) {
        const span = Math.max(0, config.intervalMaxMs - config.intervalMinMs)
        const intervalMs = config.intervalMinMs + Math.random() * span
        const ok = await sleep(intervalMs, signal)
        if (!ok) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
      }
    }

    // Wait up to 1s for trailing packets and exchange DONE/DONE_ACK with bounded retries.
    sendPacket(PacketType.DONE, 0)
    let doneRetries = 1
    let lastDoneSentAt = Date.now()
    const tailDeadline = Date.now() + Math.max(config.packetTimeoutMs, DONE_TIMEOUT_MS)
    while (Date.now() < tailDeadline) {
      if (signal.aborted) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
      if (!peerDoneAck && doneRetries < 3 && Date.now() - lastDoneSentAt >= 200) {
        sendPacket(PacketType.DONE, doneRetries)
        doneRetries += 1
        lastDoneSentAt = Date.now()
      }
      if (peerDone && peerDoneAck && outboundReceivedEcho.size >= sentCount && inboundSeen.size >= config.packetCount) break
      const ok = await sleep(80, signal)
      if (!ok) return { outcome: 'cancelled', rawPackets, errorReason: 'aborted' }
    }

    for (let seq = 0; seq < sentCount; seq += 1) {
      if (!outboundReceivedEcho.has(seq)) {
        rawPackets.push({
          direction: 'outbound',
          seq,
          payloadBytes: outboundSize.get(seq) ?? 0,
          sendMonotonicUs: (outboundSendUs.get(seq) ?? 0n).toString(),
          recvMonotonicUs: null,
          rttMs: null,
          timedOut: true,
        })
      }
    }

    const jitter = computeDirectionJitter(inboundSamples)
    const report: EndpointPathReport = {
      outboundSentCount: sentCount,
      outboundRttP50Ms: computeMedian(outboundRttsMs),
      inboundReceivedCount: inboundSeen.size,
      inboundJitterAvgMs: jitter.jitterAvgMs,
      inboundJitterP95Ms: jitter.jitterP95Ms,
      inboundJitterPeakMs: jitter.jitterPeakMs,
      inboundJitterSampleCount: jitter.jitterSampleCount,
    }
    return { outcome: 'reachable', report, rawPackets }
  } catch (error) {
    return { outcome: 'error', rawPackets, errorReason: error instanceof Error ? error.message : String(error) }
  } finally {
    localSocket.off('message', onMessage)
  }
}
