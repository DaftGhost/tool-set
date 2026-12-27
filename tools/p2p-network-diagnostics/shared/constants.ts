export const API_PREFIX = '/tools/p2p-network-diagnostics/api'
export const CLI_ASSET_PREFIX = '/tools/p2p-network-diagnostics/cli'
export const TOOL_VERSION = '0.1.0'
export const CLI_TARBALL_NAME = `p2p-network-diagnostics-cli-${TOOL_VERSION}.tgz`
export const HUB_INSTANCE_NAME = 'global-diag-hub'

export const DEFAULT_MAX_ROOMS = 5
export const DEFAULT_MAX_MEMBERS = 8
export const DEFAULT_MAX_CONCURRENCY_PER_DEVICE = 2
export const ROOM_MAX_TTL_MS = 2 * 60 * 60 * 1000
export const ROOM_EMPTY_TTL_MS = 5 * 60 * 1000
export const ROOM_IDLE_TTL_MS = ROOM_EMPTY_TTL_MS
export const WS_HEARTBEAT_INTERVAL_MS = 30_000
export const REJOIN_GRACE_MS = 30 * 1000

export const PROBE_PACKET_COUNT = 300
export const PROBE_PAYLOAD_MIN = 64
export const PROBE_PAYLOAD_MAX = 256
export const PROBE_INTERVAL_MIN_MS = 10
export const PROBE_INTERVAL_MAX_MS = 30
export const PROBE_PACKET_TIMEOUT_MS = 1000
export const CONNECTIVITY_INTERVAL_MS = 200
export const CONNECTIVITY_TIMEOUT_MS = 5000
export const PATH_HARD_TIMEOUT_MS = 30_000
export const DONE_TIMEOUT_MS = 1200

export const STUN_SERVERS: readonly { host: string; port: number }[] = [
  { host: 'stun.cloudflare.com', port: 3478 },
]

export const WS_WEB_SUBPROTOCOL = 'p2p-diag-web.v1'
export const WS_AUTH_PROTOCOL_PREFIX = 'token.'
export const MAX_WS_MESSAGE_BYTES = 64 * 1024

export const CREATE_ROOM_RATE_LIMIT = { max: 20, windowMs: 60_000 }
export const JOIN_ROOM_RATE_LIMIT = { max: 40, windowMs: 60_000 }
export const AUTH_FAILURE_RATE_LIMIT = { max: 20, windowMs: 60_000 }
export const RATE_EVENT_RETENTION_MS = 5 * 60 * 1000

export const AVATAR_COLOR_COUNT = 16

const PAYLOAD_SEED = 0x50325044

/**
 * Generates a deterministic payload size sequence in [min, max] using Mulberry32.
 * Every candidate path uses this exact same sequence so results stay comparable.
 */
export function generateDeterministicPayloadSizes(
  count = PROBE_PACKET_COUNT,
  minBytes = PROBE_PAYLOAD_MIN,
  maxBytes = PROBE_PAYLOAD_MAX,
  seed = PAYLOAD_SEED,
): number[] {
  const span = maxBytes - minBytes + 1
  const sizes: number[] = []
  let state = seed >>> 0
  for (let i = 0; i < count; i += 1) {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const unit = ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    sizes.push(minBytes + Math.floor(unit * span))
  }
  return sizes
}
