import { API_PREFIX, STUN_SERVERS, TOOL_VERSION, WS_HEARTBEAT_INTERVAL_MS } from '../../shared/constants.ts'
import type { CliToServerMessage, DisconnectReason, ServerToCliMessage } from '../../shared/protocol.ts'
import { getDeviceName } from './network.ts'
import { CandidateSocketPool, runUdpPathProbe } from './probeEngine.ts'
import type { ProbeProgressUpdate } from './probeEngine.ts'
import type { LocalTempStorage } from './storage.ts'

export interface RoomClientOptions {
  serverOrigin: string
  cliToken: string
  maxConcurrency?: number
  storage: LocalTempStorage
  onStateChange: (snapshot: ClientUiSnapshot) => void
  onRoomClosed: (reason: string) => void
}

export interface ClientUiSnapshot {
  roomId: string
  displayName: string
  deviceName: string
  memberCount: number
  wsStatus: 'connecting' | 'connected' | 'disconnected'
  reusedPairsCount: number
  completedPathsInBatch: number
  totalPathsInBatch: number
  activeProbes: ProbeProgressUpdate[]
  statusHint?: string
}

export class DiagRoomClient {
  private readonly options: RoomClientOptions
  private readonly pool = new CandidateSocketPool()
  private readonly runningProbes = new Map<string, { sessionId: string; localCandidateId: string; controller: AbortController; progress: ProbeProgressUpdate }>()
  private ws: WebSocket | null = null
  private closing = false
  private roomId = '连接中…'
  private memberId = ''
  private displayName = '连接中…'
  private readonly deviceName = getDeviceName()
  private memberCount = 1
  private currentGeneration = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reusedPairsCount = 0
  private completedPathsInBatch = 0
  private totalPathsInBatch = 0
  private stunServers: readonly { host: string; port: number }[] = STUN_SERVERS
  private statusHint: string | undefined

  constructor(options: RoomClientOptions) {
    this.options = options
  }

  private emitState(wsStatus: ClientUiSnapshot['wsStatus']): void {
    this.options.onStateChange({
      roomId: this.roomId,
      displayName: this.displayName,
      deviceName: this.deviceName,
      memberCount: this.memberCount,
      wsStatus,
      reusedPairsCount: this.reusedPairsCount,
      completedPathsInBatch: this.completedPathsInBatch,
      totalPathsInBatch: this.totalPathsInBatch,
      activeProbes: [...this.runningProbes.values()].map((item) => item.progress),
      statusHint: this.statusHint,
    })
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private send(message: CliToServerMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify(message))
  }

  connect(): void {
    const base = this.options.serverOrigin.replace(/\/+$/, '').replace(/^http/, 'ws')
    const url = `${base}${API_PREFIX}/ws/cli`
    this.emitState('connecting')
    this.options.storage.log('INFO', `正在连接房间服务: ${url}`)

    // Node.js 24 native WebSocket accepts headers option via undici-backed constructor.
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${this.options.cliToken}` },
    } as unknown as string[])
    this.ws = socket

    socket.addEventListener('open', () => {
      this.options.storage.log('INFO', '已建立房间 WebSocket 连接，正在上报设备信息…')
      this.emitState('connected')
      this.send({
        type: 'cli_hello',
        cliVersion: TOOL_VERSION,
        deviceName: this.deviceName,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.versions.node,
        maxConcurrency: this.options.maxConcurrency,
      })
      this.clearHeartbeat()
      this.heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send('ping')
      }, WS_HEARTBEAT_INTERVAL_MS)
    })

    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || event.data === 'pong') return
      try {
        const msg = JSON.parse(event.data) as ServerToCliMessage
        void this.handleMessage(msg)
      } catch {
        this.options.storage.log('WARN', '收到无法解析的服务端消息。')
      }
    })

    socket.addEventListener('close', () => {
      this.clearHeartbeat()
      this.emitState('disconnected')
      if (!this.closing) {
        this.options.storage.log('WARN', '房间连接已断开。')
      }
    })

    socket.addEventListener('error', () => {
      this.options.storage.log('ERROR', '房间 WebSocket 连接出错。')
    })
  }

  private getInUseCandidateIds(): Set<string> {
    return new Set([...this.runningProbes.values()].map((item) => item.localCandidateId))
  }

  private async refreshCandidates(generation: number): Promise<void> {
    if (!this.memberId) return
    this.currentGeneration = Math.max(this.currentGeneration, generation)
    this.statusHint = `正在枚举本地网络与获取 STUN 公网映射 (批次 #${generation})…`
    this.emitState('connected')
    const candidates = await this.pool.discoverAndBind(
      this.memberId,
      generation,
      this.stunServers,
      (level, message) => this.options.storage.log(level, message),
      this.getInUseCandidateIds(),
    )
    this.pool.pruneUnused(this.currentGeneration, this.getInUseCandidateIds())
    this.options.storage.log('INFO', `已发现 ${candidates.length} 个候选地址，正在上报房间服务…`)
    this.statusHint = `已上报 ${candidates.length} 个候选地址`
    this.send({ type: 'candidates_update', generation, candidates })
    this.emitState('connected')
  }

  private async handleMessage(message: ServerToCliMessage): Promise<void> {
    if (message.type === 'welcome') {
      this.roomId = message.roomId
      this.memberId = message.memberId
      this.displayName = message.displayName
      this.memberCount = message.memberCount
      this.stunServers = message.stunServers
      this.reusedPairsCount = message.reusedPairsCount
      this.statusHint = message.reusedPairsCount > 0
        ? `命中 30 秒内同设备名重进，已复用 ${message.reusedPairsCount} 条路径结果`
        : '已就绪，等待其他成员接入'
      this.emitState('connected')
      return
    }
    if (message.type === 'room_member_count') {
      this.memberCount = message.memberCount
      this.emitState('connected')
      return
    }
    if (message.type === 'member_renamed' && message.memberId === this.memberId) {
      this.displayName = message.displayName
      this.emitState('connected')
      return
    }
    if (message.type === 'refresh_candidates') {
      if (message.reason === 'manual-retest') {
        this.completedPathsInBatch = 0
        this.totalPathsInBatch = 0
      }
      await this.refreshCandidates(message.generation)
      return
    }
    if (message.type === 'probe_assign') {
      void this.startAssignedProbe(message)
      return
    }
    if (message.type === 'probe_cancel') {
      const active = this.runningProbes.get(message.pathKey)
      if (active && active.sessionId === message.sessionId) {
        active.controller.abort()
        this.runningProbes.delete(message.pathKey)
        this.emitState('connected')
      }
      return
    }
    if (message.type === 'room_closed') {
      this.options.storage.log('INFO', `房间已关闭: ${message.reason}`)
      this.options.onRoomClosed(message.reason)
      return
    }
  }

  private async startAssignedProbe(assign: Extract<ServerToCliMessage, { type: 'probe_assign' }>): Promise<void> {
    const handle = this.pool.get(assign.localCandidateId)
    if (!handle) {
      this.send({
        type: 'path_result',
        pathKey: assign.pathKey,
        sessionId: assign.sessionId,
        generation: assign.generation,
        outcome: 'error',
        errorReason: '本地候选 Socket 不存在',
      })
      return
    }

    const controller = new AbortController()
    const progress: ProbeProgressUpdate = {
      pathKey: assign.pathKey,
      peerDisplayName: assign.peerDisplayName,
      routeLabel: `${assign.localCandidateLabel} ↔ ${assign.remoteCandidate.networkLabel}`,
      phase: 'connectivity',
      sentCount: 0,
      totalCount: assign.config.packetCount,
    }
    this.totalPathsInBatch = Math.max(this.totalPathsInBatch, this.completedPathsInBatch + this.runningProbes.size + 1)
    this.runningProbes.set(assign.pathKey, { sessionId: assign.sessionId, localCandidateId: assign.localCandidateId, controller, progress })
    this.emitState('connected')

    const result = await runUdpPathProbe({
      pathKey: assign.pathKey,
      sessionId: assign.sessionId,
      role: assign.role,
      peerDisplayName: assign.peerDisplayName,
      localCandidateLabel: assign.localCandidateLabel,
      localSocket: handle.socket,
      remoteCandidate: assign.remoteCandidate,
      config: assign.config,
      signal: controller.signal,
      onProgress: (update) => {
        const entry = this.runningProbes.get(assign.pathKey)
        if (!entry || entry.controller !== controller) return
        entry.progress = update
        if (update.sentCount === 0 || update.sentCount % 60 === 0) {
          this.send({
            type: 'path_progress',
            pathKey: assign.pathKey,
            sessionId: assign.sessionId,
            generation: assign.generation,
            phase: update.phase,
            sentCount: update.sentCount,
            totalCount: update.totalCount,
          })
        }
        this.emitState('connected')
      },
    })

    if (this.runningProbes.get(assign.pathKey)?.controller === controller) {
      this.runningProbes.delete(assign.pathKey)
    }
    this.pool.pruneUnused(this.currentGeneration, this.getInUseCandidateIds())
    if (this.closing || result.outcome === 'cancelled') return
    this.completedPathsInBatch += 1

    await this.options.storage.saveBatchPath(
      this.roomId,
      assign.generation,
      {
        pathKey: assign.pathKey,
        peerDisplayName: assign.peerDisplayName,
        localCandidateLabel: assign.localCandidateLabel,
        remoteLabel: `${assign.remoteCandidate.networkLabel} (${assign.remoteCandidate.ip}:${assign.remoteCandidate.port})`,
        outcome: result.outcome,
        report: result.report,
        errorReason: result.errorReason,
      },
      result.rawPackets,
    )

    // Report every finished path immediately to the server (never raw packet logs).
    if (!this.closing) {
      this.send({
        type: 'path_result',
        pathKey: assign.pathKey,
        sessionId: assign.sessionId,
        generation: assign.generation,
        outcome: result.outcome,
        report: result.report,
        errorReason: result.errorReason,
      })
    }
    this.emitState('connected')
  }

  requestRetest(targetMemberId?: string): void {
    this.completedPathsInBatch = 0
    this.totalPathsInBatch = 0
    this.send({ type: 'retest_request', targetMemberId })
  }

  async close(reason: DisconnectReason, options: { notifyServer?: boolean } = {}): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.clearHeartbeat()
    const notifyServer = options.notifyServer ?? true
    for (const active of this.runningProbes.values()) {
      active.controller.abort()
    }
    this.runningProbes.clear()
    const socket = this.ws
    this.ws = null
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      if (socket.readyState === WebSocket.OPEN && notifyServer) {
        try {
          socket.send(JSON.stringify({ type: 'cli_graceful_disconnect', reason }))
        } catch {
          // Ignore send errors during shutdown.
        }
      }
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, 300)
        if (typeof timer.unref === 'function') timer.unref()
        socket.addEventListener('close', done, { once: true })
        try {
          socket.close(1000, reason)
        } catch {
          done()
        }
      })
    }
    this.pool.closeAll()
  }
}
