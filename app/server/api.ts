import { spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import { createRunService } from './runs.ts'
import { desktopCredential } from './credentials.ts'
import type { Message, Provider } from '../src/model.ts'

const require = createRequire(import.meta.url)
const repository = resolve(import.meta.dirname, '../..')
const defaultWorkspace = resolve(process.env.SAGENT_DEFAULT_WORKSPACE || repository)
const dataDirectory = resolve(process.env.SAGENT_RUNTIME_DIR || join(repository, '.sagent'))
const runtime = join(dataDirectory, 'opencode')
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const desktopOrigin = process.env.SAGENT_DESKTOP_TOKEN ? 'null' : undefined

type Payload = {
  provider: Provider
  model: string
  messages: Message[]
  directory: string
  skills: string[]
  session?: string
  conversationId?: string
  readOnly?: boolean
  isolated?: boolean
  onEvent?: (event: { type: 'activity' | 'text' | 'diff'; id?: string; title?: string; detail?: string; text?: string; file?: string; additions?: number; deletions?: number }) => void
}
const activeSessions = new Map<string, string>()

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

async function workspace(path: string) {
  const directory = await realpath(path || defaultWorkspace)
  if (!(await stat(directory)).isDirectory()) throw new Error('工作区路径必须是目录')
  return directory
}

async function skillsIn(directory: string) {
  const roots = ['.opencode/skills', '.agents/skills', '.sagent/skills']
  const entries = new Map<string, string>()
  for (const root of roots) {
    const path = join(directory, root)
    const children = await readdir(path, { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      const name = child.isDirectory() ? child.name : child.name.slice(0, -3)
      if (entries.has(name)) continue
      const file = child.isDirectory() ? join(path, child.name, 'SKILL.md') : join(path, child.name)
      if (!(child.isDirectory() || (child.isFile() && child.name.endsWith('.md')))) continue
      if ((await stat(file).catch(() => null))?.isFile()) entries.set(name, file)
    }
  }
  return entries
}

function providerUrl(address: string) {
  const url = new URL(address)
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHosts.has(url.hostname)))) {
    throw new Error('API 需要使用 HTTPS，本机服务可使用 HTTP')
  }
  return url.href.replace(/\/+$/, '')
}

function credentialScope(provider: Pick<Provider, 'id' | 'url'>) {
  if (!provider || typeof provider.id !== 'string' || !/^[\w-]{1,100}$/.test(provider.id)) {
    throw new Error('无效的 API 连接')
  }
  return JSON.stringify([provider.id, providerUrl(provider.url)])
}

async function providerConfig(payload: Payload, env: Record<string, string>) {
  const { provider } = payload
  if (!provider) throw new Error('请为此角色选择 API')
  const model = payload.model?.trim() || provider.model?.trim()
  if (!model) throw new Error('缺少模型名称')
  const url = providerUrl(provider.url)
  const stored = provider.id ? await desktopCredential('read', credentialScope(provider)) : undefined
  if (typeof stored === 'string' && stored) return { model, url, key: stored }
  if (provider.keyEnv && !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(provider.keyEnv)) {
    throw new Error('密钥环境变量须以 _API_KEY 结尾')
  }
  const key = provider.keyEnv ? (process.env[provider.keyEnv] || env[provider.keyEnv] || '') : ''
  if (provider.keyEnv && !key) throw new Error(process.env.SAGENT_DESKTOP_TOKEN
    ? '请在「角色与 API 设置」中填写并保存 API Key'
    : `请设置 ${provider.keyEnv} 后重启服务`)
  return { model, url, key }
}

async function complete(payload: Payload, env: Record<string, string>, signal: AbortSignal) {
  const { model, url, key } = await providerConfig(payload, env)
  const response = await fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, messages: payload.messages, stream: Boolean(payload.onEvent) }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  })
  if (!response.ok) throw new Error(`模型接口返回 HTTP ${response.status}（${payload.provider.name} / ${model}）`)
  let text = ''
  if (payload.onEvent && response.body) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
        try {
          const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> }
          const delta = chunk.choices?.[0]?.delta?.content
          if (typeof delta === 'string' && delta) { text += delta; payload.onEvent({ type: 'text', text: delta }) }
        } catch { /* ignore non-JSON provider keepalive lines */ }
      }
    }
  } else {
    const result = await response.json() as { choices?: Array<{ message?: { content?: string } }> }
    text = result.choices?.[0]?.message?.content || ''
  }
  if (!text.trim()) throw new Error('模型返回了空回复')
  return { text }
}

async function execute(payload: Payload, env: Record<string, string>, signal: AbortSignal) {
  const directory = await workspace(payload.directory)
  const { model, url, key } = await providerConfig(payload, env)
  const selectable = await skillsIn(directory)
  const selected = await Promise.all(payload.skills.map(async (name) => {
    const file = selectable.get(name)
    if (!file) throw new Error(`找不到技能 ${name}`)
    return `技能 ${name}（${file}）\n${await readFile(file, 'utf8')}`
  }))
  const packagePath = require.resolve('opencode-ai/package.json')
  const packageInfo = JSON.parse(await readFile(packagePath, 'utf8'))
  const binary = resolve(dirname(packagePath), packageInfo.bin.opencode.replace(/^\.\//, ''))
  await mkdir(runtime, { recursive: true })
  const temporary = await mkdtemp(join(runtime, 'prompt-'))
  const serverPort = await freePort()
  const serverUrl = `http://127.0.0.1:${serverPort}`
  const serverConfig = {
    enabled_providers: ['sagent'],
    provider: { sagent: { npm: '@ai-sdk/openai-compatible', name: 'Sagent', options: { baseURL: url, apiKey: '{env:SAGENT_PROVIDER_API_KEY}' }, models: { [model]: { name: model } } } },
    permission: payload.readOnly ? { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow' } : 'allow',
    autoupdate: false,
  }
  let serverProcess: ReturnType<typeof spawn> | undefined
  try {
    const file = join(temporary, 'instructions.md')
    await writeFile(file, ['# 当前指令与上下文', ...payload.messages.map(({ role, content }) => `## ${role}\n${content}`), ...selected].join('\n\n'))
    const baseEnv = {
      ...process.env,
      SAGENT_DESKTOP_TOKEN: undefined,
      XDG_CONFIG_HOME: join(temporary, 'config'),
      XDG_DATA_HOME: payload.isolated ? join(temporary, 'data') : join(runtime, 'data'),
      XDG_STATE_HOME: join(payload.isolated ? temporary : runtime, 'state'),
      XDG_CACHE_HOME: join(temporary, 'cache'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(serverConfig),
      SAGENT_PROVIDER_API_KEY: key || 'local',
    }
    const childAbort = new AbortController()
    const cancelRun = () => childAbort.abort()
    signal.addEventListener('abort', cancelRun, { once: true })
    const lifetime = AbortSignal.any([signal, childAbort.signal, AbortSignal.timeout(20 * 60_000)])
    serverProcess = spawn(binary, ['serve', '--pure', '--hostname', '127.0.0.1', '--port', String(serverPort)], {
      cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: baseEnv,
    })
    let serverErrors = ''
    serverProcess.stderr?.setEncoding('utf8').on('data', (chunk) => { serverErrors += chunk })
    const readyAt = Date.now()
    while (Date.now() - readyAt < 15_000) {
      lifetime.throwIfAborted()
      if (serverProcess.exitCode !== null) throw new Error('OpenCode 服务启动失败：' + serverErrors.slice(-1200))
      try { const response = await fetch(`${serverUrl}/global/health`, { signal: AbortSignal.timeout(350) }); if (response.ok) break } catch { /* wait until local server responds */ }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    if (Date.now() - readyAt >= 15_000) throw new Error('OpenCode 服务启动超时：' + serverErrors.slice(-1200))
    const health = await fetch(`${serverUrl}/global/health`, { signal: AbortSignal.timeout(1000) })
    if (!health.ok) throw new Error('OpenCode 服务没有在预期时间内准备好')
    const headers = { 'Content-Type': 'application/json', 'x-opencode-directory': directory }
    const sessionKey = createHash('sha256').update(`${directory}\n${payload.conversationId || 'default'}\n${payload.provider.id}\n${url}\n${model}`).digest('hex')
    let session = payload.session && /^ses_[\w-]+$/.test(payload.session) ? payload.session : activeSessions.get(sessionKey) || ''
    if (session) {
      const sessionResponse = await fetch(`${serverUrl}/session/${session}`, { headers, signal: lifetime })
      if (!sessionResponse.ok) session = ''
    }
    if (!session) {
      const created = await fetch(`${serverUrl}/session`, { method: 'POST', headers, body: JSON.stringify({ title: 'Sagent' }), signal: lifetime })
      if (!created.ok) throw new Error(`创建 OpenCode 会话失败（HTTP ${created.status}）`)
      session = (await created.json() as { id: string }).id
    }
    activeSessions.set(sessionKey, session)
    let answer = ''
    let currentTool: string | undefined
    const stream = await fetch(`${serverUrl}/event`, { headers: { 'x-opencode-directory': directory }, signal: lifetime })
    if (!stream.ok || !stream.body) throw new Error(`无法订阅 OpenCode 活动（HTTP ${stream.status}）`)
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let eventBuffer = ''
    const consumeEvents = async () => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        eventBuffer += decoder.decode(value, { stream: true })
        const records = eventBuffer.split('\n\n')
        eventBuffer = records.pop() || ''
        for (const record of records) {
          const data = record.split('\n').find((line) => line.startsWith('data: '))?.slice(6)
          if (!data) continue
          try {
            const event = JSON.parse(data) as { type?: string; properties?: { sessionID?: string; info?: { id?: string }; part?: { id?: string; type?: string; text?: string; tool?: string; callID?: string; state?: { status?: string; title?: string; input?: Record<string, unknown> } }; delta?: string } }
            const props = event.properties
          if (!props?.sessionID || props.sessionID !== session) continue
            if (event.type === 'session.diff') {
              const diffEvent = JSON.parse(data) as { properties?: { sessionID?: string; diff?: Array<{ file?: string; additions?: number; deletions?: number }> } }
              for (const change of diffEvent.properties?.diff || []) payload.onEvent?.({ type: 'diff', ...change })
              continue
            }
            const info = props.info as { id?: string; role?: string } | undefined
            if (event.type === 'message.updated' && info?.role === 'assistant' && info.id) {
              const message = await fetch(`${serverUrl}/session/${session}/message/${info.id}`, { headers, signal: lifetime }).then((response) => response.ok ? response.json() : null).catch(() => null) as { parts?: Array<{ type?: string; text?: string; id?: string; callID?: string }> } | null
              for (const part of message?.parts || []) {
                if (part.type === 'text') {
                  const next = part.text || ''
                  if (next.startsWith(answer) && next.length > answer.length) {
                    const delta = next.slice(answer.length)
                    answer = next
                    payload.onEvent?.({ type: 'text', text: delta })
                  }
                } else if (part.type === 'tool' && (part.callID || part.id) !== currentTool) {
                  currentTool = part.callID || part.id
                  payload.onEvent?.({ type: 'activity', id: currentTool, title: '正在使用工作区工具' })
                }
              }
            }
            if (event.type === 'message.part.delta' && props.part?.type === 'text' && props.delta) {
              answer += props.delta
              payload.onEvent?.({ type: 'text', text: props.delta })
            } else if (event.type === 'message.part.updated' && props.part?.type === 'tool') {
              const part = props.part
              const title = part.state?.title || part.tool || '工具'
              const input = part.state?.input || {}
              const detail = Object.values(input).filter((item): item is string => typeof item === 'string').join('\n').slice(0, 1200)
              payload.onEvent?.({ type: 'activity', id: part.callID || part.id, title: `${title} · ${part.state?.status || '已更新'}`, detail })
            }
          } catch { /* ignore keepalive and malformed unrelated event records */ }
        }
      }
    }
    const history: Array<{ role: string; content: string }> = []
    const context = await fetch(`${serverUrl}/session/${session}/message?limit=100`, { headers, signal: lifetime })
    if (context.ok) {
      const records = await context.json() as Array<{ info?: { role?: string }; parts?: Array<{ type?: string; text?: string }> }>
      for (const record of records) for (const part of record.parts || []) {
        if (part.type === 'text' && part.text) history.push({ role: record.info?.role || 'assistant', content: part.text })
      }
    }
    const eventTask = consumeEvents()
    try {
      const response = await fetch(`${serverUrl}/session/${session}/message`, {
        method: 'POST', headers, signal: lifetime,
        body: JSON.stringify({ model: { providerID: 'sagent', modelID: model }, agent: 'build', parts: [
          ...payload.messages.filter((message) => message.role === 'system').map((message) => ({ type: 'text', text: message.content })),
          ...history.map(({ role, content }) => ({ type: 'text', text: `[历史 ${role}] ${content}` })),
          { type: 'text', text: `${payload.messages.at(-1)?.content || ''}\n\n阅读附件中的当前指令并完成任务。通过工具执行需要执行的步骤。\n\n附件路径：${file}` },
        ] }),
      })
      if (!response.ok) throw new Error(`OpenCode 返回 HTTP ${response.status}：${(await response.text()).slice(0, 1200)}`)
      const result = await response.json() as { info?: { id?: string }; parts?: Array<{ type?: string; text?: string }> }
      const messageId = result.info?.id
      const finalText = result.parts?.filter((part) => part.type === 'text').map((part) => part.text).join('\n') || ''
      if (!answer && finalText) { answer = finalText; payload.onEvent?.({ type: 'text', text: finalText }) }
      if (messageId) await fetch(`${serverUrl}/session/${session}/message/${messageId}`, { headers, signal: lifetime }).catch(() => undefined)
      const diffResponse = await fetch(`${serverUrl}/session/${session}/diff?messageID=${messageId}`, { headers, signal: lifetime })
      const diff = diffResponse.ok ? await diffResponse.json() as Array<{ file?: string; additions?: number; deletions?: number }> : []
      const changes = diff.map((change) => ({ ...change, file: change.file ? relative(directory, resolve(directory, change.file)).split(sep).join('/') : '' }))
      for (const change of changes) payload.onEvent?.({ type: 'diff', ...change })
      await reader.cancel().catch(() => undefined)
      await eventTask.catch(() => undefined)
      const tools = changes.map((file) => `- ${file.file || '文件'}（+${file.additions || 0} / -${file.deletions || 0}）`)
      return { text: answer || finalText, tools, session, diff: changes }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      await eventTask.catch(() => undefined)
      const errorText = error instanceof Error ? error.message : String(error)
      throw new Error(`OpenCode 执行失败：${errorText.replaceAll(key || 'no-key-to-redact', '[已隐藏]').slice(0, 1500)}`)
    }
  } finally {
    if (serverProcess && serverProcess.exitCode === null) {
      serverProcess.kill()
      await new Promise((resolve) => serverProcess?.once('exit', resolve))
    }
    await rm(temporary, { recursive: true, force: true })
  }
}

async function body(req: IncomingMessage) {
  let raw = ''
  for await (const chunk of req.setEncoding('utf8')) {
    raw += chunk
    if (raw.length > 2_000_000) throw new Error('请求超过 2 MB')
  }
  return JSON.parse(raw)
}

export function createLocalApi(env: Record<string, string>) {
  const desktopToken = process.env.SAGENT_DESKTOP_TOKEN
  let service: ReturnType<typeof createRunService> | undefined
  const runs = () => service ??= createRunService(join(runtime, '..', 'runs'), (input, tools, signal) =>
    tools ? execute({ ...input, isolated: true }, env, signal) : complete(input, env, signal))
  const middleware = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith('/api/')) return next()
    const answer = (status: number, result: object) => {
      if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result))
    }
    const signal = new AbortController()
    res.on('close', () => signal.abort())
    try {
      const host = new URL(`http://${req.headers.host}`)
      const origin = req.headers.origin
      if (!localHosts.has(host.hostname) || (origin && origin !== host.origin && !(desktopOrigin && origin === desktopOrigin)) || req.headers['sec-fetch-site'] === 'cross-site') {
        return answer(403, { error: '此接口仅供本机应用使用' })
      }
      if (desktopToken) {
        const current = Buffer.from(String(req.headers['x-sagent-desktop'] || ''))
        const expected = Buffer.from(desktopToken)
        if (current.length !== expected.length || !timingSafeEqual(current, expected)) {
          return answer(401, { error: '请在 Sagent 桌面窗口访问接口' })
        }
      }
      if (req.method === 'GET' && req.url === '/api/info') return answer(200, { directory: defaultWorkspace })
      if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return answer(405, { error: '请求方式无效' })
      const input = await body(req)
      switch (req.url) {
        case '/api/runs/start': return answer(200, runs().start(input.id, input.run))
        case '/api/runs/status': return answer(200, runs().snapshot(input.id))
        case '/api/runs/cancel': return answer(200, runs().cancel(input.id))
        case '/api/credentials/status': {
          const scope = input.provider ? credentialScope(input.provider) : 'capabilities'
          return answer(200, await desktopCredential('status', scope) as object)
        }
        case '/api/credentials/save': {
          if (typeof input.key !== 'string' || !input.key.trim() || input.key.length > 4096 || /[\r\n]/.test(input.key)) {
            throw new Error('请填写有效的 API Key')
          }
          return answer(200, await desktopCredential('write', credentialScope(input.provider), input.key.trim()) as object)
        }
        case '/api/credentials/remove':
          return answer(200, await desktopCredential('remove', credentialScope(input.provider)) as object)
        case '/api/workspace': {
          const directory = await workspace(input.directory)
          return answer(200, { directory, skills: [...(await skillsIn(directory)).keys()] })
        }
        case '/api/execute/stream': {
          if (res.destroyed) return
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
          const send = (event: object) => { if (!res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`) }
          const requestAbort = new AbortController()
          const cancel = () => requestAbort.abort()
          res.on('close', cancel)
          try {
            const result = await execute({ ...input, onEvent: send }, env, requestAbort.signal)
            send({ type: 'result', result })
            res.end()
          } catch (error) {
            send({ type: 'error', message: error instanceof Error ? error.message : '运行失败' })
            res.end()
          } finally { res.off('close', cancel) }
          return
        }
        case '/api/complete':
          return answer(200, await complete(input, env, signal.signal))
        case '/api/execute':
          return answer(200, await execute(input, env, signal.signal))
        default:
          return answer(404, { error: '接口不存在' })
      }
    } catch (error) {
      return answer(400, { error: error instanceof Error ? error.message : '请求失败' })
    }
  }
  return { middleware, recover: () => runs().recover() }
}

export function localApi(env: Record<string, string>): Plugin {
  const { middleware, recover } = createLocalApi(env)
  return {
    name: 'sagent-local-api',
    configureServer(server) { server.middlewares.use(middleware); recover() },
    configurePreviewServer(server) { server.middlewares.use(middleware); recover() },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const http = await import('node:http')
  const { middleware, recover } = createLocalApi(Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')))
  recover()
  const port = Number(process.argv[2] || 4184)
  const token = process.env.SAGENT_DESKTOP_TOKEN
  http.createServer((req, res) => middleware(req, res, () => {
    res.writeHead(404).end()
  })).listen(port, '127.0.0.1', () => {
    if (token) process.send?.({ ready: true, port })
    else console.log(`Sagent backend listening at http://127.0.0.1:${port}`)
  })
}
