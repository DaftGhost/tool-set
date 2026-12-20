// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { P2pTransferApp } from './App.tsx'

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
})

describe('P2pTransferApp', () => {
  it('prefills the 6-digit pairing code from URL query and switches to manual mode', async () => {
    window.history.replaceState({}, '', '/tools/p2p-transfer/?code=482910')
    render(<P2pTransferApp copyText={async () => {}} />)

    const codeInput = screen.getByLabelText('6 位数字配对码') as HTMLInputElement
    expect(codeInput.value).toBe('482910')

    await userEvent.click(screen.getByRole('tab', { name: '无服务端手动配对' }))
    expect(screen.getByRole('button', { name: '1. 生成邀请文本' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '2. 生成应答文本' })).toBeInTheDocument()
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
})
