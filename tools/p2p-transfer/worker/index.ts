import { handleSignalingRequest } from './signalingApi.ts'
import type { SignalingNamespaceLike } from './signalingApi.ts'
import { P2pSignalingHub } from './signalingHub.ts'

export { P2pSignalingHub }

interface LocalEnv {
  P2P_SIGNALING: SignalingNamespaceLike
}

export default {
  async fetch(request: Request, env: LocalEnv) {
    return await handleSignalingRequest(request, { hub: env.P2P_SIGNALING }) ?? new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<LocalEnv>
