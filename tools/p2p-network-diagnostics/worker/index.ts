import { handleDiagRequest } from './diagApi.ts'
import type { DiagHubNamespaceLike } from './diagApi.ts'
import { P2pDiagHub } from './diagHub.ts'

export { P2pDiagHub }

interface LocalEnv {
  P2P_DIAG_HUB: DiagHubNamespaceLike
}

export default {
  async fetch(request: Request, env: LocalEnv) {
    return await handleDiagRequest(request, { hub: env.P2P_DIAG_HUB }) ?? new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<LocalEnv>
