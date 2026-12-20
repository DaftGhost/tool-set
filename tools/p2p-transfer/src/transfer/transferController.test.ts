import { describe, expect, it, vi } from 'vitest'
import { FILE_CHUNK_SIZE, MAX_FILE_SIZE_BYTES } from '../protocol/channelProtocol.ts'
import type { FileTimelineItem } from './transferController.ts'
import { TransferController } from './transferController.ts'

function createLinkedPair() {
  let dropNextBinaryCount = 0
  let onMessageA: (data: string | ArrayBuffer) => void = () => {}
  let onMessageB: (data: string | ArrayBuffer) => void = () => {}
  const noticesA: string[] = []
  const noticesB: string[] = []
  let open = false
  let binarySentByA = 0

  const transportA = {
    sendText: (text: string) => {
      if (!open) return false
      queueMicrotask(() => onMessageB(text))
      return true
    },
    sendBinary: (buffer: ArrayBuffer) => {
      if (!open) return false
      binarySentByA += 1
      if (dropNextBinaryCount > 0) {
        dropNextBinaryCount -= 1
        return false
      }
      queueMicrotask(() => onMessageB(buffer))
      return true
    },
    getBufferedAmount: () => 0,
    waitForBufferedLow: async () => {},
  }

  const transportB = {
    sendText: (text: string) => {
      if (!open) return false
      queueMicrotask(() => onMessageA(text))
      return true
    },
    sendBinary: (buffer: ArrayBuffer) => {
      if (!open) return false
      queueMicrotask(() => onMessageA(buffer))
      return true
    },
    getBufferedAmount: () => 0,
    waitForBufferedLow: async () => {},
  }

  const controllerA = new TransferController(transportA, () => {}, (msg) => noticesA.push(msg))
  const controllerB = new TransferController(transportB, () => {}, (msg) => noticesB.push(msg))
  onMessageA = (data) => controllerA.handleMessage(data)
  onMessageB = (data) => controllerB.handleMessage(data)

  return {
    controllerA,
    controllerB,
    noticesA,
    noticesB,
    getBinarySentByA: () => binarySentByA,
    openChannel(isReconnect = false) {
      open = true
      controllerA.handleChannelOpen(isReconnect)
      controllerB.handleChannelOpen(isReconnect)
    },
    closeChannel() {
      open = false
      controllerA.handleChannelClose()
      controllerB.handleChannelClose()
    },
    failNextBinary(count = 1) {
      dropNextBinaryCount = count
    },
  }
}

async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)))
  }
}

describe('TransferController', () => {
  it('queues chat messages while disconnected and deduplicates on reconnect', async () => {
    const pair = createLinkedPair()
    pair.controllerA.sendChat('hello offline')
    expect(pair.controllerB.getItems()).toHaveLength(0)

    pair.openChannel(false)
    await flush()
    expect(pair.controllerB.getItems()).toHaveLength(1)
    expect(pair.controllerA.getItems()[0]).toMatchObject({ kind: 'chat', delivery: 'sent' })

    // Reopen again and make sure peer never duplicates
    pair.controllerA.handleChannelOpen(true)
    await flush()
    expect(pair.controllerB.getItems()).toHaveLength(1)
  })

  it('rejects files over 256 MB on sender and receiver', async () => {
    const pair = createLinkedPair()
    pair.openChannel(false)

    const oversized = { name: 'huge.bin', size: MAX_FILE_SIZE_BYTES + 1, type: 'application/octet-stream' } as File
    expect(pair.controllerA.queueFile(oversized)).toBe(false)
    expect(pair.noticesA[0]).toContain('256 MB')

    pair.controllerB.handleMessage(JSON.stringify({
      type: 'file-offer',
      fileId: 'bad-id',
      transferTag: 99,
      name: 'huge.bin',
      size: MAX_FILE_SIZE_BYTES + 10,
      mimeType: 'application/octet-stream',
      chunkSize: FILE_CHUNK_SIZE,
      sentAt: Date.now(),
    }))
    await flush()
    expect(pair.controllerB.getItems()).toHaveLength(0)
    expect(pair.noticesB[0]).toContain('256 MB')
  })

  it('waits for receiver acceptance before sending any file chunks and completes transfer', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:mock-url', revokeObjectURL: () => {} })
    try {
      const pair = createLinkedPair()
      pair.openChannel(false)
      const data = new Uint8Array(FILE_CHUNK_SIZE * 2 + 123).fill(7)
      const file = new File([data], 'demo.bin', { type: 'application/octet-stream' })

      expect(pair.controllerA.queueFile(file)).toBe(true)
      await flush()
      expect(pair.getBinarySentByA()).toBe(0)

      const offerItem = pair.controllerB.getItems()[0] as FileTimelineItem
      expect(offerItem.status).toBe('pending-approval')

      pair.controllerB.acceptFile(offerItem.fileId)
      await flush(60)

      const sentItem = pair.controllerA.getItems()[0] as FileTimelineItem
      const recvItem = pair.controllerB.getItems()[0] as FileTimelineItem
      expect(sentItem.status).toBe('completed')
      expect(recvItem.status).toBe('completed')
      expect(recvItem.transferredBytes).toBe(data.byteLength)
      expect(recvItem.downloadUrl).toBe('blob:mock-url')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resumes file transfer from byte offset after reconnect without restarting from zero', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:resumed-url', revokeObjectURL: () => {} })
    try {
      const pair = createLinkedPair()
      pair.openChannel(false)
      const data = new Uint8Array(FILE_CHUNK_SIZE * 3 + 50)
      for (let i = 0; i < data.length; i += 1) data[i] = i % 251
      const file = new File([data], 'resume.bin', { type: 'application/octet-stream' })

      pair.controllerA.queueFile(file)
      await flush()
      const offerItem = pair.controllerB.getItems()[0] as FileTimelineItem

      // Simulate disconnect right after accepting first chunk.
      pair.controllerB.acceptFile(offerItem.fileId)
      await flush(3)
      pair.closeChannel()
      await flush()

      const recvPaused = pair.controllerB.getItems()[0] as FileTimelineItem
      expect(recvPaused.transferredBytes).toBeGreaterThanOrEqual(0)
      expect(recvPaused.transferredBytes).toBeLessThan(data.byteLength)

      // Reconnect: receiver emits sync-state with receivedBytes, sender resumes from offset.
      pair.openChannel(true)
      await flush(80)

      const sentDone = pair.controllerA.getItems()[0] as FileTimelineItem
      const recvDone = pair.controllerB.getItems()[0] as FileTimelineItem
      expect(sentDone.status).toBe('completed')
      expect(recvDone.status).toBe('completed')
      expect(recvDone.transferredBytes).toBe(data.byteLength)
      expect(recvDone.downloadUrl).toBe('blob:resumed-url')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not auto-start unapproved pending files on reconnect', async () => {
    const pair = createLinkedPair()
    pair.openChannel(false)
    const data = new Uint8Array(FILE_CHUNK_SIZE).fill(3)
    const file = new File([data], 'pending.bin', { type: 'application/octet-stream' })

    pair.controllerA.queueFile(file)
    await flush()
    expect(pair.getBinarySentByA()).toBe(0)

    pair.closeChannel()
    await flush()
    pair.openChannel(true)
    await flush(20)

    expect(pair.getBinarySentByA()).toBe(0)
    const offerItem = pair.controllerB.getItems()[0] as FileTimelineItem
    expect(offerItem.status).toBe('pending-approval')

    pair.controllerB.acceptFile(offerItem.fileId)
    await flush(30)
    expect(pair.getBinarySentByA()).toBeGreaterThan(0)
  })

  it('keeps sender uncompleted until final file-ack and resumes a dropped tail chunk', async () => {
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:tail-url', revokeObjectURL: () => {} })
    try {
      const pair = createLinkedPair()
      pair.openChannel(false)
      const data = new Uint8Array(FILE_CHUNK_SIZE).fill(9)
      const file = new File([data], 'tail.bin', { type: 'application/octet-stream' })

      pair.controllerA.queueFile(file)
      await flush()
      const offerItem = pair.controllerB.getItems()[0] as FileTimelineItem

      // Accept the file, then drop the single chunk in flight before closing channel.
      pair.failNextBinary(1)
      pair.controllerB.acceptFile(offerItem.fileId)
      await flush(10)
      pair.closeChannel()
      await flush()

      expect((pair.controllerA.getItems()[0] as FileTimelineItem).status).not.toBe('completed')
      expect((pair.controllerB.getItems()[0] as FileTimelineItem).transferredBytes).toBe(0)

      // Reconnect: receiver sends sync-state with receivedBytes: 0, sender retransmits tail chunk and completes on final ack.
      pair.openChannel(true)
      await flush(40)
      expect((pair.controllerA.getItems()[0] as FileTimelineItem).status).toBe('completed')
      expect((pair.controllerB.getItems()[0] as FileTimelineItem).status).toBe('completed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores malformed file-offer with non-numeric size', async () => {
    const pair = createLinkedPair()
    pair.openChannel(false)
    pair.controllerB.handleMessage(JSON.stringify({
      type: 'file-offer',
      fileId: 'bad',
      transferTag: 1,
      name: 'x.bin',
      size: '999999999999',
      mimeType: 'application/octet-stream',
      chunkSize: FILE_CHUNK_SIZE,
      sentAt: Date.now(),
    }))
    await flush()
    expect(pair.controllerB.getItems()).toHaveLength(0)
  })
})
