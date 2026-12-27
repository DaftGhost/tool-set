import { API_PREFIX, HUB_INSTANCE_NAME } from '../shared/constants.ts'
import { SECURITY_HEADERS } from './hubHelpers.ts'

export interface DiagHubStub {
  fetch(request: Request): Promise<Response>
}

export interface DiagHubNamespaceLike {
  idFromName(name: string): unknown
  get(id: unknown): DiagHubStub
}

function unavailableResponse(): Response {
  console.error(JSON.stringify({ event: 'p2p_diag_unavailable', reason: 'P2P_DIAG_HUB binding is not configured' }))
  return new Response(
    JSON.stringify({ error: 'DIAG_UNAVAILABLE', message: 'P2P 网络诊断服务未配置，请稍后再试。' }),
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
    JSON.stringify({ error: 'FORBIDDEN_ORIGIN', message: '拒绝跨站诊断请求。' }),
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

export function isAllowedDiagOrigin(request: Request, url: URL): boolean {
  if (request.headers.get('sec-fetch-site')?.trim().toLowerCase() === 'cross-site') return false
  const origin = request.headers.get('origin')?.trim()
  // Node.js CLI requests and WebSocket upgrades have no Origin header.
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

export async function handleDiagRequest(
  request: Request,
  options: { hub?: DiagHubNamespaceLike },
): Promise<Response | null> {
  const url = new URL(request.url)
  if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
    return null
  }
  if (!options.hub) return unavailableResponse()
  if (!isAllowedDiagOrigin(request, url)) return forbiddenOriginResponse()

  const strippedPath = url.pathname.slice(API_PREFIX.length) || '/'
  const internalUrl = new URL(`https://p2p-diag.internal${strippedPath}${url.search}`)
  const headers = new Headers(request.headers)
  headers.delete('cookie')
  headers.delete('x-forwarded-for')
  headers.set('x-diag-origin', url.origin)
  if (!headers.has('cf-connecting-ip')) {
    headers.set('cf-connecting-ip', '127.0.0.1')
  }

  const init: RequestInit = { method: request.method, headers }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body
  }
  const stub = options.hub.get(options.hub.idFromName(HUB_INSTANCE_NAME))
  return stub.fetch(new Request(internalUrl.toString(), init))
}
