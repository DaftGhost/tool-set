import jsQR from 'jsqr'
import { useEffect, useRef, useState } from 'react'

interface BarcodeDetectorResult {
  rawValue?: string
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<BarcodeDetectorResult[]>
}

type BarcodeDetectorConstructor = new (options?: { formats?: string[] }) => BarcodeDetectorLike

interface Props {
  title: string
  hint: string
  onScan: (value: string) => void
  onClose: () => void
}

function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '摄像头权限被拒绝。请在浏览器设置中允许访问摄像头，或改用下方“从图片/截图识别”。'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用摄像头，请改用下方“从图片/截图识别”或手动粘贴配对码。'
  }
  if (name === 'NotReadableError') {
    return '摄像头正被其他应用占用，请关闭占用后重试或改用图片识别。'
  }
  return '无法打开摄像头，请确认当前使用 HTTPS 访问，或改用图片识别。'
}

const MAX_SCAN_IMAGE_DIM = 1280

function createNativeDetector(): BarcodeDetectorLike | null {
  const detectorCtor = (globalThis as { BarcodeDetector?: BarcodeDetectorConstructor }).BarcodeDetector
  if (!detectorCtor) return null
  try {
    return new detectorCtor({ formats: ['qr_code'] })
  } catch {
    return null
  }
}

export function QrScannerModal({ title, hint, onScan, onClose }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const onScanRef = useRef(onScan)
  const onCloseRef = useRef(onClose)
  onScanRef.current = onScan
  onCloseRef.current = onClose

  const [status, setStatus] = useState<'starting' | 'scanning' | 'error'>('starting')
  const [errorMessage, setErrorMessage] = useState('')
  const [imageError, setImageError] = useState('')

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    let active = true
    let stream: MediaStream | null = null
    let timer: number | null = null
    let decoding = false

    const stopAll = () => {
      active = false
      if (timer !== null) {
        window.clearInterval(timer)
        timer = null
      }
      if (stream) {
        for (const track of stream.getTracks()) track.stop()
        stream = null
      }
    }

    const start = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setStatus('error')
        setErrorMessage('当前浏览器或访问地址不支持摄像头调用（需 HTTPS）。请改用“从图片/截图识别”或直接粘贴配对码。')
        return
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        })
        if (!active) {
          stopAll()
          return
        }
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play().catch(() => {})
        setStatus('scanning')

        const detector = createNativeDetector()
        let useNativeDetector = Boolean(detector)

        timer = window.setInterval(() => {
          if (!active || decoding || !video.videoWidth || !video.videoHeight) return
          decoding = true
          void (async () => {
            try {
              if (useNativeDetector && detector) {
                try {
                  const hits = await detector.detect(video)
                  const value = hits.find((hit) => hit.rawValue)?.rawValue
                  if (value && active) {
                    stopAll()
                    onScanRef.current(value)
                  }
                  return
                } catch {
                  useNativeDetector = false
                }
              }
              const canvas = canvasRef.current
              if (!canvas) return
              canvas.width = video.videoWidth
              canvas.height = video.videoHeight
              const ctx = canvas.getContext('2d', { willReadFrequently: true })
              if (!ctx) return
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
              const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
              const hit = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'dontInvert' })
              if (hit?.data && active) {
                stopAll()
                onScanRef.current(hit.data)
              }
            } catch {
              // Ignore transient frame decode failures.
            } finally {
              decoding = false
            }
          })()
        }, 180)
      } catch (error) {
        if (!active) return
        setStatus('error')
        setErrorMessage(cameraErrorMessage(error))
      }
    }

    void start()
    return stopAll
  }, [])

  async function handleImagePick(file: File) {
    setImageError('')
    try {
      const bitmap = await createImageBitmap(file)
      try {
        const detector = createNativeDetector()
        if (detector) {
          try {
            const hits = await detector.detect(bitmap)
            const value = hits.find((hit) => hit.rawValue)?.rawValue
            if (value) {
              onScan(value)
              return
            }
          } catch {
            // Fall back to scaled canvas + jsQR below.
          }
        }
        const scale = Math.min(1, MAX_SCAN_IMAGE_DIM / Math.max(bitmap.width, bitmap.height, 1))
        const targetWidth = Math.max(1, Math.round(bitmap.width * scale))
        const targetHeight = Math.max(1, Math.round(bitmap.height * scale))
        const canvas = canvasRef.current ?? document.createElement('canvas')
        canvas.width = targetWidth
        canvas.height = targetHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) throw new Error('无法读取图片像素。')
        ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight)
        const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight)
        const hit = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' })
        if (!hit?.data) {
          setImageError('未在该图片中识别到有效二维码，请确保二维码清晰完整。')
          return
        }
        onScan(hit.data)
      } finally {
        bitmap.close?.()
      }
    } catch {
      setImageError('图片读取失败，请尝试重新截图或直接粘贴配对码。')
    }
  }

  return (
    <div
      className="scanner-overlay fixed inset-0 flex items-center justify-center bg-ink/55 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="scanner-card grid gap-4 rounded-panel border border-line bg-surface p-panel shadow-overlay max-phone:p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id="qr-scanner-title" className="text-section text-ink">{title}</h3>
            <p className="mt-1 text-ui text-muted">{hint}</p>
          </div>
          <button
            type="button"
            className="min-h-control shrink-0 rounded-control border border-line bg-transparent px-3 py-1.5 text-value font-semibold text-muted transition-colors enabled:hover:text-ink"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="overflow-hidden rounded-inset border border-line">
          <video ref={videoRef} className="scanner-video block" muted playsInline autoPlay />
        </div>
        <canvas ref={canvasRef} className="sr-only" aria-hidden="true" />

        {status === 'starting' && <p className="text-ui text-muted">正在启动摄像头…</p>}
        {status === 'scanning' && <p className="text-ui text-primary">请将对方二维码置于取景框内，识别后会自动完成操作。</p>}
        {status === 'error' && <p className="text-ui text-danger" role="alert">{errorMessage}</p>}
        {imageError && <p className="text-ui text-danger" role="alert">{imageError}</p>}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-3.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void handleImagePick(file)
              event.target.value = ''
            }}
          />
          <button
            type="button"
            className="min-h-control rounded-control border border-primary bg-primary-soft px-3.5 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
            onClick={() => fileInputRef.current?.click()}
          >
            从图片/截图识别二维码
          </button>
          <span className="text-label text-muted">识别过程完全在本地完成</span>
        </div>
      </div>
    </div>
  )
}
