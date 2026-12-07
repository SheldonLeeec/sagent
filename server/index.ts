import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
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
import { createRunRegistry } from './runs.ts'
import { executeRun } from './execute.ts'
import { loadMcpTools } from './mcp.ts'
import { registerTools } from './tools/index.ts'
import type { RunRequest } from '../shared/protocol.ts'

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

function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<Json> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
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

const registry = createRunRegistry()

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

  if (providerMatch) {
    fail(res, 405, 'method not allowed')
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

  if (method === 'POST' && path === '/api/runs') {
    /* 长对话的历史动辄几十 KB，运行请求单独放宽；其余接口仍按 16KB */
    const body = (await readBody(req, 4 * 1024 * 1024)) as unknown as RunRequest
    if (body.protocol !== PROTOCOL_VERSION) {
      fail(res, 400, `协议版本不匹配：${String(body.protocol)}`)
      return
    }
    if (!body.goal?.trim()) {
      fail(res, 400, 'goal 不能为空')
      return
    }

    const provider = getProvider(body.providerId)
    if (!provider) {
      fail(res, 400, `未知 provider：${String(body.providerId)}`)
      return
    }
    if (!provider.models.includes(body.model)) {
      fail(res, 400, `模型 ${String(body.model)} 不属于 ${provider.id}`)
      return
    }
    const apiKey = resolveKey(provider.id)
    if (!apiKey) {
      fail(res, 400, '还没有配置密钥')
      return
    }

    const runId = body.runId || randomUUID()
    registry.create(runId)
    void executeRun(registry, runId, body, provider, apiKey).finally(() => registry.prune())
    send(res, 202, { runId })
    return
  }

  const runEventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(path)
  if (runEventsMatch && method === 'GET') {
    const runId = decodeURIComponent(runEventsMatch[1])
    if (!registry.get(runId)) {
      fail(res, 404, 'run 不存在')
      return
    }

    const from = Number(url.searchParams.get('from') ?? 0) || 0
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })

    const write = (frame: { kind: string; event: { seq: number } }) => {
      /* id 必须是 seq：不写 id，浏览器重连时不会带 Last-Event-ID */
      res.write(`id: ${frame.event.seq}\n`)
      res.write(`event: ${frame.kind}\n`)
      res.write(`data: ${JSON.stringify(frame)}\n\n`)
    }

    const unsubscribe = registry.subscribe(runId, from, write)
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000)
    req.on('close', () => {
      clearInterval(keepAlive)
      unsubscribe()
    })
    return
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(path)
  if (runMatch && method === 'GET') {
    const snapshot = registry.snapshot(decodeURIComponent(runMatch[1]))
    if (!snapshot) {
      fail(res, 404, 'run 不存在')
      return
    }
    send(res, 200, snapshot as unknown as Json)
    return
  }

  const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(path)
  if (cancelMatch && method === 'POST') {
    const runId = decodeURIComponent(cancelMatch[1])
    if (!registry.get(runId)) {
      fail(res, 404, 'run 不存在')
      return
    }
    registry.cancel(runId)
    send(res, 200, { ok: true })
    return
  }

  fail(res, 404, 'not found')
}

/** MCP 放在 listen 之后异步加载：npx 首次拉包可能要几十秒，不能把服务启动一起卡住 */
export function startMcp(path?: string) {
  void loadMcpTools(path)
    .then((tools) => {
      if (!tools.length) return
      registerTools(tools)
      console.log(`[sagent] 已接入 ${tools.length} 个 MCP 工具`)
    })
    .catch((error: unknown) => {
      console.warn(`[sagent] MCP 加载失败：${error instanceof Error ? error.message : String(error)}`)
    })
}

/* 测试里 import 这个模块拿 app，不会自动监听端口 */
export const app = server

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  server.listen(PORT, HOST, () => {
    console.log(`[sagent] local service on http://${HOST}:${PORT} (protocol ${PROTOCOL_VERSION})`)
    startMcp()
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      server.close(() => process.exit(0))
    })
  }
}
