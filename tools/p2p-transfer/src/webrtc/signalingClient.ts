import {
  apiPrefix,
  reconnectGraceMs,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_SUBPROTOCOL,
} from '../protocol/signalingTypes.ts'
import type {
  ClientSignalMessage,
  CreateRoomResponse,
  JoinRoomResponse,
  ServerSignalMessage,
} from '../protocol/signalingTypes.ts'

export class SignalingRequestError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

async function parseJsonError(response: Response, fallback: string): Promise<SignalingRequestError> {
  try {
    const body = await response.json() as { error?: string; message?: string }
    return new SignalingRequestError(body.error ?? 'SIGNALING_ERROR', body.message ?? fallback, response.status)
  } catch {
    return new SignalingRequestError('SIGNALING_ERROR', fallback, response.status)
  }
}

export async function createRoom(): Promise<CreateRoomResponse> {
  const response = await fetch(`${apiPrefix}/rooms`, { method: 'POST' })
  if (!response.ok) throw await parseJsonError(response, '创建配对房间失败，请稍后重试。')
  return response.json() as Promise<CreateRoomResponse>
}

export async function joinRoom(code: string): Promise<JoinRoomResponse> {
  const trimmed = code.trim()
  const response = await fetch(`${apiPrefix}/rooms/${encodeURIComponent(trimmed)}/join`, { method: 'POST' })
  if (!response.ok) throw await parseJsonError(response, '加入配对房间失败，请检查配对码。')
  return response.json() as Promise<JoinRoomResponse>
}

export async function cancelRoom(code: string, peerToken: string): Promise<void> {
  try {
    await fetch(`${apiPrefix}/rooms/${encodeURIComponent(code.trim())}`, {
      method: 'DELETE',
      headers: { 'x-peer-token': peerToken },
    })
  } catch {
    // Best-effort release; server TTL cleans up if unreachable.
  }
}

export interface SignalingClientCallbacks {
  onMessage(message: ServerSignalMessage): void
  onSocketState(state: 'connecting' | 'open' | 'closed'): void
}

const MAX_RECONNECT_ATTEMPTS = 12
const MAX_RECONNECT_WINDOW_MS = reconnectGraceMs + 5_000
const TERMINAL_CLOSE_REASONS = new Set(['peer-left', 'expired', 'grace-timeout'])

export class SignalingClient {
  private readonly code: string
  private readonly token: string
  private readonly callbacks: SignalingClientCallbacks
  private socket: WebSocket | null = null
  private closedByUser = false
  private reconnectAttempt = 0
  private disconnectStartedAt: number | null = null
  private reconnectTimer: number | null = null
  private pingTimer: number | null = null
  private readonly handleOnline = () => {
    if (!this.closedByUser && (!this.socket || this.socket.readyState === WebSocket.CLOSED)) {
      this.reconnectAttempt = 0
      this.connectNow()
    }
  }
  private readonly handleVisibility = () => {
    if (document.visibilityState === 'visible') this.handleOnline()
  }

  constructor(code: string, token: string, callbacks: SignalingClientCallbacks) {
    this.code = code
    this.token = token
    this.callbacks = callbacks
  }

  start(): void {
    this.closedByUser = false
    window.addEventListener('online', this.handleOnline)
    document.addEventListener('visibilitychange', this.handleVisibility)
    this.connectNow()
  }

  send(message: ClientSignalMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  reconnectSoon(): void {
    if (this.closedByUser) return
    if (this.socket && this.socket.readyState === WebSocket.OPEN) return
    this.clearReconnectTimer()
    this.connectNow()
  }

  close(sendLeave = false): void {
    if (sendLeave) this.send({ type: 'leave' })
    this.closedByUser = true
    this.clearPingTimer()
    this.clearReconnectTimer()
    window.removeEventListener('online', this.handleOnline)
    document.removeEventListener('visibilitychange', this.handleVisibility)
    if (this.socket) {
      this.socket.close(1000, 'client-close')
      this.socket = null
    }
    this.callbacks.onSocketState('closed')
  }

  private buildWsUrl(): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${protocol}//${window.location.host}${apiPrefix}/rooms/${encodeURIComponent(this.code)}/ws`
  }

  private connectNow(): void {
    if (this.closedByUser) return
    this.clearReconnectTimer()
    this.clearPingTimer()
    this.callbacks.onSocketState('connecting')

    const ws = new WebSocket(this.buildWsUrl(), [WS_SUBPROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${this.token}`])
    this.socket = ws

    ws.onopen = () => {
      if (this.socket !== ws || this.closedByUser) return
      this.reconnectAttempt = 0
      this.disconnectStartedAt = null
      this.callbacks.onSocketState('open')
      this.startPingLoop(ws)
    }

    ws.onmessage = (event) => {
      if (this.socket !== ws || this.closedByUser) return
      if (typeof event.data !== 'string' || event.data === 'pong') return
      try {
        const message = JSON.parse(event.data) as ServerSignalMessage
        if (message.type === 'room-closed') {
          this.closedByUser = true
          this.clearPingTimer()
          this.clearReconnectTimer()
        }
        this.callbacks.onMessage(message)
      } catch {
        // Ignore malformed server payloads.
      }
    }

    ws.onerror = () => {
      // Handled by onclose retry loop.
    }

    ws.onclose = (event) => {
      if (this.socket !== ws) return
      this.socket = null
      this.clearPingTimer()
      this.callbacks.onSocketState('closed')
      if (this.closedByUser) return

      const reason = typeof event?.reason === 'string' ? event.reason : ''
      if (reason === 'replaced') {
        this.closedByUser = true
        this.clearReconnectTimer()
        this.callbacks.onMessage({
          type: 'error',
          error: 'REPLACED',
          message: '该会话已在另一窗口接管，当前连接已关闭。',
        })
        return
      }
      if (TERMINAL_CLOSE_REASONS.has(reason)) {
        this.closedByUser = true
        this.clearReconnectTimer()
        this.callbacks.onMessage({
          type: 'room-closed',
          reason: reason as 'peer-left' | 'expired' | 'grace-timeout',
        })
        return
      }
      this.scheduleReconnect()
    }
  }

  private startPingLoop(ws: WebSocket): void {
    this.clearPingTimer()
    this.pingTimer = window.setInterval(() => {
      if (this.socket === ws && ws.readyState === WebSocket.OPEN) {
        ws.send('ping')
      }
    }, 30_000)
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer()
    const now = Date.now()
    if (this.disconnectStartedAt === null) this.disconnectStartedAt = now
    if (
      this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS
      || now - this.disconnectStartedAt >= MAX_RECONNECT_WINDOW_MS
    ) {
      this.closedByUser = true
      this.callbacks.onMessage({ type: 'room-closed', reason: 'grace-timeout' })
      return
    }
    const delayMs = Math.min(8_000, 500 * (2 ** Math.min(this.reconnectAttempt, 4)))
    this.reconnectAttempt += 1
    this.reconnectTimer = window.setTimeout(() => this.connectNow(), delayMs)
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }
}
