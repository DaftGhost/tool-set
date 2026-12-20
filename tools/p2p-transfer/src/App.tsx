import { useEffect, useMemo, useRef, useState } from 'react'
import { BrowserClipboard } from '../../../shared/browser-clipboard/browserClipboard.ts'
import { HomeOrb } from '../../../shared/home-orb/HomeOrb.tsx'
import { ComposerBar } from './components/ComposerBar.tsx'
import { PairingPanel } from './components/PairingPanel.tsx'
import type { ActiveRoomView, PairingMode } from './components/PairingPanel.tsx'
import { SessionStatusBar } from './components/SessionStatusBar.tsx'
import { TimelineFeed } from './components/TimelineFeed.tsx'
import { TransferController } from './transfer/transferController.ts'
import type { TimelineItem } from './transfer/transferController.ts'
import { COMPACT_SDP_PREFIX } from './webrtc/compactSdp.ts'
import { PeerConnectionManager } from './webrtc/peerConnectionManager.ts'
import type { ConnectionPhase } from './webrtc/peerConnectionManager.ts'
import { cancelRoom, createRoom, joinRoom, SignalingRequestError } from './webrtc/signalingClient.ts'

const clipboard = new BrowserClipboard()

function readInitialJoinCode(): string {
  if (typeof window === 'undefined') return ''
  const raw = new URLSearchParams(window.location.search).get('code') ?? ''
  return /^\d{6}$/.test(raw) ? raw : ''
}

function readInitialManualOffer(): string {
  if (typeof window === 'undefined') return ''
  const raw = new URLSearchParams(window.location.search).get('manualOffer')?.trim() ?? ''
  return raw.startsWith(COMPACT_SDP_PREFIX) ? raw : ''
}

function buildShareUrl(code: string): string {
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = ''
  url.searchParams.set('code', code)
  return url.toString()
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function buildManualOfferUrl(token: string): string {
  if (!token.startsWith(COMPACT_SDP_PREFIX) || typeof window === 'undefined') return ''
  if (isLoopbackHost(window.location.hostname)) return ''
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = ''
  url.searchParams.set('manualOffer', token)
  return url.toString()
}

export interface P2pTransferAppProps {
  copyText?: (text: string) => Promise<void>
  initialPhase?: ConnectionPhase
  initialItems?: TimelineItem[]
  initialSafetyCode?: string | null
}

export function P2pTransferApp({
  copyText = (text) => clipboard.copy(text),
  initialPhase = 'idle',
  initialItems = [],
  initialSafetyCode = null,
}: P2pTransferAppProps) {
  const initialManualOffer = useMemo(() => readInitialManualOffer(), [])
  const [mode, setMode] = useState<PairingMode>(() => initialManualOffer ? 'manual' : 'online')
  const [phase, setPhase] = useState<ConnectionPhase>(initialPhase)
  const [phaseDetail, setPhaseDetail] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [activeRoom, setActiveRoom] = useState<ActiveRoomView | null>(null)
  const [sessionRoomCode, setSessionRoomCode] = useState<string | null>(null)
  const [hasConnectedInSession, setHasConnectedInSession] = useState(initialPhase === 'connected')
  const [rttMs, setRttMs] = useState<number | null>(null)
  const [safetyCode, setSafetyCode] = useState<string | null>(initialSafetyCode)
  const [items, setItems] = useState<TimelineItem[]>(initialItems)
  const [manualOffer, setManualOffer] = useState('')
  const [manualAnswer, setManualAnswer] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const initialJoinCode = useMemo(() => readInitialJoinCode(), [])

  const peerRef = useRef<PeerConnectionManager | null>(null)
  const transferRef = useRef<TransferController | null>(null)
  const roomCredsRef = useRef<{ code: string; peerToken: string } | null>(null)

  useEffect(() => {
    const controller = new TransferController(
      {
        sendText: (text) => peerRef.current?.sendRaw(text) ?? false,
        sendBinary: (buffer) => peerRef.current?.sendRaw(buffer) ?? false,
        getBufferedAmount: () => peerRef.current?.getDataChannel()?.bufferedAmount ?? 0,
        waitForBufferedLow: (threshold) => new Promise((resolve) => {
          const channel = peerRef.current?.getDataChannel()
          if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= threshold) {
            resolve()
            return
          }
          channel.bufferedAmountLowThreshold = threshold
          const finish = () => {
            channel.removeEventListener('bufferedamountlow', finish)
            channel.removeEventListener('close', finish)
            channel.removeEventListener('error', finish)
            resolve()
          }
          channel.addEventListener('bufferedamountlow', finish)
          channel.addEventListener('close', finish)
          channel.addEventListener('error', finish)
        }),
        onPong: (sentTs) => peerRef.current?.notifyPong(sentTs),
      },
      (nextItems) => setItems(nextItems),
      (message) => setError(message),
    )

    const manager = new PeerConnectionManager({
      onPhase: (nextPhase, detail) => {
        setPhase(nextPhase)
        setPhaseDetail(detail ?? '')
        if (nextPhase === 'closed') {
          roomCredsRef.current = null
          setActiveRoom(null)
          setSessionRoomCode(null)
          setHasConnectedInSession(false)
          setRttMs(null)
          setSafetyCode(null)
        } else if (nextPhase === 'connected') {
          setError('')
          setActiveRoom(null)
          setHasConnectedInSession(true)
        } else if (nextPhase === 'failed' && detail) {
          setError(detail)
        }
      },
      onChannelOpen: (isReconnect) => controller.handleChannelOpen(isReconnect),
      onChannelClose: () => controller.handleChannelClose(),
      onChannelMessage: (data) => controller.handleMessage(data),
      onSafetyCode: (code) => setSafetyCode(code),
      onRtt: (nextRtt) => setRttMs(nextRtt),
      onPeerOnline: (online) => {
        if (online) setNotice('对方已进入配对通道，正在建立加密直连…')
      },
    })

    transferRef.current = controller
    peerRef.current = manager

    let cancelled = false
    if (initialManualOffer) {
      if (window.location.search.includes('manualOffer=')) {
        const cleanUrl = new URL(window.location.href)
        cleanUrl.searchParams.delete('manualOffer')
        window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`)
      }
      if (typeof RTCPeerConnection !== 'undefined') {
        setBusy(true)
        setError('')
        void manager.acceptManualOffer(initialManualOffer)
          .then((answer) => {
            if (!cancelled && peerRef.current === manager && answer) {
              setManualAnswer(answer)
            }
          })
          .catch((failure: unknown) => {
            if (!cancelled && peerRef.current === manager) {
              setError(failure instanceof Error ? failure.message : '解析邀请码失败。')
            }
          })
          .finally(() => {
            if (!cancelled && peerRef.current === manager) {
              setBusy(false)
            }
          })
      }
    }

    return () => {
      cancelled = true
      manager.disconnect()
      controller.dispose()
      peerRef.current = null
      transferRef.current = null
    }
  }, [initialManualOffer])

  async function handleCopy(text: string, label: string) {
    setError('')
    try {
      await copyText(text)
      setNotice(`已复制${label}。`)
    } catch {
      setError(`复制${label}失败，请手动选中复制。`)
    }
  }

  async function handleCreateRoom() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const created = await createRoom()
      roomCredsRef.current = { code: created.code, peerToken: created.peerToken }
      setActiveRoom({
        code: created.code,
        shareUrl: buildShareUrl(created.code),
        expiresAt: created.expiresAt,
      })
      setSessionRoomCode(created.code)
      await peerRef.current?.startOnline(created.code, created.slot, created.peerToken, false)
    } catch (failure) {
      setError(failure instanceof SignalingRequestError ? failure.message : '创建配对失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function handleJoinRoom(code: string) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const joined = await joinRoom(code)
      roomCredsRef.current = { code: joined.code, peerToken: joined.peerToken }
      setSessionRoomCode(joined.code)
      await peerRef.current?.startOnline(joined.code, joined.slot, joined.peerToken, true)
    } catch (failure) {
      setError(failure instanceof SignalingRequestError ? failure.message : '加入配对失败，请检查配对码。')
    } finally {
      setBusy(false)
    }
  }

  function handleDisconnect() {
    const creds = roomCredsRef.current
    roomCredsRef.current = null
    peerRef.current?.disconnect()
    if (creds && !hasConnectedInSession) {
      void cancelRoom(creds.code, creds.peerToken)
    }
    transferRef.current?.dispose()
    setHasConnectedInSession(false)
    setItems([])
    setManualOffer('')
    setManualAnswer('')
    setNotice('已断开连接并清理本地临时文件缓存。')
  }

  async function handleCreateManualOffer() {
    setBusy(true)
    setError('')
    try {
      const offer = await peerRef.current?.createManualOffer()
      if (offer) setManualOffer(offer)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '生成邀请文本失败。')
    } finally {
      setBusy(false)
    }
  }

  async function handleAcceptManualOffer(rawOffer: string) {
    setBusy(true)
    setError('')
    try {
      const answer = await peerRef.current?.acceptManualOffer(rawOffer)
      if (answer) setManualAnswer(answer)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '解析邀请文本失败。')
    } finally {
      setBusy(false)
    }
  }

  async function handleApplyManualAnswer(rawAnswer: string) {
    setBusy(true)
    setError('')
    try {
      await peerRef.current?.applyManualAnswer(rawAnswer)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '应用应答文本失败。')
    } finally {
      setBusy(false)
    }
  }

  function handleSendFiles(files: File[]) {
    for (const file of files) {
      transferRef.current?.queueFile(file)
    }
  }

  const inSession = hasConnectedInSession || items.length > 0

  return (
    <main className="mx-auto w-full max-w-page px-gutter pt-gutter pb-panel max-phone:px-gutter-phone max-phone:pt-5 max-phone:pb-5">
      <HomeOrb />
      <header className="mb-2 flex items-end justify-between gap-panel max-stack:flex-col max-stack:items-start max-stack:gap-3">
        <div className="home-orb-offset">
          <h1 className="text-display text-ink max-phone:text-display-phone">点对点传输</h1>
          <p className="mt-2.5 text-body text-muted">两台设备通过轻量配对建立加密直连，实时互传消息与文件，数据不经服务器。</p>
        </div>
      </header>

      <div className="min-h-control pt-1 pb-2.5 text-value" aria-live="polite">
        {error ? (
          <p className="text-danger" role="alert">{error}</p>
        ) : (
          <p className="text-primary empty:hidden" role="status">{notice}</p>
        )}
      </div>

      {inSession ? (
        <div
          className={`grid gap-3.5 rounded-panel transition-colors ${dragActive ? 'drop-active p-2' : ''}`}
          onDragOver={(event) => {
            event.preventDefault()
            setDragActive(true)
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragActive(false)
            const files = Array.from(event.dataTransfer.files)
            if (files.length > 0) handleSendFiles(files)
          }}
        >
          <SessionStatusBar
            phase={phase}
            phaseDetail={phaseDetail}
            rttMs={rttMs}
            safetyCode={safetyCode}
            roomCode={sessionRoomCode}
            onRetry={() => peerRef.current?.retryConnection()}
            onDisconnect={handleDisconnect}
          />
          <TimelineFeed
            items={items}
            onCopyText={(text, label) => { void handleCopy(text, label) }}
            onAcceptFile={(fileId) => transferRef.current?.acceptFile(fileId)}
            onRejectFile={(fileId) => transferRef.current?.rejectFile(fileId)}
            onCancelFile={(fileId) => transferRef.current?.cancelFile(fileId)}
          />
          <ComposerBar
            disabled={phase !== 'connected'}
            onSendChat={(text) => transferRef.current?.sendChat(text)}
            onSendFiles={handleSendFiles}
          />
        </div>
      ) : (
        <PairingPanel
          mode={mode}
          onModeChange={(nextMode) => {
            if (!hasConnectedInSession && nextMode !== mode) {
              const creds = roomCredsRef.current
              roomCredsRef.current = null
              peerRef.current?.disconnect()
              if (creds) void cancelRoom(creds.code, creds.peerToken)
              setActiveRoom(null)
              setSessionRoomCode(null)
              setManualOffer('')
              setManualAnswer('')
              setPhase('idle')
              setPhaseDetail('')
            }
            setMode(nextMode)
            setError('')
            setNotice('')
          }}
          activeRoom={activeRoom}
          initialJoinCode={initialJoinCode}
          busy={busy}
          waitingMessage={phase === 'waiting-peer' ? '等待对方加入…' : phase === 'connecting' ? '正在握手建立直连…' : ''}
          onCreateRoom={() => { void handleCreateRoom() }}
          onCancelRoom={handleDisconnect}
          onJoinRoom={(code) => { void handleJoinRoom(code) }}
          onCopyText={(text, label) => { void handleCopy(text, label) }}
          manualOffer={manualOffer}
          manualOfferShareUrl={buildManualOfferUrl(manualOffer)}
          manualAnswer={manualAnswer}
          initialManualOffer={initialManualOffer}
          onCreateManualOffer={() => { void handleCreateManualOffer() }}
          onAcceptManualOffer={(raw) => { void handleAcceptManualOffer(raw) }}
          onApplyManualAnswer={(raw) => { void handleApplyManualAnswer(raw) }}
        />
      )}

      <footer className="mt-panel flex flex-wrap justify-between gap-2.5 text-ui text-muted">
        <span>消息与文件通过 WebRTC DTLS 端到端加密直连传输，服务器仅转发配对信令。</span>
        <span>单文件上限 256 MB · 接收方确认后才开始传输。</span>
      </footer>
    </main>
  )
}
