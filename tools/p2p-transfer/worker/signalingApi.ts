import { apiPrefix, hubInstanceName } from '../src/protocol/signalingTypes.ts'
import { SECURITY_HEADERS } from './signalingHubHelpers.ts'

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
        ...SECURITY_HEADERS,
      },
    },
  )
}

function forbiddenOriginResponse(): Response {
  return new Response(
    JSON.stringify({ error: 'FORBIDDEN_ORIGIN', message: '拒绝跨站信令请求。' }),
    {
      status: 403,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...SECURITY_HEADERS,
      },
    },
  )
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]') return true
  const parts = lower.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false
  const [a, b] = parts.map(Number)
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b! >= 16 && b! <= 31)
}

export function isAllowedSignalingOrigin(request: Request, url: URL): boolean {
  if (request.headers.get('sec-fetch-site')?.trim().toLowerCase() === 'cross-site') return false
  const origin = request.headers.get('origin')?.trim()
  if (!origin) return true
  let originUrl: URL
  try {
    originUrl = new URL(origin)
  } catch {
    return false
  }
  if (originUrl.origin === url.origin) return true
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
    return isPrivateOrLoopbackHost(originUrl.hostname)
  }
  return false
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

  if (!isAllowedSignalingOrigin(request, url)) {
    return forbiddenOriginResponse()
  }

  const strippedPath = url.pathname.slice(apiPrefix.length) || '/'
  const internalUrl = new URL(`https://p2p-signaling.internal${strippedPath}${url.search}`)
  const headers = new Headers(request.headers)
  headers.delete('cookie')
  headers.delete('authorization')
  headers.delete('x-forwarded-for')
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
