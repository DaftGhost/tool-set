// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LanIpHintBanner } from './LanIpHintBanner.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('LanIpHintBanner', () => {
  it('shows persistent camera permission guidance and stops tracks immediately after granting', async () => {
    const stop = vi.fn()
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })

    const onGranted = vi.fn()
    const onError = vi.fn()
    render(<LanIpHintBanner onGranted={onGranted} onError={onError} />)

    expect(screen.getByText(/访问网站时允许/)).toBeTruthy()
    expect(screen.getByText(/记住此决定/)).toBeTruthy()
    expect(screen.getByText(/不要选“仅此次允许”/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '授予摄像头权限' }))
    await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1))
    expect(getUserMedia).toHaveBeenCalledWith({ video: true })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports exact guidance when camera permission is denied or no camera exists', async () => {
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
    const getUserMedia = vi.fn().mockRejectedValueOnce(denied)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })

    const onGranted = vi.fn()
    const onError = vi.fn()
    render(<LanIpHintBanner onGranted={onGranted} onError={onError} />)

    fireEvent.click(screen.getByRole('button', { name: '授予摄像头权限' }))
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringContaining('地址栏左侧图标')))

    const missing = Object.assign(new Error('Not found'), { name: 'NotFoundError' })
    getUserMedia.mockRejectedValueOnce(missing)
    fireEvent.click(screen.getByRole('button', { name: '授予摄像头权限' }))
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith(expect.stringContaining('未检测到可用摄像头')))
    expect(onGranted).not.toHaveBeenCalled()
  })
})
