// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const jsQrMock = vi.fn(() => null)
vi.mock('jsqr', () => ({ default: jsQrMock }))

const { QrScannerModal } = await import('./QrScannerModal.tsx')

function setupCameraMock() {
  const stopTrack = vi.fn()
  const stream = { getTracks: () => [{ stop: stopTrack }] }
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  })
  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    writable: true,
    value: null,
  })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    value: vi.fn(async () => {}),
  })
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 320 })
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 240 })
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(320 * 240 * 4), width: 320, height: 240 }),
    }),
  })
  return { stopTrack }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.clearAllMocks()
  delete (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector
})

describe('QrScannerModal', () => {
  it('closes on Escape key and backdrop click', () => {
    const onClose = vi.fn()
    render(<QrScannerModal title="扫码" hint="提示" onScan={() => {}} onClose={onClose} />)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('dialog'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('skips jsQR when native BarcodeDetector succeeds and falls back when it throws', async () => {
    vi.useFakeTimers()
    setupCameraMock()
    const detect = vi.fn(async () => [])
    ;(globalThis as { BarcodeDetector?: unknown }).BarcodeDetector = class {
      detect = detect
    }

    const { unmount } = render(<QrScannerModal title="扫码" hint="提示" onScan={() => {}} onClose={() => {}} />)
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    expect(detect).toHaveBeenCalled()
    expect(jsQrMock).not.toHaveBeenCalled()

    // When native detector throws, subsequent tick falls back to jsQR.
    detect.mockRejectedValueOnce(new Error('not supported'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(jsQrMock).toHaveBeenCalled()
    unmount()
  })
})
