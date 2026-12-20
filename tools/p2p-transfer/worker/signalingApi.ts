import { apiPrefix, hubInstanceName } from '../src/protocol/signalingTypes.ts'

export interface SignalingHubStub {
  fetch(request: Request): Promise<Response>
}

export interface SignalingNamespaceLike {
  idFromName(name: string): unknown
  get(id: unknown): SignalingHubStub
}

function unavailableResponse(): Response {
  console.error(JSON.stringify({ event: 'p2p_signaling_unavailable', reason: 'P2P_SIGNALING binding is not configured' }))
  return new Response(
    JSON.stringify({ error: 'SIGNALING_UNAVAILABLE', message: '在线配对服务未配置，请稍后再试或使用无服务端手动配对。' }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  )
}

export async function handleSignalingRequest(
  request: Request,
  options: { hub?: SignalingNamespaceLike },
): Promise<Response | null> {
  const url = new URL(request.url)
  if (url.pathname !== apiPrefix && !url.pathname.startsWith(`${apiPrefix}/`)) {
    return null
  }

  if (!options.hub) {
    return unavailableResponse()
  }

  const strippedPath = url.pathname.slice(apiPrefix.length) || '/'
  const internalUrl = new URL(`https://p2p-signaling.internal${strippedPath}${url.search}`)
  const headers = new Headers(request.headers)
  if (!headers.has('cf-connecting-ip')) {
    headers.set('cf-connecting-ip', '127.0.0.1')
  }

  const init: RequestInit = {
    method: request.method,
    headers,
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body
  }

  const stub = options.hub.get(options.hub.idFromName(hubInstanceName))
  return stub.fetch(new Request(internalUrl.toString(), init))
}
