import type { DirectionMetrics, ProbePathSnapshot } from './protocol.ts'

export interface PacketArrivalSample {
  seq: number
  sendMonotonicUs: bigint
  recvMonotonicUs: bigint
}

export interface JitterSummary {
  jitterAvgMs: number | null
  jitterP95Ms: number | null
  jitterPeakMs: number | null
  jitterSampleCount: number
}

export type PairLatencyStatus = 'has-range' | 'untested' | 'probing' | 'timeout' | 'unreachable'

export interface PairLatencyDisplay {
  status: PairLatencyStatus
  minMs: number | null
  maxMs: number | null
  label: string
  reachableCount: number
  totalCount: number
  completedCount: number
}

export function roundMetric(value: number): number {
  return Math.round(value * 100) / 100
}

export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return roundMetric(sorted[mid]!)
  return roundMetric((sorted[mid - 1]! + sorted[mid]!) / 2)
}

/**
 * Nearest-rank 95th percentile: sorted[ceil(0.95 * n) - 1].
 */
export function computeP95NearestRank(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
  return roundMetric(sorted[index]!)
}

/**
 * One-way jitter computed strictly from adjacent in-order arrivals (seq[i] === seq[i-1] + 1).
 * Unknown inter-host clock offset cancels out in the double difference.
 */
export function computeDirectionJitter(samples: readonly PacketArrivalSample[]): JitterSummary {
  const diffsMs: number[] = []
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1]!
    const curr = samples[i]!
    if (curr.seq !== prev.seq + 1) continue
    const recvDeltaUs = curr.recvMonotonicUs - prev.recvMonotonicUs
    const sendDeltaUs = curr.sendMonotonicUs - prev.sendMonotonicUs
    const absDiffUs = recvDeltaUs >= sendDeltaUs
      ? recvDeltaUs - sendDeltaUs
      : sendDeltaUs - recvDeltaUs
    diffsMs.push(Number(absDiffUs) / 1000)
  }
  if (diffsMs.length === 0) {
    return {
      jitterAvgMs: null,
      jitterP95Ms: null,
      jitterPeakMs: null,
      jitterSampleCount: 0,
    }
  }
  const sum = diffsMs.reduce((acc, value) => acc + value, 0)
  let peak = diffsMs[0]!
  for (let i = 1; i < diffsMs.length; i += 1) {
    if (diffsMs[i]! > peak) peak = diffsMs[i]!
  }
  return {
    jitterAvgMs: roundMetric(sum / diffsMs.length),
    jitterP95Ms: computeP95NearestRank(diffsMs),
    jitterPeakMs: roundMetric(peak),
    jitterSampleCount: diffsMs.length,
  }
}

export function computeLossRate(sentCount: number, receivedCount: number): number | null {
  if (sentCount <= 0) return null
  const clampedReceived = Math.max(0, Math.min(sentCount, receivedCount))
  return Math.round(((sentCount - clampedReceived) / sentCount) * 10_000) / 10_000
}

export function createEmptyDirectionMetrics(): DirectionMetrics {
  return {
    rttP50Ms: null,
    sentCount: 0,
    receivedCount: 0,
    lossRate: null,
    jitterAvgMs: null,
    jitterP95Ms: null,
    jitterPeakMs: null,
    jitterSampleCount: 0,
  }
}

export function formatLatencyMs(value: number): string {
  return `${value.toFixed(1)} ms`
}

export function formatLossRate(lossRate: number | null): string {
  if (lossRate === null) return '待上报'
  return `${(lossRate * 100).toFixed(1)}%`
}

export function formatJitterMs(value: number | null): string {
  if (value === null) return '样本不足'
  return `${value.toFixed(2)} ms`
}

/**
 * Computes the pair-level typical latency range from all reachable paths'
 * non-null directional P50 RTT values (aToB.rttP50Ms and bToA.rttP50Ms).
 * Never emits placeholder numbers for untested, probing, timeout, or unreachable pairs.
 */
export function computePairLatencyDisplay(paths: readonly ProbePathSnapshot[]): PairLatencyDisplay {
  const totalCount = paths.length
  if (totalCount === 0) {
    return { status: 'untested', minMs: null, maxMs: null, label: '未测试', reachableCount: 0, totalCount: 0, completedCount: 0 }
  }

  let reachableCount = 0
  let reachablePendingPeer = 0
  let activeCount = 0
  let timeoutCount = 0
  let completedCount = 0
  const rtts: number[] = []

  for (const path of paths) {
    if (path.state === 'queued' || path.state === 'running') {
      activeCount += 1
      if (path.aToB?.rttP50Ms !== null && path.aToB?.rttP50Ms !== undefined) rtts.push(path.aToB.rttP50Ms)
      if (path.bToA?.rttP50Ms !== null && path.bToA?.rttP50Ms !== undefined) rtts.push(path.bToA.rttP50Ms)
      continue
    }
    if (path.state === 'pending' || path.state === 'cancelled') continue
    completedCount += 1
    if (path.state === 'timeout') timeoutCount += 1
    if (path.state === 'reachable') {
      reachableCount += 1
      if (path.aToB === null || path.bToA === null) reachablePendingPeer += 1
      if (path.aToB?.rttP50Ms !== null && path.aToB?.rttP50Ms !== undefined) rtts.push(path.aToB.rttP50Ms)
      if (path.bToA?.rttP50Ms !== null && path.bToA?.rttP50Ms !== undefined) rtts.push(path.bToA.rttP50Ms)
    }
  }

  if (rtts.length > 0) {
    const minMs = Math.min(...rtts)
    const maxMs = Math.max(...rtts)
    const label = Math.abs(maxMs - minMs) < 0.05
      ? formatLatencyMs(minMs)
      : `${minMs.toFixed(1)} – ${maxMs.toFixed(1)} ms`
    return { status: 'has-range', minMs, maxMs, label, reachableCount, totalCount, completedCount }
  }

  if (activeCount > 0 || reachablePendingPeer > 0) {
    return { status: 'probing', minMs: null, maxMs: null, label: '探测中', reachableCount, totalCount, completedCount }
  }
  if (completedCount === 0) {
    return { status: 'untested', minMs: null, maxMs: null, label: '未测试', reachableCount: 0, totalCount, completedCount: 0 }
  }
  if (timeoutCount === completedCount) {
    return { status: 'timeout', minMs: null, maxMs: null, label: '超时', reachableCount: 0, totalCount, completedCount }
  }
  return { status: 'unreachable', minMs: null, maxMs: null, label: '全部未测通', reachableCount: 0, totalCount, completedCount }
}
