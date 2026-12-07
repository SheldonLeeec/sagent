import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PROTOCOL_VERSION } from '../shared/protocol.ts'
import type { ProviderTestResult, ProviderView } from '../shared/protocol.ts'
import {
  clearSecret,
  getProvider,
  keyState,
  listProviders,
  removeProvider,
  resolveKey,
  scrub,
  setSecret,
  upsertProvider,
} from './config.ts'
import { openSecure, readAll } from './egress.ts'

/**
 * 本地服务：只监听 127.0.0.1，只接受本机来源。
 *
 * 这一层以后要搬到线上，所以：
 * - 路由与业务分离，业务不读 req/res
 * - 协议版本号跟着每个响应走
 * - 鉴权中间件现在是空实现，位置先留出来
 */

const PORT = Number(process.env.PORT ?? 8787)
const HOST = '127.0.0.1'
const VERSION = '0.1.0'
const MAX_BODY = 16 * 1024

type Json = Record<string, unknown>

function send(res: ServerResponse, status: number, body: Json | null) {
  if (body === null) {
    res.writeHead(status).end()
    return
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function fail(res: ServerResponse, status: number, message: string) {
  send(res, status, { error: message })
}

function readBody(req: IncomingMessage): Promise<Json> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed && typeof parsed === 'object' ? (parsed as Json) : {})
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

/** 只放行本机来源：浏览器直连时带 Origin，Vite 代理转发时不带。 */
function isLocalOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
}

/** 鉴权占位：本地实现直接放行，线上换实现时不用改路由。 */
function authorized(_req: IncomingMessage): boolean {
  return true
}

const server = createServer((req, res) => {
  void handle(req, res).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    fail(res, 400, message)
  })
})

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (!isLocalOrigin(req)) {
    fail(res, 403, 'forbidden origin')
    return
  }
  if (!authorized(req)) {
    fail(res, 401, 'unauthorized')
    return
  }

  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  const path = url.pathname
  const method = req.method ?? 'GET'

  if (method === 'GET' && path === '/api/health') {
    send(res, 200, {
      ok: true,
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      uptime: Math.round(process.uptime()),
    })
    return
  }

  if (method === 'GET' && path === '/api/providers') {
    const providers: ProviderView[] = listProviders().map((provider) => {
      const state = keyState(provider.id)
      return {
        ...provider,
        keyConfigured: state.configured,
        keySource: state.source,
        keyHint: state.hint,
      }
    })
    send(res, 200, { providers })
    return
  }

  const providerMatch = /^\/api\/providers\/([^/]+)$/.exec(path)
  if (providerMatch && method === 'DELETE') {
    const providerId = decodeURIComponent(providerMatch[1])
    try {
      removeProvider(providerId)
      send(res, 200, { ok: true })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }

  if (providerMatch && method === 'PUT') {
    const providerId = decodeURIComponent(providerMatch[1])
    const body = await readBody(req)
    try {
      const provider = upsertProvider(providerId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        models: Array.isArray(body.models)
          ? body.models.filter((item): item is string => typeof item === 'string')
          : undefined,
        defaultModel: typeof body.defaultModel === 'string' ? body.defaultModel : undefined,
      })
      send(res, 200, { provider })
    } catch (error) {
      fail(res, 400, scrub(error instanceof Error ? error.message : String(error)))
    }
    return
  }

  const testMatch = /^\/api\/providers\/([^/]+)\/test$/.exec(path)
  if (testMatch && method === 'POST') {
    const providerId = decodeURIComponent(testMatch[1])
    const provider = getProvider(providerId)
    if (!provider) {
      fail(res, 404, 'unknown provider')
      return
    }
    const key = resolveKey(providerId)
    if (!key) {
      const result: ProviderTestResult = { ok: false, latencyMs: 0, message: '还没有配置密钥', code: 'auth' }
      send(res, 200, result as unknown as Json)
      return
    }

    const started = Date.now()
    try {
      const response = await openSecure(`${provider.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        timeoutMs: 10_000,
      })
      const latencyMs = Date.now() - started
      const status = response.statusCode ?? 0
      const body = await readAll(response)

      if (status === 200) {
        let models: string[] = []
        try {
          const parsed = JSON.parse(body) as { data?: { id?: string }[] }
          models = (parsed.data ?? []).map((item) => item.id ?? '').filter(Boolean)
        } catch {
          /* 200 但结构不认识，也算连通 */
        }
        const result: ProviderTestResult = {
          ok: true,
          latencyMs,
          message: models.length ? `连通，返回 ${models.length} 个模型` : '连通',
        }
        send(res, 200, result as unknown as Json)
        return
      }

      const authFailed = status === 401 || status === 403
      const result: ProviderTestResult = {
        ok: false,
        latencyMs,
        message: authFailed ? '密钥无效或没有权限' : scrub(`上游返回 HTTP ${status}：${body.slice(0, 160)}`),
        code: authFailed ? 'auth' : 'upstream',
      }
      send(res, 200, result as unknown as Json)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const timeout = /超时/.test(message)
      const result: ProviderTestResult = {
        ok: false,
        latencyMs: Date.now() - started,
        message: scrub(message),
        code: timeout ? 'timeout' : 'egress',
      }
      send(res, 200, result as unknown as Json)
      return
    }
  }

  const secretMatch = /^\/api\/providers\/([^/]+)\/secret$/.exec(path)
  if (secretMatch) {
    const providerId = decodeURIComponent(secretMatch[1])
    if (!getProvider(providerId)) {
      fail(res, 404, 'unknown provider')
      return
    }
    if (method === 'PUT') {
      const body = await readBody(req)
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      if (!key) {
        fail(res, 400, 'key 不能为空')
        return
      }
      setSecret(providerId, key)
      const state = keyState(providerId)
      send(res, 200, { ok: true, keyConfigured: state.configured, keySource: state.source, keyHint: state.hint })
      return
    }
    if (method === 'DELETE') {
      clearSecret(providerId)
      send(res, 200, { ok: true, keyConfigured: false, keySource: null })
      return
    }
    fail(res, 405, 'method not allowed')
    return
  }

  fail(res, 404, 'not found')
}

server.listen(PORT, HOST, () => {
  console.log(`[sagent] local service on http://${HOST}:${PORT} (protocol ${PROTOCOL_VERSION})`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
