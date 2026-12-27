import { areCandidatesCompatible, normalizePairKey, normalizePathKey, orderedMembers } from '../shared/protocol.ts'
import type { Candidate } from '../shared/protocol.ts'
import type { ProbePathRow } from './hubQueries.ts'

export interface PlannedPath {
  pathKey: string
  pairKey: string
  memberA: string
  memberB: string
  candidateAId: string
  candidateBId: string
}

/**
 * Exhaustively generates every compatible (same address family) candidate path
 * for a pair of members, without early stopping.
 */
export function buildCompatiblePaths(
  memberIdOne: string,
  candidatesOne: readonly Candidate[],
  memberIdTwo: string,
  candidatesTwo: readonly Candidate[],
): PlannedPath[] {
  const [memberA, memberB] = orderedMembers(memberIdOne, memberIdTwo)
  const listA = memberA === memberIdOne ? candidatesOne : candidatesTwo
  const listB = memberB === memberIdOne ? candidatesOne : candidatesTwo
  const pairKey = normalizePairKey(memberA, memberB)
  const seen = new Set<string>()
  const planned: PlannedPath[] = []

  for (const candA of listA) {
    for (const candB of listB) {
      if (!areCandidatesCompatible(candA, candB)) continue
      const pathKey = normalizePathKey(memberA, candA.candidateId, memberB, candB.candidateId)
      if (seen.has(pathKey)) continue
      seen.add(pathKey)
      planned.push({
        pathKey,
        pairKey,
        memberA,
        memberB,
        candidateAId: candA.candidateId,
        candidateBId: candB.candidateId,
      })
    }
  }
  return planned
}

/**
 * Round-robin fair scheduler selecting queued paths to start without exceeding
 * maxConcurrencyPerDevice on either endpoint.
 */
export function selectNextPathsToRun(
  paths: readonly ProbePathRow[],
  onlineMemberIds: ReadonlySet<string>,
  maxConcurrencyPerDevice: number,
): ProbePathRow[] {
  const activeCount = new Map<string, number>()
  const pairBuckets = new Map<string, ProbePathRow[]>()

  for (const path of paths) {
    if (path.state === 'running') {
      activeCount.set(path.member_a, (activeCount.get(path.member_a) ?? 0) + 1)
      activeCount.set(path.member_b, (activeCount.get(path.member_b) ?? 0) + 1)
      continue
    }
    if (path.state !== 'queued') continue
    if (!onlineMemberIds.has(path.member_a) || !onlineMemberIds.has(path.member_b)) continue
    let bucket = pairBuckets.get(path.pair_key)
    if (!bucket) {
      bucket = []
      pairBuckets.set(path.pair_key, bucket)
    }
    bucket.push(path)
  }

  for (const bucket of pairBuckets.values()) {
    bucket.sort((a, b) => (a.queued_at ?? 0) - (b.queued_at ?? 0) || a.path_key.localeCompare(b.path_key))
  }

  const pairKeys = [...pairBuckets.keys()].sort()
  const selected: ProbePathRow[] = []
  let progressed = true

  while (progressed && pairKeys.length > 0) {
    progressed = false
    for (let i = 0; i < pairKeys.length; i += 1) {
      const bucket = pairBuckets.get(pairKeys[i]!)!
      const candidateIndex = bucket.findIndex((path) => {
        const countA = activeCount.get(path.member_a) ?? 0
        const countB = activeCount.get(path.member_b) ?? 0
        return countA < maxConcurrencyPerDevice && countB < maxConcurrencyPerDevice
      })
      if (candidateIndex < 0) continue
      const [chosen] = bucket.splice(candidateIndex, 1)
      selected.push(chosen!)
      activeCount.set(chosen!.member_a, (activeCount.get(chosen!.member_a) ?? 0) + 1)
      activeCount.set(chosen!.member_b, (activeCount.get(chosen!.member_b) ?? 0) + 1)
      progressed = true
    }
  }

  return selected
}
