import { normalizeDisplayName } from '../shared/protocol.ts'
import type { MemberRow } from './hubQueries.ts'
import type { DiagHubRuntime } from './hubRuntime.ts'

export function hasDuplicateDisplayName(
  rt: DiagHubRuntime,
  roomId: string,
  displayNameNorm: string,
  excludeMemberId?: string,
): boolean {
  const activeMembers = rt.sql.exec<MemberRow>(
    "SELECT member_id, display_name, display_name_norm FROM members WHERE room_id = ? AND status = 'active'",
    roomId,
  ).toArray()
  return activeMembers.some((member) => {
    if (excludeMemberId && member.member_id === excludeMemberId) return false
    const norm = member.display_name_norm || normalizeDisplayName(member.display_name) || ''
    return norm === displayNameNorm
  })
}

export function renameActiveMember(
  rt: DiagHubRuntime,
  roomId: string,
  memberId: string,
  rawDisplayName: unknown,
): { ok: true; displayName: string } | { ok: false; status: number; error: string; message: string } {
  const trimmed = typeof rawDisplayName === 'string' ? rawDisplayName.trim().slice(0, 24) : ''
  const norm = normalizeDisplayName(trimmed)
  if (!trimmed || !norm) {
    return { ok: false, status: 400, error: 'INVALID_DISPLAY_NAME', message: '昵称不能为空。' }
  }
  if (hasDuplicateDisplayName(rt, roomId, norm, memberId)) {
    return { ok: false, status: 409, error: 'DUPLICATE_DISPLAY_NAME', message: '房间内已有同名成员。' }
  }
  rt.sql.exec(
    'UPDATE members SET display_name = ?, display_name_norm = ?, custom_name = 1 WHERE room_id = ? AND member_id = ?',
    trimmed,
    norm,
    roomId,
    memberId,
  )
  rt.touchRoom(roomId)
  rt.broadcastWeb(roomId, { type: 'member_renamed', memberId, displayName: trimmed })
  rt.sendToCli(roomId, memberId, { type: 'member_renamed', memberId, displayName: trimmed })
  return { ok: true, displayName: trimmed }
}
