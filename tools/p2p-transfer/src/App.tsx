import { useEffect, useMemo, useRef, useState } from 'react'
import { BrowserClipboard } from '../../../shared/browser-clipboard/browserClipboard.ts'
import { HomeOrb } from '../../../shared/home-orb/HomeOrb.tsx'
import { ComposerBar } from './components/ComposerBar.tsx'
import { LanIpHintBanner } from './components/LanIpHintBanner.tsx'
import { PairingPanel } from './components/PairingPanel.tsx'
import type { ActiveRoomView, PairingMode } from './components/PairingPanel.tsx'
import { QrScannerModal } from './components/QrScannerModal.tsx'
import { SessionStatusBar } from './components/SessionStatusBar.tsx'
import { TimelineFeed } from './components/TimelineFeed.tsx'
import { TransferController } from './transfer/transferController.ts'
import type { TimelineItem } from './transfer/transferController.ts'
import { COMPACT_SDP_PREFIX, inspectScannedPayload } from './webrtc/compactSdp.ts'
import { isWebRtcAvailable, PeerConnectionManager, WEBRTC_UNAVAILABLE_MESSAGE } from './webrtc/peerConnectionManager.ts'
import type { ConnectionPhase, FailureHint } from './webrtc/peerConnectionManager.ts'
import { cancelRoom, createRoom, joinRoom, SignalingRequestError } from './webrtc/signalingClient.ts'

const clipboard = new BrowserClipboard()

function readInitialJoinCode(): string {
  if (typeof window === 'undefined') return ''
  const raw = new URLSearchParams(window.location.search).get('code') ?? ''
  return /^\d{6}$/.test(raw) ? raw : ''
}

function readInitialManualOffer(): string {
  if (typeof window === 'undefined') return ''
  const hashRaw = new URLSearchParams(window.location.hash.replace(/^#/, '')).get('manualOffer')?.trim() ?? ''
  if (hashRaw.startsWith(COMPACT_SDP_PREFIX)) return hashRaw
  const searchRaw = new URLSearchParams(window.location.search).get('manualOffer')?.trim() ?? ''
  return searchRaw.startsWith(COMPACT_SDP_PREFIX) ? searchRaw : ''
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function buildShareUrl(code: string): string {
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = ''
  url.searchParams.set('code', code)
  return url.toString()
}

function buildManualOfferUrl(token: string): string {
  if (!token.startsWith(COMPACT_SDP_PREFIX) || typeof window === 'undefined') return ''
  if (isLoopbackHost(window.location.hostname)) return ''
  const url = new URL(window.location.href)
  url.search = ''
  url.hash = `manualOffer=${encodeURIComponent(token)}`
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
  const initialJoinCode = useMemo(() => readInitialJoinCode(), [])
  const [mode, setMode] = useState<PairingMode>(() => initialManualOffer ? 'manual' : 'online')
  const [linkJoinCode, setLinkJoinCode] = useState(initialJoinCode)
  const [phase, setPhase] = useState<ConnectionPhase>(initialPhase)
  const [phaseDetail, setPhaseDetail] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [failureHint, setFailureHint] = useState<FailureHint | null>(null)
  const [activeRoom, setActiveRoom] = useState<ActiveRoomView | null>(null)
  const [sessionRoomCode, setSessionRoomCode] = useState<string | null>(null)
  const [hasConnectedInSession, setHasConnectedInSession] = useState(initialPhase === 'connected')
  const [rttMs, setRttMs] = useState<number | null>(null)
  const [safetyCode, setSafetyCode] = useState<string | null>(initialSafetyCode)
  const [items, setItems] = useState<TimelineItem[]>(initialItems)
  const [manualOffer, setManualOffer] = useState('')
  const [manualAnswer, setManualAnswer] = useState('')
  const [scanPrompt, setScanPrompt] = useState<'any' | 'answer' | null>(null)
  const [dragActive, setDragActive] = useState(false)

  const peerRef = useRef<PeerConnectionManager | null>(null)
  const transferRef = useRef<TransferController | null>(null)
  const roomCredsRef = useRef<{ code: string; peerToken: string } | null>(null)
  const hasConnectedRef = useRef(initialPhase === 'connected')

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
      onPhase: (nextPhase, detail, hint) => {
        setPhase(nextPhase)
        setPhaseDetail(detail ?? '')
        if (nextPhase === 'closed') {
          roomCredsRef.current = null
          hasConnectedRef.current = false
          setActiveRoom(null)
          setSessionRoomCode(null)
          setHasConnectedInSession(false)
          setRttMs(null)
          setSafetyCode(null)
          setFailureHint(null)
          if (detail) setError(detail)
        } else if (nextPhase === 'connected') {
          hasConnectedRef.current = true
          setError('')
          setFailureHint(null)
          setActiveRoom(null)
          setLinkJoinCode('')
          setHasConnectedInSession(true)
        } else if (nextPhase === 'waiting-peer' || nextPhase === 'connecting') {
          setFailureHint(null)
        } else if (nextPhase === 'failed') {
          setFailureHint(hint ?? null)
          if (detail) setError(detail)
          if (!hasConnectedRef.current) {
            setActiveRoom(null)
            setLinkJoinCode('')
          }
        }
      },
      onChannelOpen: (isReconnect) => controller.handleChannelOpen(isReconnect),
      onChannelClose: () => controller.handleChannelClose(),
      onChannelMessage: (data) => controller.handleMessage(data),
      onSafetyCode: (code) => setSafetyCode(code),
      onRtt: (nextRtt) => setRttMs(nextRtt),
      onPeerOnline: (online) => {
        if (online) setNotice('对方已进入配对，正在建立直连…')
      },
    })

    transferRef.current = controller
    peerRef.current = manager

    if (typeof window !== 'undefined' && (window.location.search.includes('manualOffer=') || window.location.search.includes('code=') || window.location.hash.includes('manualOffer='))) {
      const cleanUrl = new URL(window.location.href)
      cleanUrl.searchParams.delete('manualOffer')
      cleanUrl.searchParams.delete('code')
      if (cleanUrl.hash) {
        const hashParams = new URLSearchParams(cleanUrl.hash.replace(/^#/, ''))
        if (hashParams.has('manualOffer')) {
          hashParams.delete('manualOffer')
          const nextHash = hashParams.toString()
          cleanUrl.hash = nextHash ? `#${nextHash}` : ''
        }
      }
      window.history.replaceState({}, '', `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`)
    }

    let cancelled = false
    if (initialManualOffer && isWebRtcAvailable()) {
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
            setError(failure instanceof Error ? failure.message : '无法解析该邀请二维码。')
          }
        })
        .finally(() => {
          if (!cancelled && peerRef.current === manager) {
            setBusy(false)
          }
        })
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
      setError(`复制${label}失败，请重试。`)
    }
  }

  function releasePendingRoom() {
    const creds = roomCredsRef.current
    roomCredsRef.current = null
    if (creds && !hasConnectedRef.current) {
      void cancelRoom(creds.code, creds.peerToken)
    }
  }

  async function handleCreateRoom() {
    if (!isWebRtcAvailable()) {
      setError(WEBRTC_UNAVAILABLE_MESSAGE)
      return
    }
    releasePendingRoom()
    peerRef.current?.disconnect()
    setBusy(true)
    setError('')
    setFailureHint(null)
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
    if (!isWebRtcAvailable()) {
      setError(WEBRTC_UNAVAILABLE_MESSAGE)
      return
    }
    releasePendingRoom()
    peerRef.current?.disconnect()
    setBusy(true)
    setError('')
    setFailureHint(null)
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

  function handleResetOnline() {
    releasePendingRoom()
    peerRef.current?.disconnect()
    setActiveRoom(null)
    setSessionRoomCode(null)
    setLinkJoinCode('')
    setPhase('idle')
    setPhaseDetail('')
    setError('')
    setFailureHint(null)
    setNotice('')
  }

  function handleRoomExpired() {
    releasePendingRoom()
    peerRef.current?.disconnect()
    setActiveRoom(null)
    setSessionRoomCode(null)
    setPhase('idle')
    setPhaseDetail('')
    setFailureHint(null)
    setNotice('')
    setError('配对码已过期，请重新生成。')
  }

  function handleDisconnect() {
    releasePendingRoom()
    peerRef.current?.disconnect()
    transferRef.current?.dispose()
    hasConnectedRef.current = false
    setHasConnectedInSession(false)
    setLinkJoinCode('')
    setItems([])
    setManualOffer('')
    setManualAnswer('')
    setScanPrompt(null)
    setFailureHint(null)
    setNotice('已断开连接。')
  }

  function handleResetManual() {
    releasePendingRoom()
    peerRef.current?.disconnect()
    setManualOffer('')
    setManualAnswer('')
    setPhase('idle')
    setPhaseDetail('')
    setError('')
    setFailureHint(null)
    setNotice('')
  }

  async function handleCreateManualOffer() {
    releasePendingRoom()
    setBusy(true)
    setError('')
    setFailureHint(null)
    setNotice('')
    setManualAnswer('')
    try {
      const offer = await peerRef.current?.createManualOffer()
      if (offer) setManualOffer(offer)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '生成邀请二维码失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function handleAcceptManualOffer(rawOffer: string) {
    releasePendingRoom()
    setBusy(true)
    setError('')
    setFailureHint(null)
    setNotice('')
    setManualOffer('')
    try {
      const answer = await peerRef.current?.acceptManualOffer(rawOffer)
      if (answer) setManualAnswer(answer)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法解析该邀请二维码。')
    } finally {
      setBusy(false)
    }
  }

  async function handleApplyManualAnswer(rawAnswer: string) {
    setBusy(true)
    setError('')
    setFailureHint(null)
    setNotice('')
    try {
      await peerRef.current?.applyManualAnswer(rawAnswer)
      setNotice('正在建立直连…')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法解析该回执二维码。')
    } finally {
      setBusy(false)
    }
  }

  function handleSmartPayload(raw: string) {
    const parsed = inspectScannedPayload(raw)
    if (parsed.kind === 'online-code') {
      setManualOffer('')
      setManualAnswer('')
      setMode('online')
      void handleJoinRoom(parsed.code)
      return
    }
    if (parsed.kind === 'offline-offer') {
      setActiveRoom(null)
      setSessionRoomCode(null)
      setLinkJoinCode('')
      setMode('manual')
      void handleAcceptManualOffer(parsed.raw)
      return
    }
    if (parsed.kind === 'offline-answer') {
      if (manualOffer) {
        void handleApplyManualAnswer(parsed.raw)
      } else {
        setError('这是一张回执二维码。请先在当前设备点击“发起离线连接”，或让对方扫描你的二维码。')
      }
      return
    }
    setError('未能识别该二维码或口令，请确认扫描的是本工具生成的配对二维码。')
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
          <p className="mt-2.5 text-body text-muted">设备间加密直连互传消息与文件，数据不经过服务器。</p>
        </div>
      </header>

      <div className="min-h-control pt-1 pb-2.5 text-center text-value" aria-live="polite">
        {error ? (
          <p className="text-danger" role="alert">{error}</p>
        ) : (
          <p className="text-primary empty:hidden" role="status">{notice}</p>
        )}
      </div>

      {!inSession && failureHint === 'grant-camera-for-lan-ip' && (
        <LanIpHintBanner
          onGranted={(message) => {
            setFailureHint(null)
            setError('')
            setPhase('idle')
            setPhaseDetail('')
            setActiveRoom(null)
            setManualOffer('')
            setManualAnswer('')
            setNotice(message)
          }}
          onError={(message) => setError(message)}
        />
      )}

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
              releasePendingRoom()
              peerRef.current?.disconnect()
              setActiveRoom(null)
              setSessionRoomCode(null)
              setLinkJoinCode('')
              setManualOffer('')
              setManualAnswer('')
              setScanPrompt(null)
              setPhase('idle')
              setPhaseDetail('')
            }
            setMode(nextMode)
            setError('')
            setFailureHint(null)
            setNotice('')
          }}
          activeRoom={activeRoom}
          onlineStatus={phase === 'failed' ? 'failed' : phase === 'connecting' ? 'connecting' : phase === 'waiting-peer' ? 'waiting' : 'idle'}
          sessionRoomCode={sessionRoomCode}
          linkJoinCode={linkJoinCode}
          onClearLinkJoinCode={() => setLinkJoinCode('')}
          busy={busy}
          waitingMessage={phase === 'waiting-peer' ? '等待扫描或输入配对码…' : phase === 'connecting' ? '正在建立直连…' : ''}
          onCreateRoom={() => { void handleCreateRoom() }}
          onCancelRoom={handleDisconnect}
          onRoomExpired={handleRoomExpired}
          onResetOnline={handleResetOnline}
          onJoinRoom={(code) => { void handleJoinRoom(code) }}
          onCopyText={(text, label) => { void handleCopy(text, label) }}
          manualOffer={manualOffer}
          manualOfferShareUrl={buildManualOfferUrl(manualOffer)}
          manualAnswer={manualAnswer}
          manualStatus={phase === 'failed' ? 'failed' : phase === 'connecting' ? 'connecting' : 'idle'}
          onCreateManualOffer={() => { void handleCreateManualOffer() }}
          onOpenScanner={(prompt) => {
            setError('')
            setScanPrompt(prompt)
          }}
          onSmartPayload={handleSmartPayload}
          onResetManual={handleResetManual}
        />
      )}

      {scanPrompt && !inSession && (
        <QrScannerModal
          title={scanPrompt === 'answer' ? '扫回执二维码' : '扫一扫连接'}
          hint={scanPrompt === 'answer'
            ? '对准对方屏幕上的回执二维码，识别后自动建立连接。'
            : '对准对方屏幕上的配对二维码，识别后自动处理下一步。'}
          onClose={() => setScanPrompt(null)}
          onScan={(value) => {
            setScanPrompt(null)
            handleSmartPayload(value)
          }}
        />
      )}

      <footer className="mt-panel flex flex-wrap justify-between gap-2.5 text-ui text-muted">
        <span>消息与文件端到端加密直连，不经服务器存储或转发。</span>
        <span>单文件上限 256 MB · 接收确认后开始传输。</span>
      </footer>
    </main>
  )
}
