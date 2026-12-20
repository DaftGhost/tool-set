// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PairingPanel } from './PairingPanel.tsx'
import type { ActiveRoomView } from './PairingPanel.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderOnlinePanel(overrides: {
  activeRoom?: ActiveRoomView | null
  onlineStatus?: 'idle' | 'waiting' | 'connecting' | 'failed'
  sessionRoomCode?: string | null
  onCreateRoom?: () => void
  onCancelRoom?: () => void
  onRoomExpired?: () => void
  onResetOnline?: () => void
} = {}) {
  return render(
    <PairingPanel
      mode="online"
      onModeChange={() => {}}
      activeRoom={overrides.activeRoom ?? null}
      onlineStatus={overrides.onlineStatus ?? 'idle'}
      sessionRoomCode={overrides.sessionRoomCode ?? null}
      linkJoinCode=""
      onClearLinkJoinCode={() => {}}
      busy={false}
      waitingMessage=""
      onCreateRoom={overrides.onCreateRoom ?? (() => {})}
      onCancelRoom={overrides.onCancelRoom ?? (() => {})}
      onRoomExpired={overrides.onRoomExpired ?? (() => {})}
      onResetOnline={overrides.onResetOnline ?? (() => {})}
      onJoinRoom={() => {}}
      onCopyText={() => {}}
      manualOffer=""
      manualOfferShareUrl=""
      manualAnswer=""
      manualStatus="idle"
      onCreateManualOffer={() => {}}
      onOpenScanner={() => {}}
      onSmartPayload={() => {}}
      onResetManual={() => {}}
    />,
  )
}

describe('PairingPanel online states', () => {
  it('hides QR and countdown while connecting after peer joins', async () => {
    const onCancelRoom = vi.fn()
    renderOnlinePanel({
      activeRoom: {
        code: '925516',
        shareUrl: 'https://example.com/?code=925516',
        expiresAt: Date.now() - 5_000,
      },
      onlineStatus: 'connecting',
      sessionRoomCode: '925516',
      onCancelRoom,
    })

    expect(screen.getByRole('heading', { name: '正在建立直连…' })).toBeInTheDocument()
    expect(screen.getByText(/925 516/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '等待对方加入' })).not.toBeInTheDocument()
    expect(screen.queryByText(/剩余有效期/)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '取消连接' }))
    expect(onCancelRoom).toHaveBeenCalledTimes(1)
  })

  it('shows failure card with retry and reset actions instead of stale waiting QR', async () => {
    const onCreateRoom = vi.fn()
    const onResetOnline = vi.fn()
    renderOnlinePanel({
      activeRoom: {
        code: '925516',
        shareUrl: 'https://example.com/?code=925516',
        expiresAt: Date.now() - 5_000,
      },
      onlineStatus: 'failed',
      sessionRoomCode: '925516',
      onCreateRoom,
      onResetOnline,
    })

    expect(screen.getByRole('heading', { name: '连接未成功' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '等待对方加入' })).not.toBeInTheDocument()
    expect(screen.queryByText(/00:00/)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '重新生成配对码' }))
    expect(onCreateRoom).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('button', { name: '返回重选' }))
    expect(onResetOnline).toHaveBeenCalledTimes(1)
  })

  it('fires onRoomExpired once when waiting room countdown reaches zero', () => {
    const onRoomExpired = vi.fn()
    const { rerender } = renderOnlinePanel({
      activeRoom: {
        code: '123456',
        shareUrl: 'https://example.com/?code=123456',
        expiresAt: Date.now() - 1_000,
      },
      onlineStatus: 'waiting',
      sessionRoomCode: '123456',
      onRoomExpired,
    })

    expect(onRoomExpired).toHaveBeenCalledTimes(1)

    rerender(
      <PairingPanel
        mode="online"
        onModeChange={() => {}}
        activeRoom={{
          code: '123456',
          shareUrl: 'https://example.com/?code=123456',
          expiresAt: Date.now() - 2_000,
        }}
        onlineStatus="waiting"
        sessionRoomCode="123456"
        linkJoinCode=""
        onClearLinkJoinCode={() => {}}
        busy={false}
        waitingMessage=""
        onCreateRoom={() => {}}
        onCancelRoom={() => {}}
        onRoomExpired={onRoomExpired}
        onResetOnline={() => {}}
        onJoinRoom={() => {}}
        onCopyText={() => {}}
        manualOffer=""
        manualOfferShareUrl=""
        manualAnswer=""
        manualStatus="idle"
        onCreateManualOffer={() => {}}
        onOpenScanner={() => {}}
        onSmartPayload={() => {}}
        onResetManual={() => {}}
      />,
    )
    expect(onRoomExpired).toHaveBeenCalledTimes(1)
  })
})
