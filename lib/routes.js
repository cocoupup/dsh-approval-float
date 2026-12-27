/* Authenticated same-origin HTTP routes that bridge the client plugin to the host toast service. */
import { HttpError } from './service.js'

export const BASE = '/dsh-approval-float'
const MAX_BODY = 64 * 1024

function loopback(host) {
  if (typeof host !== 'string') return false
  try {
    const url = new URL('http://' + host)
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.username === '' && url.password === ''
  } catch { return false }
}

/** The same admission path used by other local plugin routes (kept compatible across host API variants). */
function refusal(req, connection, authentication) {
  try {
    if (!connection || typeof connection.admit !== 'function') return 401
    let useDsh03Auth = false
    if (connection.requestRejection !== undefined) {
      if (typeof connection.requestRejection !== 'function') return 401
      const rejection = connection.requestRejection(req)
      if (rejection !== undefined) { void Promise.resolve(rejection).catch(() => {}); return rejection === 401 ? 401 : 403 }
    } else if (typeof connection.isTrustedRequest === 'function') {
      const trusted = connection.isTrustedRequest(req)
      if (trusted !== true) { void Promise.resolve(trusted).catch(() => {}); return 403 }
      useDsh03Auth = true
    } else {
      return 401
    }
    if (!loopback(req.headers.host)) return 403
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return 403
    if (req.headers.origin) {
      try {
        const origin = new URL(req.headers.origin)
        if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host) return 403
      } catch { return 403 }
    }
    let admission
    try {
      admission = connection.admit(req)
    } catch (error) {
      if (useDsh03Auth && error instanceof Error
        && (error.message.includes('connection:authentication') || error.message.includes('connection.authentication'))
        && error.message.includes('without inject')
        && typeof authentication?.authenticate === 'function') {
        admission = authentication.authenticate(req)
      } else {
        throw error
      }
    }
    void Promise.resolve(admission).catch(() => {})
    if (!admission || typeof admission !== 'object' || 'then' in admission) return 403
    return 'rejection' in admission ? (admission.rejection === 401 ? 401 : 403) : (admission.peer?.principal?.kind === 'owner' ? null : 403)
  } catch { return 403 }
}

function json(res, code, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': bytes.length,
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(bytes)
}

async function readBody(req, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'request-too-large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req) {
  const raw = await readBody(req)
  if (raw.length === 0) return {}
  try { return JSON.parse(raw.toString('utf8')) } catch { throw new HttpError(400, 'invalid-json') }
}

function queryValue(url, name) {
  const value = url.searchParams.get(name)
  return value === null ? undefined : value
}

export function createHandler(service, getConnection, getAuthentication) {
  return async (req, res) => {
    try {
      let denied
      try {
        const connection = getConnection()
        let authentication
        if (connection && connection.requestRejection === undefined && typeof getAuthentication === 'function') {
          try { authentication = getAuthentication() } catch { /* unavailable */ }
        }
        denied = refusal(req, connection, authentication)
      } catch { denied = 403 }
      if (denied) { json(res, denied, { error: 'Unauthorized request' }); return }

      const url = new URL(req.url || '/', 'http://localhost')
      const route = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : undefined
      if (route === undefined) { json(res, 404, { error: 'Not found' }); return }
      const method = req.method || 'GET'

      if (method === 'GET' && route === '/health') {
        json(res, 200, { ok: true, available: service.available() })
        return
      }
      if (method === 'POST' && route === '/context') {
        await readBody(req, 1024)
        json(res, 200, await service.context())
        return
      }
      if (method === 'POST' && route === '/start') {
        const payload = await readJson(req)
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid request')
        const started = service.start(payload.clientId, payload.card)
        json(res, 200, { ok: true, ...started })
        return
      }
      if (method === 'GET' && route === '/result') {
        json(res, 200, service.result(queryValue(url, 'clientId'), queryValue(url, 'key')))
        return
      }
      if (method === 'POST' && route === '/cancel') {
        const payload = await readJson(req)
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid request')
        json(res, 200, { ok: true, ...(await service.cancel(payload.clientId, payload.key)) })
        return
      }
      if (method === 'POST' && route === '/cancel-client') {
        const payload = await readJson(req)
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid request')
        json(res, 200, { ok: true, ...(await service.cancelClient(payload.clientId)) })
        return
      }
      if (method === 'POST' && route === '/diagnostic') {
        const payload = await readJson(req)
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid request')
        service.diagnostic(payload.stage, payload.detail)
        json(res, 200, { ok: true })
        return
      }
      json(res, 404, { error: 'Not found' })
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      if (status >= 500) console.warn('[approval-float] route failed:', error?.message || String(error))
      if (!res.headersSent) json(res, status, { error: error?.message || 'request failed' })
      else { try { res.end() } catch { /* already closed */ } }
    }
  }
}
