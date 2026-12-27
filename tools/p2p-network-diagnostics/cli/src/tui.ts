import readline from 'node:readline'
import type { ProbeProgressUpdate } from './probeEngine.ts'
import type { StoredBatchSummary } from './storage.ts'

export type TuiView = 'status' | 'results' | 'logs'

export interface TuiState {
  version: string
  roomId: string
  displayName: string
  deviceName: string
  memberCount: number
  wsStatus: 'connecting' | 'connected' | 'disconnected'
  reusedPairsCount: number
  completedPathsInBatch: number
  totalPathsInBatch: number
  activeProbes: ProbeProgressUpdate[]
  activeView: TuiView
  batches: StoredBatchSummary[]
  batchesNotice?: string
  logs: string[]
  logsNotice?: string
  logScrollOffset: number
  statusHint?: string
}

export interface TuiCallbacks {
  onRetest: () => void
  onRefreshResults: () => void
  onRefreshLogs: () => void
  onExit: () => void
}

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charDisplayWidth(ch.codePointAt(0) ?? 0)
  return width
}

export function padToWidth(text: string, targetWidth: number): string {
  const current = displayWidth(text)
  if (current <= targetWidth) return text + ' '.repeat(targetWidth - current)
  let out = ''
  let w = 0
  for (const ch of text) {
    const cw = charDisplayWidth(ch.codePointAt(0) ?? 0)
    if (w + cw > targetWidth - 1) break
    out += ch
    w += cw
  }
  return `${out}…${' '.repeat(Math.max(0, targetWidth - w - 1))}`
}

export function renderProgressBar(done: number, total: number, barWidth = 24): string {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0
  const filled = Math.round(ratio * barWidth)
  return `[${'█'.repeat(filled)}${'░'.repeat(Math.max(0, barWidth - filled))}]`
}

export function renderTuiFrame(state: TuiState, columns = 80): string {
  const innerWidth = Math.max(54, Math.min(100, columns - 4))
  const totalWidth = innerWidth + 2
  const makeBorder = (prefix: string, title: string, rightCorner: string) => {
    const label = `${prefix}${title} `
    const clipped = displayWidth(label) > totalWidth - 1 ? padToWidth(label, totalWidth - 2) : label
    return `├${clipped}${'─'.repeat(Math.max(1, totalWidth - displayWidth(clipped)))}${rightCorner}`
  }
  const topTitle = `─ P2P 网络诊断 CLI v${state.version} `
  const top = `┌${topTitle}${'─'.repeat(Math.max(1, totalWidth - displayWidth(topTitle)))}┐`
  const sep = (title: string) => makeBorder('─ ', title, '┤')
  const bot = `└${'─'.repeat(totalWidth)}┘`
  const row = (text: string) => `│ ${padToWidth(text, innerWidth)} │`

  const wsLabel = state.wsStatus === 'connected' ? '已连接' : state.wsStatus === 'connecting' ? '连接中' : '已断开'
  const lines: string[] = [
    top,
    row(`房间: ${state.roomId} | 成员: ${state.displayName} (${state.deviceName}) | 当前成员: ${state.memberCount} 人 | ${wsLabel}`),
    sep('实时探测进度'),
  ]

  const pct = state.totalPathsInBatch > 0 ? Math.round((state.completedPathsInBatch / state.totalPathsInBatch) * 100) : 0
  const batchBar = renderProgressBar(state.completedPathsInBatch, state.totalPathsInBatch, 26)
  lines.push(row(`批次总进度  ${batchBar} ${state.completedPathsInBatch}/${state.totalPathsInBatch} 路径 (${pct}%)`))

  if (state.activeProbes.length === 0) {
    lines.push(row('当前并发    空闲（等待成员加入或按 [4] 手动重测）'))
  } else {
    state.activeProbes.slice(0, 2).forEach((probe, idx) => {
      const routeInfo = probe.routeLabel ? ` (${probe.routeLabel})` : ''
      if (probe.phase === 'connectivity') {
        lines.push(row(`并发 #${idx + 1}     ${probe.peerDisplayName}${routeInfo} · 阶段一连通验证  ${renderProgressBar(1, 3, 14)} 验证中`))
      } else {
        lines.push(row(`并发 #${idx + 1}     ${probe.peerDisplayName}${routeInfo} · 阶段二采样  ${renderProgressBar(probe.sentCount, probe.totalCount, 14)} ${probe.sentCount}/${probe.totalCount}`))
      }
    })
  }

  const nav = '[1] 房间状态  [2] 探测结果  [3] 运行日志  [4] 手动重测  [5] 退出'
  lines.push(sep(`视图: ${nav}`))

  if (state.activeView === 'status') {
    lines.push(row(`当前视图: 房间状态`))
    lines.push(row(`房间 ID: ${state.roomId}`))
    lines.push(row(`当前成员: ${state.memberCount} 人（上限 8 人由后端强校验，非预期人数）`))
    lines.push(row(`30s 重进复用配对数: ${state.reusedPairsCount}`))
    if (state.statusHint) lines.push(row(`提示: ${state.statusHint}`))
  } else if (state.activeView === 'results') {
    lines.push(row('当前视图: 本地探测批次结果（逐包原始数据仅保存在本地临时目录）'))
    if (state.batchesNotice) lines.push(row(state.batchesNotice))
    if (state.batches.length === 0) {
      lines.push(row('暂无本地批次记录。'))
    } else {
      for (const batch of state.batches.slice(0, 2)) {
        lines.push(row(`批次 ${batch.batchId} (${batch.paths.length} 条路径)`))
        for (const p of batch.paths.slice(0, 4)) {
          const rtt = p.report?.outboundRttP50Ms !== null && p.report?.outboundRttP50Ms !== undefined
            ? `${p.report.outboundRttP50Ms.toFixed(1)} ms`
            : p.outcome
          lines.push(row(`  ${p.peerDisplayName} | ${p.localCandidateLabel} ↔ ${p.remoteLabel} | ${rtt}`))
        }
      }
    }
  } else {
    lines.push(row('当前视图: 运行日志（默认不滚屏；按 ↑/↓ 滚动）'))
    if (state.logsNotice) lines.push(row(state.logsNotice))
    const pageSize = 8
    const end = Math.max(0, state.logs.length - state.logScrollOffset)
    const start = Math.max(0, end - pageSize)
    const slice = state.logs.slice(start, end)
    if (slice.length === 0) {
      lines.push(row('暂无日志。'))
    } else {
      for (const line of slice) lines.push(row(line))
    }
  }

  lines.push(row('说明: 每完成一条路径即实时上报服务端并刷新网页；按 [5] 或 Ctrl+C 退出。'))
  lines.push(bot)
  return lines.join('\n')
}

export class TerminalTui {
  private readonly callbacks: TuiCallbacks
  private readonly isInteractive: boolean
  private active = false
  private state: TuiState
  private keypressHandler: ((str: string, key: readline.Key) => void) | null = null
  private resizeHandler: (() => void) | null = null

  constructor(initialState: TuiState, callbacks: TuiCallbacks) {
    this.state = initialState
    this.callbacks = callbacks
    this.isInteractive = Boolean(process.stdout.isTTY && process.stdin.isTTY)
  }

  start(): void {
    if (this.active) return
    this.active = true
    if (!this.isInteractive) {
      process.stdout.write(`P2P 网络诊断 CLI v${this.state.version} 已启动（非交互终端模式）\n`)
      return
    }
    process.stdout.write('\x1b[?1049h\x1b[?25l')
    readline.emitKeypressEvents(process.stdin)
    if (process.stdin.setRawMode) process.stdin.setRawMode(true)
    process.stdin.resume()

    this.keypressHandler = (_str, key) => {
      if (!key) return
      if (key.ctrl && key.name === 'c') {
        this.callbacks.onExit()
        return
      }
      if (key.name === '1') {
        this.state.activeView = 'status'
        this.render()
        return
      }
      if (key.name === '2') {
        this.state.activeView = 'results'
        this.callbacks.onRefreshResults()
        this.render()
        return
      }
      if (key.name === '3') {
        this.state.activeView = 'logs'
        this.state.logScrollOffset = 0
        this.callbacks.onRefreshLogs()
        this.render()
        return
      }
      if (key.name === '4') {
        this.state.statusHint = '已发送手动重测请求，正在重新获取候选与公网映射…'
        this.callbacks.onRetest()
        this.render()
        return
      }
      if (key.name === '5' || key.name === 'q') {
        this.callbacks.onExit()
        return
      }
      if (this.state.activeView === 'logs' && key.name === 'up') {
        this.state.logScrollOffset = Math.min(Math.max(0, this.state.logs.length - 1), this.state.logScrollOffset + 1)
        this.render()
        return
      }
      if (this.state.activeView === 'logs' && key.name === 'down') {
        this.state.logScrollOffset = Math.max(0, this.state.logScrollOffset - 1)
        this.render()
      }
    }
    this.resizeHandler = () => this.render(true)
    process.stdin.on('keypress', this.keypressHandler)
    process.stdout.on('resize', this.resizeHandler)
    this.render()
  }

  update(partial: Partial<TuiState>): void {
    this.state = { ...this.state, ...partial }
    if (this.active && this.isInteractive) this.render()
  }

  render(clearAll = false): void {
    if (!this.isInteractive) return
    const frame = renderTuiFrame(this.state, process.stdout.columns || 80)
    if (clearAll) {
      process.stdout.write(`\x1b[H\x1b[2J${frame}\n`)
      return
    }
    const painted = frame.split('\n').map((line) => `${line}\x1b[K`).join('\n')
    process.stdout.write(`\x1b[H${painted}\x1b[J`)
  }

  stop(): void {
    if (!this.active) return
    this.active = false
    if (!this.isInteractive) return
    if (this.keypressHandler) {
      process.stdin.off('keypress', this.keypressHandler)
      this.keypressHandler = null
    }
    if (this.resizeHandler) {
      process.stdout.off('resize', this.resizeHandler)
      this.resizeHandler = null
    }
    if (process.stdin.setRawMode) process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write('\x1b[?25h\x1b[?1049l')
  }
}
