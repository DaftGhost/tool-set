// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { P2pTransferApp } from './App.tsx'
import { encodeCompactSdp } from './webrtc/compactSdp.ts'

function sampleAnswerToken(): string {
  const fp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const sdp = [
    'v=0',
    'a=ice-ufrag:wxyz',
    'a=ice-pwd:zyxwvutsrqponmlkjihgfedc',
    `a=fingerprint:sha-256 ${fp}`,
    'a=setup:active',
    'a=mid:0',
    'a=sctp-port:5000',
    'a=candidate:1 1 udp 2122260223 192.168.1.9 51234 typ host',
    '',
  ].join('\r\n')
  return encodeCompactSdp('answer', sdp)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
})

describe('P2pTransferApp', () => {
  it('shows a focused online join confirmation card when opened with ?code= and cleans the URL', async () => {
    window.history.replaceState({}, '', '/tools/p2p-transfer/?code=482910')
    render(<P2pTransferApp copyText={async () => {}} />)

    expect(screen.getByRole('heading', { name: '加入配对' })).toBeInTheDocument()
    expect(screen.getByText('482 910')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '立即连接' })).toBeInTheDocument()
    expect(window.location.search).toBe('')

    await userEvent.click(screen.getByRole('button', { name: '改用其他方式' }))
    expect(screen.getByRole('button', { name: '生成 6 位配对码' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '扫一扫' })).toBeInTheDocument()
  })

  it('shows only two primary actions in offline mode with no exposed textareas, and guides mis-pasted answers', async () => {
    render(<P2pTransferApp copyText={async () => {}} />)

    await userEvent.click(screen.getByRole('tab', { name: '离线直连' }))
    expect(screen.getByRole('button', { name: '发起离线连接' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '扫一扫连接' })).toBeInTheDocument()
    const summary = screen.getByText('无法扫码？手动粘贴口令', { selector: 'summary' })
    expect(summary.closest('details')).not.toHaveAttribute('open')

    await userEvent.click(summary)
    expect(summary.closest('details')).toHaveAttribute('open')
    const input = screen.getByPlaceholderText('粘贴对方发送的邀请链接或口令')
    await userEvent.type(input, sampleAnswerToken())
    await userEvent.click(screen.getByRole('button', { name: '识别并继续' }))
    expect(screen.getByRole('alert')).toHaveTextContent('这是一张回执二维码')
  })

  it('switches to offline mode from #manualOffer hash fragment under StrictMode, cleans URL, and opens/closes unified scanner', async () => {
    window.history.replaceState({}, '', '/tools/p2p-transfer/#manualOffer=P2P1:sampletoken')
    render(
      <StrictMode>
        <P2pTransferApp copyText={async () => {}} />
      </StrictMode>,
    )

    expect(screen.getByRole('tab', { name: '离线直连' })).toHaveAttribute('aria-selected', 'true')
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('')

    await userEvent.click(screen.getByRole('button', { name: '扫一扫连接' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '从图片/截图识别二维码' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('renders unified timeline items and silent 6-char safety code when connected', () => {
    render(
      <P2pTransferApp
        copyText={async () => {}}
        initialPhase="connected"
        initialSafetyCode="7K9-M2P"
        initialItems={[
          {
            kind: 'chat',
            id: 'c1',
            direction: 'peer',
            text: '你好，准备传文件',
            sentAt: 1_700_000_000_000,
            delivery: 'received',
          },
          {
            kind: 'file',
            fileId: 'f1',
            direction: 'peer',
            name: 'report.pdf',
            size: 1024 * 512,
            mimeType: 'application/pdf',
            sentAt: 1_700_000_001_000,
            status: 'pending-approval',
            transferredBytes: 0,
            speedBytesPerSec: 0,
          },
        ]}
      />,
    )

    expect(screen.getByText('已直连')).toBeInTheDocument()
    expect(screen.getByText('7K9-M2P')).toBeInTheDocument()
    expect(screen.getByText('你好，准备传文件')).toBeInTheDocument()
    expect(screen.getByText('report.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接收' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument()
  })

  it('exits the waiting QR card with an expiry alert when the online room countdown expires', async () => {
    class MockWs {
      static OPEN = 1
      static CLOSED = 3
      readyState = MockWs.OPEN
      onopen: (() => void) | null = null
      onmessage: ((event: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: { code?: number; reason?: string }) => void) | null = null
      send() {}
      close() {
        this.readyState = MockWs.CLOSED
      }
    }
    vi.stubGlobal('RTCPeerConnection', class {})
    vi.stubGlobal('WebSocket', MockWs)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: '654321',
        slot: 'A',
        peerToken: 'tok-expired',
        expiresAt: Date.now() - 1_000,
      }),
    })))

    render(<P2pTransferApp copyText={async () => {}} />)
    await userEvent.click(screen.getByRole('button', { name: '生成 6 位配对码' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('配对码已过期，请重新生成。')
    expect(screen.queryByRole('heading', { name: '等待对方加入' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成 6 位配对码' })).toBeInTheDocument()
  })
})
