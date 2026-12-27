import { useCallback, useEffect, useRef, useState } from 'react'
import { API_PREFIX, WS_AUTH_PROTOCOL_PREFIX, WS_WEB_SUBPROTOCOL } from '../../shared/constants.ts'
import type { RoomSnapshot, ServerToWebMessage } from '../../shared/protocol.ts'
import { loadOrGenerateNickname, saveCustomNickname } from '../utils/deviceName.ts'

export interface ActiveSessionMeta {
  roomId: string
  memberId: string
  displayName: string
  webToken: string
  cliCommand: string
  maxMembers: number
  expiresAt: number
}

export interface UseRoomSessionResult {
  session: ActiveSessionMeta | null
  snapshot: RoomSnapshot | null
  connectionState: 'idle' | 'connecting' | 'connected' | 'closed'
  error: string | null
  closedReason: string | null
  createRoom: (displayName?: string) => Promise<void>
  joinRoom: (roomId: string, displayName?: string) => Promise<void>
  renameSelf: (displayName: string) => Promise<string | null>
  leaveRoom: () => Promise<void>
  closeRoom: () => Promise<void>
  triggerRetest: (targetMemberId?: string) => Promise<void>
  clearError: () => void
}

function buildWsUrl(roomId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}${API_PREFIX}/rooms/${encodeURIComponent(roomId)}/ws/web`
}

export function applyServerMessage(prev: RoomSnapshot | null, message: ServerToWebMessage): RoomSnapshot | null {
  if (message.type === 'room_snapshot') return message.snapshot
  if (!prev) return prev

  if (message.type === 'member_joined') {
    if (prev.members.some((m) => m.memberId === message.member.memberId)) return prev
    return { ...prev, members: [...prev.members, message.member] }
  }
  if (message.type === 'member_left') {
    return {
      ...prev,
      members: prev.members.filter((m) => m.memberId !== message.memberId),
      pairs: prev.pairs.filter((p) => p.memberA !== message.memberId && p.memberB !== message.memberId),
    }
  }
  if (message.type === 'member_renamed') {
    return {
      ...prev,
      members: prev.members.map((m) => (m.memberId === message.memberId ? { ...m, displayName: message.displayName } : m)),
    }
  }
  if (message.type === 'member_cli_status') {
    return {
      ...prev,
      members: prev.members.map((m) => (
        m.memberId === message.memberId
          ? { ...m, cliConnected: message.cliConnected, lastCliSeenAt: message.lastCliSeenAt, deviceName: message.deviceName ?? m.deviceName }
          : m
      )),
    }
  }
  if (message.type === 'path_updated') {
    const exists = prev.pairs.some((p) => p.pairKey === message.pairKey)
    if (!exists) {
      return {
        ...prev,
        pairs: [...prev.pairs, { pairKey: message.pairKey, memberA: message.path.memberA, memberB: message.path.memberB, paths: [message.path] }],
      }
    }
    return {
      ...prev,
      pairs: prev.pairs.map((pair) => {
        if (pair.pairKey !== message.pairKey) return pair
        const found = pair.paths.some((p) => p.pathKey === message.path.pathKey)
        const paths = found
          ? pair.paths.map((p) => (p.pathKey === message.path.pathKey ? message.path : p))
          : [...pair.paths, message.path]
        return { ...pair, paths }
      }),
    }
  }
  if (message.type === 'pair_reset') {
    return {
      ...prev,
      pairs: prev.pairs.map((pair) => (pair.pairKey === message.pairKey ? { ...pair, paths: message.paths } : pair)),
    }
  }
  return prev
}

export function useRoomSession(): UseRoomSessionResult {
  const [session, setSession] = useState<ActiveSessionMeta | null>(null)
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null)
  const [connectionState, setConnectionState] = useState<'idle' | 'connecting' | 'connected' | 'closed'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [closedReason, setClosedReason] = useState<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)

  const closeSocket = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close(1000, 'client-exit')
      wsRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!session) return
    let disposed = false
    let closedByServer = false
    let retryCount = 0
    let reconnectTimer: number | null = null

    const connect = () => {
      if (disposed || closedByServer) return
      setConnectionState('connecting')
      const socket = new WebSocket(buildWsUrl(session.roomId), [
        WS_WEB_SUBPROTOCOL,
        `${WS_AUTH_PROTOCOL_PREFIX}${session.webToken}`,
      ])
      wsRef.current = socket

      socket.addEventListener('open', () => {
        retryCount = 0
        setConnectionState('connected')
      })
      socket.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return
        try {
          const msg = JSON.parse(event.data) as ServerToWebMessage
          if (msg.type === 'room_closed') {
            closedByServer = true
            setClosedReason(msg.reason === 'idle-timeout' ? '房间已过期。' : '房间已关闭。')
            setConnectionState('closed')
            return
          }
          if (msg.type === 'member_renamed' && msg.memberId === session.memberId) {
            setSession((prev) => (prev ? { ...prev, displayName: msg.displayName } : prev))
          }
          setSnapshot((prev) => applyServerMessage(prev, msg))
        } catch {
          // Ignore malformed server events.
        }
      })
      socket.addEventListener('close', () => {
        if (disposed || closedByServer) return
        setConnectionState('idle')
        if (retryCount < 5) {
          const delayMs = Math.min(8000, 500 * 2 ** retryCount)
          retryCount += 1
          reconnectTimer = window.setTimeout(connect, delayMs)
        }
      })
    }

    connect()
    return () => {
      disposed = true
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
      wsRef.current?.close(1000, 'effect-cleanup')
      wsRef.current = null
    }
  }, [session])

  const createRoom = useCallback(async (rawDisplayName?: string) => {
    setError(null)
    setClosedReason(null)
    const displayName = (rawDisplayName && rawDisplayName.trim() !== '')
      ? rawDisplayName.trim().slice(0, 24)
      : loadOrGenerateNickname().nickname
    try {
      const response = await fetch(`${API_PREFIX}/rooms`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName }),
      })
      const payload = await response.json().catch(() => ({})) as Partial<ActiveSessionMeta> & { message?: string }
      if (!response.ok || !payload.roomId || !payload.webToken) {
        setError(payload.message ?? '创建房间失败。')
        return
      }
      setSession(payload as ActiveSessionMeta)
    } catch {
      setError('网络请求失败，请检查连接后重试。')
    }
  }, [])

  const joinRoom = useCallback(async (roomId: string, rawDisplayName?: string) => {
    setError(null)
    setClosedReason(null)
    const cleanId = roomId.trim()
    if (!cleanId) {
      setError('请输入房间 ID。')
      return
    }
    const displayName = (rawDisplayName && rawDisplayName.trim() !== '')
      ? rawDisplayName.trim().slice(0, 24)
      : loadOrGenerateNickname().nickname
    try {
      const response = await fetch(`${API_PREFIX}/rooms/${encodeURIComponent(cleanId)}/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName }),
      })
      const payload = await response.json().catch(() => ({})) as Partial<ActiveSessionMeta> & { message?: string }
      if (!response.ok || !payload.roomId || !payload.webToken) {
        setError(payload.message ?? '加入房间失败。')
        return
      }
      setSession(payload as ActiveSessionMeta)
    } catch {
      setError('网络请求失败，请检查连接后重试。')
    }
  }, [])

  const renameSelf = useCallback(async (displayName: string): Promise<string | null> => {
    if (!session) return '未加入房间。'
    const trimmed = displayName.trim()
    if (!trimmed) return '昵称不能为空。'
    try {
      const response = await fetch(`${API_PREFIX}/rooms/${encodeURIComponent(session.roomId)}/member`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${session.webToken}` },
        body: JSON.stringify({ displayName: trimmed }),
      })
      const payload = await response.json().catch(() => ({})) as { displayName?: string; message?: string }
      if (!response.ok || !payload.displayName) {
        return payload.message ?? '修改昵称失败。'
      }
      setSession((prev) => (prev ? { ...prev, displayName: payload.displayName! } : prev))
      saveCustomNickname(payload.displayName)
      return null
    } catch {
      return '网络请求失败，请重试。'
    }
  }, [session])

  const leaveRoom = useCallback(async () => {
    if (!session) return
    await fetch(`${API_PREFIX}/rooms/${encodeURIComponent(session.roomId)}/leave`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.webToken}` },
    }).catch(() => undefined)
    closeSocket()
    setSession(null)
    setSnapshot(null)
    setConnectionState('idle')
  }, [closeSocket, session])

  const closeRoom = useCallback(async () => {
    if (!session) return
    try {
      const response = await fetch(`${API_PREFIX}/rooms/${encodeURIComponent(session.roomId)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${session.webToken}` },
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { message?: string }
        setError(payload.message ?? '关闭房间失败。')
        return
      }
      closeSocket()
      setSession(null)
      setSnapshot(null)
      setConnectionState('idle')
    } catch {
      setError('网络请求失败，关闭房间未完成。')
    }
  }, [closeSocket, session])

  const triggerRetest = useCallback(async (targetMemberId?: string) => {
    if (!session) return
    setError(null)
    try {
      const response = await fetch(`${API_PREFIX}/rooms/${encodeURIComponent(session.roomId)}/retest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${session.webToken}` },
        body: JSON.stringify(targetMemberId ? { targetMemberId } : {}),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { message?: string }
        setError(payload.message ?? '触发重测失败。')
      }
    } catch {
      setError('网络请求失败，触发重测未完成。')
    }
  }, [session])

  return {
    session,
    snapshot,
    connectionState,
    error,
    closedReason,
    createRoom,
    joinRoom,
    renameSelf,
    leaveRoom,
    closeRoom,
    triggerRetest,
    clearError: () => setError(null),
  }
}
