import { describe, expect, it } from 'vitest'
import { generateDeterministicPayloadSizes, PROBE_PACKET_COUNT, PROBE_PAYLOAD_MAX, PROBE_PAYLOAD_MIN } from './constants.ts'
import { computeDirectionJitter, computeLossRate, computeMedian, computeP95NearestRank, computePairLatencyDisplay } from './metrics.ts'
import type { DirectionMetrics, ProbePathSnapshot } from './protocol.ts'

function makeDirection(overrides: Partial<DirectionMetrics> = {}): DirectionMetrics {
  return {
    rttP50Ms: 20,
    sentCount: 300,
    receivedCount: 300,
    lossRate: 0,
    jitterAvgMs: 1.2,
    jitterP95Ms: 2.5,
    jitterPeakMs: 4,
    jitterSampleCount: 299,
    ...overrides,
  }
}

function makePath(overrides: Partial<ProbePathSnapshot> = {}): ProbePathSnapshot {
  return {
    pathKey: 'a:c1|b:c1',
    pairKey: 'a|b',
    memberA: 'a',
    memberB: 'b',
    candidateA: null,
    candidateB: null,
    candidateAId: 'c1',
    candidateBId: 'c1',
    generation: 1,
    sessionId: '0123456789abcdef',
    state: 'reachable',
    phase: null,
    startedAt: 1,
    finishedAt: 2,
    aToB: makeDirection({ rttP50Ms: 18.2 }),
    bToA: makeDirection({ rttP50Ms: 24.4 }),
    errorReason: null,
    ...overrides,
  }
}

describe('shared metrics and deterministic payload distribution', () => {
  it('generates identical 64-256 byte sequences for every path', () => {
    const first = generateDeterministicPayloadSizes()
    const second = generateDeterministicPayloadSizes()
    expect(first).toHaveLength(PROBE_PACKET_COUNT)
    expect(first).toEqual(second)
    expect(Math.min(...first)).toBeGreaterThanOrEqual(PROBE_PAYLOAD_MIN)
    expect(Math.max(...first)).toBeLessThanOrEqual(PROBE_PAYLOAD_MAX)
    expect(new Set(first).size).toBeGreaterThan(50)
  })

  it('computes median P50 RTT and nearest-rank P95 accurately', () => {
    expect(computeMedian([])).toBeNull()
    expect(computeMedian([30, 10, 20])).toBe(20)
    expect(computeMedian([10, 20, 30, 40])).toBe(25)
    expect(computeP95NearestRank([])).toBeNull()
    expect(computeP95NearestRank(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(19)
  })

  it('computes one-way jitter only from adjacent in-order packets and ignores clock offset', () => {
    const clockOffsetUs = 500_000_000n
    const samples = [
      { seq: 0, sendMonotonicUs: 0n, recvMonotonicUs: clockOffsetUs + 10_000n },
      { seq: 1, sendMonotonicUs: 20_000n, recvMonotonicUs: clockOffsetUs + 32_000n }, // |22 - 20| = 2 ms
      { seq: 3, sendMonotonicUs: 60_000n, recvMonotonicUs: clockOffsetUs + 90_000n }, // gap (2 dropped) -> skipped
      { seq: 4, sendMonotonicUs: 80_000n, recvMonotonicUs: clockOffsetUs + 114_000n }, // |24 - 20| = 4 ms
    ]
    expect(computeDirectionJitter(samples)).toEqual({
      jitterAvgMs: 3,
      jitterP95Ms: 4,
      jitterPeakMs: 4,
      jitterSampleCount: 2,
    })
  })

  it('returns null jitter metrics when there are no adjacent in-order packets', () => {
    expect(computeDirectionJitter([{ seq: 0, sendMonotonicUs: 0n, recvMonotonicUs: 1000n }])).toEqual({
      jitterAvgMs: null,
      jitterP95Ms: null,
      jitterPeakMs: null,
      jitterSampleCount: 0,
    })
  })

  it('computes loss rate from sent and clamped received counts', () => {
    expect(computeLossRate(0, 0)).toBeNull()
    expect(computeLossRate(300, 300)).toBe(0)
    expect(computeLossRate(300, 270)).toBe(0.1)
    expect(computeLossRate(300, 310)).toBe(0)
  })

  it('computes pair latency range without emitting fake numbers for incomplete states', () => {
    expect(computePairLatencyDisplay([]).label).toBe('未测试')
    expect(computePairLatencyDisplay([makePath({ state: 'running', aToB: null, bToA: null })]).label).toBe('探测中')
    expect(computePairLatencyDisplay([makePath({ state: 'timeout', aToB: null, bToA: null })]).label).toBe('超时')
    expect(computePairLatencyDisplay([makePath({ state: 'unreachable', aToB: null, bToA: null })]).label).toBe('全部未测通')
    expect(computePairLatencyDisplay([
      makePath({ state: 'reachable', aToB: makeDirection({ rttP50Ms: null }), bToA: makeDirection({ rttP50Ms: null }) }),
    ]).label).toBe('全部未测通')
    expect(computePairLatencyDisplay([
      makePath({ state: 'reachable', aToB: makeDirection({ rttP50Ms: null }), bToA: null }),
    ]).label).toBe('探测中')

    const range = computePairLatencyDisplay([
      makePath({ aToB: makeDirection({ rttP50Ms: 18.2 }), bToA: makeDirection({ rttP50Ms: 24.4 }) }),
      makePath({ pathKey: 'a:c2|b:c2', aToB: makeDirection({ rttP50Ms: 42.6 }), bToA: makeDirection({ rttP50Ms: 64.5 }) }),
    ])
    expect(range.status).toBe('has-range')
    expect(range.label).toBe('18.2 – 64.5 ms')
  })
})
