import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { CLI_TARBALL_NAME, TOOL_VERSION } from '../shared/constants.ts'

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliDir = path.join(toolRoot, 'cli')
const cliDistDir = path.join(cliDir, 'dist')
const outDir = path.join(toolRoot, 'dist-cli')
const outFile = path.join(outDir, CLI_TARBALL_NAME)

function collectFiles(dir: string, prefix: string): { archivePath: string; fullPath: string; mode: number }[] {
  const results: { archivePath: string; fullPath: string; mode: number }[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(dir, entry.name)
    const archivePath = `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, archivePath))
    } else if (entry.isFile()) {
      const mode = entry.name.endsWith('.mjs') ? 0o755 : 0o644
      results.push({ archivePath, fullPath, mode })
    }
  }
  return results
}

function createTarHeader(name: string, size: number, mode: number): Buffer {
  if (Buffer.byteLength(name, 'utf8') > 100) {
    throw new Error(`Tar entry path exceeds 100 bytes: ${name}`)
  }
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(' ', 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let i = 0; i < 512; i += 1) checksum += header[i]!
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

function buildTarball(files: { archivePath: string; fullPath: string; mode: number }[]): Buffer {
  const chunks: Buffer[] = []
  for (const file of files) {
    const content = fs.readFileSync(file.fullPath)
    chunks.push(createTarHeader(file.archivePath, content.length, file.mode))
    chunks.push(content)
    const remainder = content.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
  }
  chunks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 })
}

fs.rmSync(cliDistDir, { recursive: true, force: true })
execFileSync('pnpm', ['exec', 'tsc', '-p', 'cli/tsconfig.json'], { cwd: toolRoot, stdio: 'inherit' })
const serverOrigin = (process.env.P2P_DIAG_SERVER_ORIGIN ?? '').trim().replace(/\/+$/, '')
const buildConfigOut = path.join(cliDistDir, 'cli', 'src', 'buildConfig.js')
fs.writeFileSync(buildConfigOut, `export const BUILTIN_SERVER_ORIGIN = ${JSON.stringify(serverOrigin)}\n`)
fs.chmodSync(path.join(cliDir, 'bin', 'p2p-diag.mjs'), 0o755)
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const files = [
  { archivePath: 'package/package.json', fullPath: path.join(cliDir, 'package.json'), mode: 0o644 },
  ...collectFiles(path.join(cliDir, 'bin'), 'package/bin'),
  ...collectFiles(cliDistDir, 'package/dist'),
]
const tarball = buildTarball(files)
fs.writeFileSync(outFile, tarball)
console.log(`Packed CLI v${TOOL_VERSION} (${files.length} files, ${tarball.length} bytes) -> ${outFile}`)
