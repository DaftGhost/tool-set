import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { EndpointPathReport } from '../../shared/protocol.ts'

export interface RawPacketRecord {
  direction: 'outbound' | 'inbound'
  seq: number
  payloadBytes: number
  sendMonotonicUs: string
  recvMonotonicUs: string | null
  rttMs: number | null
  timedOut: boolean
}

export interface StoredBatchSummary {
  batchId: string
  roomId: string
  generation: number
  updatedAt: number
  paths: {
    pathKey: string
    peerDisplayName: string
    localCandidateLabel: string
    remoteLabel: string
    outcome: string
    report?: EndpointPathReport
    errorReason?: string
  }[]
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

function formatRunTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export class LocalTempStorage {
  readonly rootDir: string
  readonly logsDir: string
  readonly batchesDir: string
  readonly runLogPath: string
  private logStream: fs.WriteStream | null = null
  private readonly memoryLogs: string[] = []
  private readonly maxMemoryLogs = 300
  private readonly batchIds = new Map<string, string>()
  private readonly batchWriteQueue = new Map<string, Promise<void>>()

  constructor(baseDir: string = path.join(os.tmpdir(), 'p2p-network-diagnostics')) {
    this.rootDir = baseDir
    this.logsDir = path.join(baseDir, 'logs')
    this.batchesDir = path.join(baseDir, 'batches')
    this.runLogPath = path.join(this.logsDir, `run-${formatRunTimestamp(new Date())}-${process.pid}.log`)
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.logsDir, { recursive: true })
    await fsp.mkdir(this.batchesDir, { recursive: true })
    this.logStream = fs.createWriteStream(this.runLogPath, { flags: 'a' })
  }

  log(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`
    this.memoryLogs.push(line)
    if (this.memoryLogs.length > this.maxMemoryLogs) this.memoryLogs.shift()
    this.logStream?.write(`${line}\n`)
  }

  recentLogs(limit = 100): string[] {
    return this.memoryLogs.slice(-limit)
  }

  private resolveBatchId(roomId: string, generation: number): string {
    const key = `${roomId}:${generation}`
    const existing = this.batchIds.get(key)
    if (existing) return existing
    const id = `${sanitizeFileSegment(roomId)}-gen${generation}-${formatRunTimestamp(new Date())}`
    this.batchIds.set(key, id)
    return id
  }

  async saveBatchPath(
    roomId: string,
    generation: number,
    entry: StoredBatchSummary['paths'][number],
    rawPackets: readonly RawPacketRecord[],
  ): Promise<string> {
    const batchId = this.resolveBatchId(roomId, generation)
    const previous = this.batchWriteQueue.get(batchId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      const batchDir = path.join(this.batchesDir, batchId)
      const pathsDir = path.join(batchDir, 'paths')
      await fsp.mkdir(pathsDir, { recursive: true })

      if (rawPackets.length > 0) {
        const packetFile = path.join(pathsDir, `${sanitizeFileSegment(entry.pathKey)}.jsonl`)
        const lines = rawPackets.map((record) => JSON.stringify(record)).join('\n')
        await fsp.writeFile(packetFile, `${lines}\n`, 'utf8')
      }

      const summaryPath = path.join(batchDir, 'summary.json')
      let summary: StoredBatchSummary = { batchId, roomId, generation, updatedAt: Date.now(), paths: [] }
      try {
        const raw = await fsp.readFile(summaryPath, 'utf8')
        summary = JSON.parse(raw) as StoredBatchSummary
      } catch {
        // Fresh summary or deleted temp file.
      }
      const existingIndex = summary.paths.findIndex((p) => p.pathKey === entry.pathKey)
      if (existingIndex >= 0) summary.paths[existingIndex] = entry
      else summary.paths.push(entry)
      summary.updatedAt = Date.now()
      const tempPath = `${summaryPath}.tmp`
      await fsp.writeFile(tempPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
      await fsp.rename(tempPath, summaryPath)
    })
    this.batchWriteQueue.set(batchId, next)
    await next
    return batchId
  }

  async listBatches(): Promise<{ summaries: StoredBatchSummary[]; notice?: string }> {
    try {
      const entries = await fsp.readdir(this.batchesDir, { withFileTypes: true })
      const summaries: StoredBatchSummary[] = []
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const summaryPath = path.join(this.batchesDir, entry.name, 'summary.json')
        try {
          const parsed = JSON.parse(await fsp.readFile(summaryPath, 'utf8')) as StoredBatchSummary
          summaries.push(parsed)
        } catch {
          // Skip incomplete or cleaned-up batch folders.
        }
      }
      summaries.sort((a, b) => b.updatedAt - a.updatedAt)
      return { summaries }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { summaries: [], notice: '本地临时批次目录已不存在（可能已被系统清理）。' }
      }
      return { summaries: [], notice: `读取本地批次失败: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  async readLogFileTail(maxLines = 80): Promise<{ lines: string[]; notice?: string }> {
    try {
      const content = await fsp.readFile(this.runLogPath, 'utf8')
      const lines = content.trimEnd().split('\n').filter(Boolean)
      return { lines: lines.slice(-maxLines) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { lines: this.recentLogs(maxLines), notice: '本地日志文件已被删除，当前仅显示内存中的近期日志。' }
      }
      return { lines: this.recentLogs(maxLines) }
    }
  }

  async close(): Promise<void> {
    if (!this.logStream) return
    const stream = this.logStream
    this.logStream = null
    await new Promise<void>((resolve) => {
      stream.end(() => resolve())
    })
  }
}
