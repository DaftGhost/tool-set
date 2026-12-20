import { useState } from 'react'

interface Props {
  onGranted: (notice: string) => void
  onError: (message: string) => void
}

export function LanIpHintBanner({ onGranted, onError }: Props) {
  const [requesting, setRequesting] = useState(false)

  async function handleGrantCamera() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      onError('当前环境不支持摄像头权限请求。请在 VPN 中开启“绕过局域网”或临时关闭 VPN 后重试。')
      return
    }
    setRequesting(true)
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true })
      onGranted('已获取摄像头权限并立即关闭摄像头，请重新发起配对或加入连接。')
    } catch (failure) {
      const name = failure instanceof Error ? failure.name : ''
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        onError('摄像头权限已被拒绝。请点击浏览器地址栏左侧图标，将本站的摄像头权限手动改为“允许”后刷新重试。')
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        onError('当前设备未检测到可用摄像头。请在 VPN 中开启“绕过局域网”或临时关闭 VPN 后重试。')
      } else {
        onError('请求摄像头权限失败，请在浏览器地址栏站点设置中手动允许摄像头，或在 VPN 中开启“绕过局域网”。')
      }
    } finally {
      stream?.getTracks().forEach((track) => track.stop())
      setRequesting(false)
    }
  }

  return (
    <section
      className="pairing-card mx-auto mb-4 grid gap-3 rounded-panel border border-warn-line bg-warn-bg p-4 text-left text-ui text-warn shadow-panel"
      aria-labelledby="lan-ip-hint-heading"
    >
      <div className="grid gap-1.5">
        <h2 id="lan-ip-hint-heading" className="text-heading text-ink">
          需要持久授权摄像头以放开本机局域网 IP
        </h2>
        <ul className="list-disc grid gap-1 pl-5 text-ink">
          <li>Chrome / Edge：弹窗请选择“访问网站时允许”（不要选“仅此次允许”）。</li>
          <li>Firefox：弹窗请勾选“记住此决定”后再点击允许。</li>
        </ul>
        <p className="text-ui text-muted">
          仅用于解除浏览器对本机局域网 IP 的 .local 隐藏，授权后会立即关闭摄像头，不会录像或上传画面。
        </p>
      </div>
      <div>
        <button
          type="button"
          className="min-h-control rounded-control border border-primary bg-primary-soft px-4 py-2 text-value font-semibold text-primary-deep transition-colors enabled:hover:bg-primary-soft-hover"
          onClick={() => { void handleGrantCamera() }}
          disabled={requesting}
        >
          {requesting ? '正在请求权限…' : '授予摄像头权限'}
        </button>
      </div>
    </section>
  )
}
