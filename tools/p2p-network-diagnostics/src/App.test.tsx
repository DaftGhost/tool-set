// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemberSnapshot, ProbePathSnapshot, RoomSnapshot } from '../shared/protocol.ts'
import App from './App.tsx'
import { PairList } from './components/PairList.tsx'
import { RoomHeader } from './components/RoomHeader.tsx'
import { TopologyGraph } from './components/TopologyGraph.tsx'
import { applyServerMessage } from './hooks/useRoomSession.ts'

afterEach(cleanup)

const memberA: MemberSnapshot = {
  memberId: 'm_a',
  displayName: 'Alice',
  avatarColorIndex: 0,
  deviceName: 'pc-a',
  cliConnected: true,
  cliVersion: '0.1.0',
  lastCliSeenAt: 1000,
  joinedAt: 1000,
}

const memberB: MemberSnapshot = {
  memberId: 'm_b',
  displayName: 'Bob',
  avatarColorIndex: 1,
  deviceName: 'pc-b',
  cliConnected: false,
  cliVersion: '0.1.0',
  lastCliSeenAt: 2000,
  joinedAt: 1500,
}

const reachablePath: ProbePathSnapshot = {
  pathKey: 'm_a:c1|m_b:c1',
  pairKey: 'm_a|m_b',
  memberA: 'm_a',
  memberB: 'm_b',
  candidateAId: 'c1',
  candidateBId: 'c1',
  candidateA: { candidateId: 'c1', memberId: 'm_a', generation: 1, ip: '192.168.1.2', port: 40001, family: 4, kind: 'physical', networkLabel: 'eth0' },
  candidateB: { candidateId: 'c1', memberId: 'm_b', generation: 1, ip: '100.64.0.9', port: 40002, family: 4, kind: 'virtual-lan', networkLabel: 'Tailscale (tailscale0)' },
  generation: 1,
  sessionId: '0123456789abcdef',
  state: 'reachable',
  phase: null,
  startedAt: 1000,
  finishedAt: 7000,
  aToB: { rttP50Ms: 18.2, sentCount: 300, receivedCount: 298, lossRate: 0.0067, jitterAvgMs: 1.1, jitterP95Ms: 2.3, jitterPeakMs: 5.4, jitterSampleCount: 296 },
  bToA: { rttP50Ms: 24.5, sentCount: 300, receivedCount: 300, lossRate: 0, jitterAvgMs: 0.9, jitterP95Ms: 1.8, jitterPeakMs: 3.1, jitterSampleCount: 299 },
  errorReason: null,
}

describe('P2P network diagnostics Web UI', () => {
  it('keeps member data when CLI goes offline and removes it immediately when member leaves', () => {
    const initial: RoomSnapshot = {
      roomMeta: { roomId: 'r_test', maxMembers: 8, maxConcurrencyPerDevice: 2, createdAt: 1, updatedAt: 1, lastActiveAt: 1, expiresAt: 300_001 },
      selfMemberId: 'm_a',
      members: [memberA, { ...memberB, cliConnected: true }],
      pairs: [{ pairKey: 'm_a|m_b', memberA: 'm_a', memberB: 'm_b', paths: [reachablePath] }],
    }
    const afterCliOffline = applyServerMessage(initial, {
      type: 'member_cli_status',
      memberId: 'm_b',
      cliConnected: false,
      lastCliSeenAt: 9999,
      deviceName: 'pc-b',
    })
    expect(afterCliOffline?.members).toHaveLength(2)
    expect(afterCliOffline?.pairs).toHaveLength(1)

    const afterLeave = applyServerMessage(afterCliOffline, { type: 'member_left', memberId: 'm_b' })
    expect(afterLeave?.members).toHaveLength(1)
    expect(afterLeave?.pairs).toHaveLength(0)
  })

  it('shows latency range when collapsed and reveals symmetric directional metrics on expand', async () => {
    const user = userEvent.setup()
    const onRetestPair = vi.fn()
    render(
      <PairList
        selfMemberId="m_a"
        selectedMember={memberA}
        members={[memberA, memberB]}
        pairs={[{ pairKey: 'm_a|m_b', memberA: 'm_a', memberB: 'm_b', paths: [reachablePath] }]}
        onRetestPair={onRetestPair}
      />,
    )
    expect(screen.getByText('18.2 – 24.5 ms')).toBeInTheDocument()
    expect(screen.queryByText(/抖动：/)).not.toBeInTheDocument()
    expect(screen.queryByText('192.168.1.2:40001')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Bob/ }))
    expect(screen.getByText('192.168.1.2:40001')).toBeInTheDocument()
    expect(screen.getByText('Tailscale (tailscale0)')).toBeInTheDocument()
    expect(screen.getByText('RTT P50：18.2 ms')).toBeInTheDocument()
    expect(screen.getByText('RTT P50：24.5 ms')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重测此配对' })).toBeDisabled()
  })

  it('enables pair retest only when viewing self with both CLIs online', async () => {
    const user = userEvent.setup()
    const onlineB = { ...memberB, cliConnected: true }
    const { rerender } = render(
      <PairList
        selfMemberId="m_a"
        selectedMember={memberA}
        members={[memberA, onlineB]}
        pairs={[{ pairKey: 'm_a|m_b', memberA: 'm_a', memberB: 'm_b', paths: [reachablePath] }]}
        onRetestPair={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Bob/ }))
    expect(screen.getByRole('button', { name: '重测此配对' })).toBeEnabled()

    rerender(
      <PairList
        selfMemberId="m_a"
        selectedMember={onlineB}
        members={[memberA, onlineB]}
        pairs={[{ pairKey: 'm_a|m_b', memberA: 'm_a', memberB: 'm_b', paths: [reachablePath] }]}
        onRetestPair={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: /Alice/ }))
    expect(screen.queryByRole('button', { name: '重测此配对' })).not.toBeInTheDocument()
  })

  it('switches selected member in TopologyGraph and supports inline rename without N/8', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onRename = vi.fn(async () => null)
    render(
      <>
        <RoomHeader
          session={{ roomId: 'r_abc', memberId: 'm_a', displayName: 'Alice', webToken: 'w', cliCommand: 'npx test', maxMembers: 8, expiresAt: 1 }}
          memberCount={2}
          selfCliConnected={true}
          onRenameSelf={onRename}
          onRetestAll={vi.fn()}
          onLeave={vi.fn()}
        />
        <TopologyGraph
          members={[memberA, memberB]}
          pairs={[]}
          selfMemberId="m_a"
          selectedMemberId="m_a"
          onSelectMember={onSelect}
        />
      </>,
    )
    expect(screen.getByText('房间号')).toBeInTheDocument()
    expect(screen.getByText('r_abc')).toBeInTheDocument()
    expect(screen.getByText('当前成员')).toBeInTheDocument()
    expect(screen.getByText('2 人')).toBeInTheDocument()
    expect(screen.getByText('昵称')).toBeInTheDocument()
    expect(screen.getByText('本机 CLI')).toBeInTheDocument()
    expect(screen.getByText('已连接')).toBeInTheDocument()
    expect(screen.queryByText('2/8')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '关闭房间' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /昵称.*Alice.*编辑/ }))
    const input = screen.getByLabelText('编辑昵称')
    await user.clear(input)
    await user.type(input, 'Alice-PC')
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(onRename).toHaveBeenCalledWith('Alice-PC')
    await user.click(screen.getByRole('button', { name: /Bob/ }))
    expect(onSelect).toHaveBeenCalledWith('m_b')
  })

  it('renders a minimal lobby with prefilled editable nickname and no explanatory copy', async () => {
    const user = userEvent.setup()
    render(<App />)
    const nicknameInput = screen.getByLabelText('昵称') as HTMLInputElement
    expect(nicknameInput.value.length).toBeGreaterThan(0)
    await user.clear(nicknameInput)
    await user.type(nicknameInput, 'Custom-PC')
    expect(nicknameInput.value).toBe('Custom-PC')
    expect(screen.getByRole('button', { name: '创建房间' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '创建诊断房间' })).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('输入房间 ID')).toBeInTheDocument()
    expect(screen.queryByText(/面向游戏联机前/)).not.toBeInTheDocument()
  })
})
