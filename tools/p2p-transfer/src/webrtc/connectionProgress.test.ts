import { describe, expect, it } from 'vitest'
import { ConnectionProgressTracker } from './connectionProgress.ts'

describe('ConnectionProgressTracker', () => {
  it('tracks all 4 online steps symmetrically on A and B with live candidate counts', () => {
    const trackerA = new ConnectionProgressTracker()
    trackerA.reset('online', 'A')
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['active', 'pending', 'pending', 'pending'])
    expect(trackerA.snapshot().steps[0]?.detail).toContain('正在连接配对服务')

    trackerA.setSignalingOpen(true)
    expect(trackerA.snapshot().steps[0]?.detail).toContain('等待对方扫码')

    trackerA.setPeerOnline(true)
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'active', 'pending', 'pending'])
    expect(trackerA.snapshot().steps[1]?.detail).toContain('邀请')

    trackerA.markOfferExchanged()
    expect(trackerA.snapshot().steps[1]?.detail).toContain('等待对方加密应答')

    trackerA.markAnswerExchanged()
    trackerA.setCandidateCounts(2, 3)
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'active', 'pending'])
    expect(trackerA.snapshot().steps[2]?.detail).toContain('本机 2 个地址 · 对方 3 个地址')

    trackerA.setIceState('checking')
    expect(trackerA.snapshot().steps[2]?.detail).toContain('正在逐一探测')

    trackerA.setIceState('connected')
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'active'])
    expect(trackerA.snapshot().steps[3]?.detail).toContain('DTLS')

    trackerA.setChannelOpen()
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'done'])

    // Peer B sees symmetric statuses
    const trackerB = new ConnectionProgressTracker()
    trackerB.reset('online', 'B')
    trackerB.setSignalingOpen(true)
    trackerB.setPeerOnline(true)
    expect(trackerB.snapshot().steps[1]?.detail).toContain('等待发起方')
    trackerB.markOfferExchanged()
    expect(trackerB.snapshot().steps[1]?.detail).toContain('正在回传加密应答')
    trackerB.markAnswerExchanged()
    expect(trackerB.snapshot().steps[2]?.status).toBe('active')
  })

  it('marks the exact stuck step as failed without losing completed prior steps', () => {
    const tracker = new ConnectionProgressTracker()
    tracker.reset('online', 'A')
    tracker.setSignalingOpen(true)
    tracker.setPeerOnline(true)
    tracker.markOfferExchanged()
    tracker.markAnswerExchanged()
    tracker.setCandidateCounts(1, 4)
    tracker.setIceState('checking')
    tracker.markFailed()

    const snap = tracker.snapshot()
    expect(snap.steps.map((s) => s.status)).toEqual(['done', 'done', 'failed', 'pending'])
    expect(snap.headline).toBe('探测直连路径未成功')
    expect(snap.steps[2]?.detail).toContain('本机 1 个地址 · 对方 4 个地址')
  })

  it('tracks offline A and prevents false scan confirmation on offline B during local ice:checking', () => {
    const trackerA = new ConnectionProgressTracker()
    trackerA.reset('manual', 'A')
    trackerA.setManualGathering()
    expect(trackerA.snapshot().steps[0]?.status).toBe('active')

    trackerA.setCandidateCounts(2, 0)
    trackerA.setManualReady()
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'active', 'pending', 'pending'])

    trackerA.setCandidateCounts(2, 3)
    trackerA.setManualAnswerApplied()
    expect(trackerA.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'active', 'pending'])
    expect(trackerA.snapshot().steps[2]?.detail).toContain('本机 2 个地址 · 对方 3 个地址')

    const trackerB = new ConnectionProgressTracker()
    trackerB.reset('manual', 'B')
    trackerB.setManualGathering()
    trackerB.setCandidateCounts(3, 2)
    trackerB.setManualReady()
    trackerB.setIceState('checking')
    // Must stay waiting for initiator scan even when local Chromium enters checking.
    expect(trackerB.snapshot().steps.map((s) => s.status)).toEqual(['done', 'active', 'pending'])
    expect(trackerB.snapshot().steps[1]?.detail).toContain('请让发起设备扫描上方回执二维码')

    trackerB.setIceState('connected')
    expect(trackerB.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'active'])
    expect(trackerB.snapshot().steps[1]?.detail).toContain('对方已扫码')

    trackerB.setChannelOpen()
    expect(trackerB.snapshot().steps.map((s) => s.status)).toEqual(['done', 'done', 'done'])
  })

  it('reports accurate reconnect sub-stage details', () => {
    const tracker = new ConnectionProgressTracker()
    tracker.reset('online', 'A')
    expect(tracker.reconnectingDetail()).toContain('重连信令')

    tracker.setSignalingOpen(true)
    expect(tracker.reconnectingDetail()).toContain('等待恢复')

    tracker.setPeerOnline(true)
    expect(tracker.reconnectingDetail()).toContain('重新交换加密握手参数')

    tracker.markOfferExchanged()
    tracker.markAnswerExchanged()
    tracker.setCandidateCounts(2, 1)
    expect(tracker.reconnectingDetail()).toContain('本机 2 个地址 · 对方 1 个地址')

    tracker.setIceState('connected')
    expect(tracker.reconnectingDetail()).toContain('重新打开加密通道')
  })
})
