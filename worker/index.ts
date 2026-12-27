import { handlePersonaRequest } from '../tools/random-persona-generator/worker/personaApi.ts'
import { handleSignalingRequest } from '../tools/p2p-transfer/worker/signalingApi.ts'
import { P2pSignalingHub } from '../tools/p2p-transfer/worker/signalingHub.ts'
import { handleDiagRequest } from '../tools/p2p-network-diagnostics/worker/diagApi.ts'
import { P2pDiagHub } from '../tools/p2p-network-diagnostics/worker/diagHub.ts'

export { P2pSignalingHub, P2pDiagHub }

export default {
  async fetch(request: Request, env: Env) {
    return await handlePersonaRequest(request, { database: env.PERSONAS_DB, datasetVersion: env.PERSONA_DATASET_VERSION })
      ?? await handleSignalingRequest(request, { hub: env.P2P_SIGNALING })
      ?? await handleDiagRequest(request, { hub: env.P2P_DIAG_HUB })
      ?? env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
