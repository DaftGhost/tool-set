import { describe, expect, it } from 'vitest'
import { buildCliCommand, normalizeDeviceName, normalizePairKey, normalizePathKey, parseCliMessage } from './protocol.ts'

describe('shared protocol helpers and validation', () => {
  it('normalizes pair keys, path keys, and device names consistently', () => {
    expect(normalizePairKey('b', 'a')).toBe('a|b')
    expect(normalizePairKey('a', 'b')).toBe('a|b')
    expect(normalizePathKey('b', 'c2', 'a', 'c1')).toBe('a:c1|b:c2')
    expect(normalizeDeviceName('  My   MacBook-Pro  ')).toBe('my macbook-pro')
    expect(normalizeDeviceName('   ')).toBeNull()
  })

  it('builds a ready-to-run npx command referencing the versioned tarball', () => {
    const command = buildCliCommand('https://tools.example.com/', 'r_abc123', 'tok_xyz')
    expect(command).toBe(
      'npx --yes https://tools.example.com/tools/p2p-network-diagnostics/cli/p2p-network-diagnostics-cli-0.1.0.tgz --room r_abc123 --token tok_xyz --server https://tools.example.com',
    )
  })

  it('rejects prototype keys and malformed CLI messages', () => {
    expect(parseCliMessage('{"type":"path_result","pathKey":"p","sessionId":"s","generation":1,"outcome":"__proto__"}', 'm1')).toBeNull()
    expect(parseCliMessage('not json', 'm1')).toBeNull()
    const valid = parseCliMessage(JSON.stringify({
      type: 'candidates_update',
      generation: 2,
      candidates: [
        {
          candidateId: 'cand-1',
          ip: '192.168.1.10',
          port: 40000,
          family: 4,
          kind: 'physical',
          networkLabel: 'eth0',
        },
        {
          candidateId: 'bad',
          ip: '192.168.1.10',
          port: 40000,
          family: 4,
          kind: 'toString',
          networkLabel: 'bad',
        },
      ],
    }), 'm1')
    expect(valid?.type).toBe('candidates_update')
    if (valid?.type === 'candidates_update') {
      expect(valid.candidates).toHaveLength(1)
      expect(valid.candidates[0]?.memberId).toBe('m1')
      expect(valid.candidates[0]?.generation).toBe(2)
    }
  })
})
