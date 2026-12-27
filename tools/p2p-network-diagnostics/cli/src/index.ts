import { parseArgs } from 'node:util'
import { DEFAULT_MAX_CONCURRENCY_PER_DEVICE, TOOL_VERSION } from '../../shared/constants.ts'
import type { DisconnectReason } from '../../shared/protocol.ts'
import { BUILTIN_SERVER_ORIGIN } from './buildConfig.ts'
import { getDeviceName } from './network.ts'
import { DiagRoomClient } from './roomClient.ts'
import { LocalTempStorage } from './storage.ts'
import { TerminalTui } from './tui.ts'

function printHelp(): void {
  process.stdout.write([
    `P2P 网络诊断 CLI v${TOOL_VERSION}`,
    '',
    '用法:',
    '  p2p-diagnostics-cli -t <token> [选项]',
    '',
    '选项:',
    '  -t, --token <token>         房间成员绑定的连接凭证（必填）',
    '  -s, --server <origin>       覆盖内置房间服务地址（可选）',
    `  -c, --max-concurrency <n>   单设备最大并发探测路径数（默认: ${DEFAULT_MAX_CONCURRENCY_PER_DEVICE}）`,
    '  -v, --version               显示版本号',
    '  -h, --help                  显示帮助信息',
    '',
  ].join('\n'))
}

export async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      token: { type: 'string', short: 't' },
      server: { type: 'string', short: 's' },
      'max-concurrency': { type: 'string', short: 'c', default: String(DEFAULT_MAX_CONCURRENCY_PER_DEVICE) },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  })

  if (values.version) {
    process.stdout.write(`${TOOL_VERSION}\n`)
    return
  }
  const serverOrigin = (values.server || process.env.P2P_DIAG_SERVER_ORIGIN || BUILTIN_SERVER_ORIGIN).trim().replace(/\/+$/, '')
  if (values.help || !values.token || !serverOrigin) {
    printHelp()
    if (!values.help) {
      process.stderr.write('错误: 必须提供 -t/--token，并确保服务地址已内置或通过 -s/--server 指定。\n')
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
  const onSigint = () => { void shutdown('sigint') }
  const onSigterm = () => { void shutdown('sigterm') }
  const shutdown = async (reason: DisconnectReason, notifyServer = true) => {
    if (shuttingDown) return
    shuttingDown = true
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    storage.log('INFO', `正在退出 CLI (${reason})…`)
    await client?.close(reason, { notifyServer })
    tui?.stop()
    await storage.close()
    process.exit(0)
  }

  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  tui = new TerminalTui(
    {
      version: TOOL_VERSION,
      roomId: '连接中…',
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
    serverOrigin,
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
