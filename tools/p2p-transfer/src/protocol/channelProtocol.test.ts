import { describe, expect, it } from 'vitest'
import {
  MAX_CHAT_TEXT_BYTES,
  parseControlMessage,
  safeDownloadMimeType,
  sanitizeFileName,
} from './channelProtocol.ts'

describe('channelProtocol', () => {
  it('rejects malformed file-offer sizes and invalid offsets', () => {
    expect(parseControlMessage(JSON.stringify({
      type: 'file-offer',
      fileId: 'f1',
      transferTag: 1,
      name: 'a.bin',
      size: null,
      mimeType: 'application/octet-stream',
      chunkSize: 65536,
      sentAt: 1,
    }))).toBeNull()

    expect(parseControlMessage(JSON.stringify({
      type: 'file-offer',
      fileId: 'f1',
      transferTag: 1,
      name: 'a.bin',
      size: '100',
      mimeType: 'application/octet-stream',
      chunkSize: 65536,
      sentAt: 1,
    }))).toBeNull()

    expect(parseControlMessage(JSON.stringify({
      type: 'file-accept',
      fileId: 'f1',
      offset: -5,
    }))).toBeNull()

    expect(parseControlMessage(JSON.stringify({
      type: 'sync-state',
      receiving: [{ fileId: 'f1', receivedBytes: 1.5 }],
    }))).toBeNull()

    expect(parseControlMessage(JSON.stringify({
      type: 'chat',
      id: 'c1',
      text: 'x'.repeat(MAX_CHAT_TEXT_BYTES + 1),
      sentAt: 1,
    }))).toBeNull()
  })

  it('accepts valid control messages', () => {
    const parsed = parseControlMessage(JSON.stringify({
      type: 'file-ack',
      fileId: 'f1',
      receivedBytes: 1024,
    }))
    expect(parsed).toEqual({ type: 'file-ack', fileId: 'f1', receivedBytes: 1024 })
  })

  it('sanitizes filenames including BiDi controls and forces octet-stream for downloaded blobs', () => {
    expect(sanitizeFileName('../../evil/report\x00.pdf')).toBe('_.._evil_report.pdf')
    expect(sanitizeFileName('photo\u202Egpj.exe')).toBe('photogpj.exe')
    expect(sanitizeFileName('...hidden.txt')).toBe('hidden.txt')
    expect(sanitizeFileName('   ')).toBe('download.bin')

    expect(safeDownloadMimeType('text/html; charset=utf-8')).toBe('application/octet-stream')
    expect(safeDownloadMimeType('IMAGE/SVG+XML')).toBe('application/octet-stream')
    expect(safeDownloadMimeType('application/javascript')).toBe('application/octet-stream')
    expect(safeDownloadMimeType('text/xml')).toBe('application/octet-stream')
    expect(safeDownloadMimeType('application/pdf')).toBe('application/octet-stream')
  })
})
