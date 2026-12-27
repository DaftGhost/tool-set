import { parseArgs } from 'node:util'
import { DEFAULT_MAX_CONCURRENCY_PER_DEVICE, TOOL_VERSION } from '../../shared/constants.ts'
import type { DisconnectReason } from '../../shared/protocol.ts'
import { getDeviceName } from './network.ts'
import { DiagRoomClient } from './roomClient.ts'
import { LocalTempStorage } from './storage.ts'
import { TerminalTui } from './tui.ts'

export const DEFAULT_SERVER_ORIGIN = 'https://tool-set.example.workers.dev'

function printHelp(): void {
  process.stdout.write([
    `P2P 网络诊断 CLI v${TOOL_VERSION}`,
    '',
    '用法:',
    '  p2p-network-diagnostics --room <roomId> --token <cliToken> [选项]',
    '',
    '选项:',
    '  --room <id>                 房间 ID（必填）',
    '  --token <hex>               房间成员绑定的连接凭证（必填）',
    '  --server <origin>           房间服务地址（必填，通常由网页命令自动传入）',
    `  --max-concurrency <n>       单设备最大并发探测路径数（默认: ${DEFAULT_MAX_CONCURRENCY_PER_DEVICE}）`,
    '  --version                   显示版本号',
    '  --help                      显示帮助信息',
    '',
  ].join('\n'))
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      room: { type: 'string' },
      token: { type: 'string' },
      server: { type: 'string', default: DEFAULT_SERVER_ORIGIN },
      'max-concurrency': { type: 'string', default: String(DEFAULT_MAX_CONCURRENCY_PER_DEVICE) },
      version: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })

  if (values.version) {
    process.stdout.write(`${TOOL_VERSION}\n`)
    return
  }
  if (values.help || !values.room || !values.token || !values.server || values.server === DEFAULT_SERVER_ORIGIN) {
    printHelp()
    if (!values.help) {
      process.stderr.write('错误: 必须提供 --room、--token 与 --server 参数（请直接复制网页上的 npx 命令）。\n')
      process.exitCode = 1
    }
    return
  }

  const maxConcurrency = Number(values['max-concurrency'])
  const storage = new LocalTempStorage()
  await storage.init()

  let shuttingDown = false
  let client: DiagRoomClient | null = null
  let tui: TerminalTui | null = null

  let viewingFileLogs = false
  const shutdown = async (reason: DisconnectReason, notifyServer = true) => {
    if (shuttingDown) return
    shuttingDown = true
    storage.log('INFO', `正在退出 CLI (${reason})…`)
    await client?.close(reason, { notifyServer })
    tui?.stop()
    await storage.close()
    process.exitCode = 0
  }

  process.once('SIGINT', () => { void shutdown('sigint') })
  process.once('SIGTERM', () => { void shutdown('sigterm') })

  tui = new TerminalTui(
    {
      version: TOOL_VERSION,
      roomId: values.room,
      displayName: '连接中…',
      deviceName: getDeviceName(),
      memberCount: 1,
      wsStatus: 'connecting',
      reusedPairsCount: 0,
      completedPathsInBatch: 0,
      totalPathsInBatch: 0,
      activeProbes: [],
      activeView: 'status',
      batches: [],
      logs: [],
      logScrollOffset: 0,
    },
    {
      onRetest: () => client?.requestRetest(),
      onRefreshResults: () => {
        viewingFileLogs = false
        void storage.listBatches().then(({ summaries, notice }) => {
          tui?.update({ batches: summaries, batchesNotice: notice })
        })
      },
      onRefreshLogs: () => {
        viewingFileLogs = true
        void storage.readLogFileTail(80).then(({ lines, notice }) => {
          tui?.update({ logs: lines, logsNotice: notice })
        })
      },
      onExit: () => { void shutdown('tui-exit', true) },
    },
  )

  client = new DiagRoomClient({
    serverOrigin: values.server,
    roomId: values.room,
    cliToken: values.token,
    maxConcurrency: Number.isInteger(maxConcurrency) && maxConcurrency >= 1 && maxConcurrency <= 8
      ? maxConcurrency
      : DEFAULT_MAX_CONCURRENCY_PER_DEVICE,
    storage,
    onStateChange: (snapshot) => {
      tui?.update(viewingFileLogs ? snapshot : { ...snapshot, logs: storage.recentLogs(80) })
    },
    onRoomClosed: () => { void shutdown('tui-exit', false) },
  })

  tui.start()
  client.connect()
}
