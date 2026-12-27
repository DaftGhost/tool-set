import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { connect, createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'
import type { ViteDevServer } from 'vite'
import { API_PREFIX } from '../shared/constants.ts'

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '5173' },
    base: { type: 'string', default: '/tools/p2p-network-diagnostics/' },
    strictPort: { type: 'boolean', default: true },
  },
})
const port = Number(values.port)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid development port')

async function availablePort() {
  const server = createNetServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Cannot allocate Worker port')
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return address.port
}

function isListening(targetPort: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect(targetPort, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

const workerPort = await availablePort()
const inspectorPort = await availablePort()
const workerOrigin = `http://127.0.0.1:${workerPort}`
const require = createRequire(import.meta.url)
const cli = path.join(path.dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js')
const worker = spawn(
  process.execPath,
  [
    cli,
    'dev',
    '--config',
    'wrangler.local.json',
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(workerPort),
    '--inspector-port',
    String(inspectorPort),
    '--show-interactive-dev-session=false',
  ],
  { stdio: ['ignore', 'inherit', 'inherit'], env: process.env },
)
let startupError: Error | undefined
worker.on('error', (error) => { startupError = error })
const workerExit = new Promise<void>((resolve) => worker.once('exit', () => resolve()))
let frontend: ViteDevServer | undefined
let stopping = false

async function stop(code: number) {
  if (stopping) return
  stopping = true
  await frontend?.close()
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill('SIGTERM')
    await Promise.race([workerExit, delay(5000)])
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
  }
  process.exitCode = code
}
process.once('SIGINT', () => { void stop(0) })
process.once('SIGTERM', () => { void stop(0) })
worker.once('exit', (code) => {
  if (!stopping && frontend) {
    console.error(`Local Worker exited (${code ?? 'signal'})`)
    void stop(1)
  }
})

try {
  const deadline = Date.now() + 30000
  while (true) {
    if (stopping) break
    if (startupError) throw startupError
    if (worker.exitCode !== null || worker.signalCode !== null) throw new Error('Local Worker failed to start')
    if (await isListening(workerPort)) break
    if (Date.now() > deadline) throw new Error('Local Worker startup timed out')
    await delay(100)
  }
  if (!stopping) {
    const rootPort = process.env.TOOL_HMR_CLIENT_PORT || String(port)
    const devOrigin = (process.env.P2P_DIAG_SERVER_ORIGIN ?? '').trim() || `http://${values.host}:${rootPort}`
    execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/packCli.ts'], {
      stdio: 'inherit',
      env: { ...process.env, P2P_DIAG_SERVER_ORIGIN: devOrigin },
    })
    frontend = await createServer({
      base: values.base,
      plugins: [{
        name: 'serve-cli-packages',
        configureServer(server) {
          server.middlewares.use('/packages', (req, res, next) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') { next(); return }
            const reqPath = (req.url ?? '/').split('?')[0] ?? '/'
            const filename = path.basename(reqPath)
            if (!filename.endsWith('.tgz')) { next(); return }
            const filePath = path.join(process.cwd(), 'dist-cli', filename)
            if (!fs.existsSync(filePath)) { next(); return }
            res.setHeader('content-type', 'application/gzip')
            res.setHeader('cache-control', 'no-store')
            if (req.method === 'HEAD') { res.end(); return }
            fs.createReadStream(filePath).pipe(res)
          })
        },
      }],
      server: {
        host: values.host,
        port,
        strictPort: values.strictPort,
        proxy: {
          [API_PREFIX]: { target: workerOrigin, changeOrigin: true, ws: true },
        },
      },
    })
    if (stopping) await frontend.close()
    else {
      if (worker.exitCode !== null || worker.signalCode !== null) throw new Error('Local Worker exited during startup')
      await frontend.listen()
      frontend.printUrls()
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  await stop(1)
}
