import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { validateBranchEdges, validateFlow, validateDispatchParents } from '../shared/flow.ts'
import { workflowDeliveryEntry } from '../shared/workflowDelivery.ts'
import { pathToFileURL } from 'node:url'
import { PROTOCOL_VERSION, WORKFLOW_TOKEN_BUDGET } from '../shared/protocol.ts'
import type { ProviderTestResult, ProviderView, SkillView } from '../shared/protocol.ts'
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
import { isTrustedRequest, tokenOk } from './trust.ts'
import { deleteConversation, loadState, saveConversation, saveWorkspaces } from './state.ts'
import { executeRun } from './execute.ts'
import { localMemory } from './memory.ts'
import { rememberFact } from './memoryPolicy.ts'
import { readCalls, removeSkill, scanSkills, setSkillStatus } from './skills/index.ts'
import { readImage, readThumb, saveImage } from './images.ts'
import { listChangeDetails, listChanges, undoChanges } from './changes.ts'
import { pruneRunLogs, readRunLog, saveRunLog } from './runLog.ts'
import { localCheckpoints } from './checkpoint.ts'
import type { MemoryKind } from '../shared/protocol.ts'
import { createMeetingRegistry, driveMeeting } from './meeting/index.ts'
import { generatePlan } from './meeting/plan.ts'
import { generateWorkflowPlan } from './workflowPlan.ts'
import { draftWorkflowRoles } from './workflowRoles.ts'
import { createSchedule, listSchedules, removeSchedule, runSchedule, tickSchedules, updateSchedule } from './schedules.ts'
import { cancelPick, pickDirectory } from './pickDirectory.ts'
import { browseDirectory } from './browse.ts'
import { executeWorkflow } from './workflow.ts'
import { appendArtifact, extractArtifacts, listArtifacts, listVersions, revertArtifact, saveArtifacts } from './artifacts.ts'
import { reviseCode } from './artifactRevise.ts'
import { openAICompatClient } from './model.ts'
import { closeMcp, listMcpServers, loadMcpTools, mcpConfigPath, probeMcpServers, saveMcpServer } from './mcp.ts'
import { registerTools } from './tools/index.ts'
import type { MeetingRequest, RunRequest, WorkflowGate, WorkflowRequest } from '../shared/protocol.ts'
import type { WorkflowCheckpoint } from './checkpoint.ts'

const startingWorkflows = new Map<string, { fingerprint: string; ready: Promise<boolean> }>()
const workflowExecutions = new Set<string>()
const workflowDecisions = new Map<string, { gateId: string; decision: unknown; ready: Promise<void> }>()
const workflowTimers = new Map<string, ReturnType<typeof setTimeout>>()

function cancelWorkflowTimer(id: string) {
  const timer = workflowTimers.get(id)
  if (timer) clearTimeout(timer)
  workflowTimers.delete(id)
}

function scheduleWorkflowTimeoutList(checkpoint: WorkflowCheckpoint) {
  if (checkpoint.status === 'waiting_input' && checkpoint.gate && !workflowTimers.has(checkpoint.runId)) {
    scheduleWorkflowTimeout(checkpoint.runId, checkpoint.gate)
  }
}

function scheduleWorkflowTimeout(id: string, gate: WorkflowGate, minDelay = 0) {
  if (gate.expiresAt === undefined) return
  cancelWorkflowTimer(id)
  const timer = setTimeout(() => {
    workflowTimers.delete(id)
    void expireWorkflowGate(id, gate).catch((error: unknown) => {
      console.warn('[sagent] 处理工作流超时失败', scrub(String(error)))
    })
  }, Math.max(minDelay, gate.expiresAt - Date.now()))
  timer.unref()
  workflowTimers.set(id, timer)
}

async function expireWorkflowGate(id: string, gate: WorkflowGate) {
  if (!localCheckpoints.acquire(id)) {
    scheduleWorkflowTimeout(id, gate, 100)
    return
  }
  let launched = false
  try {
    const checkpoint = await localCheckpoints.load(id)
    if (checkpoint?.status !== 'waiting_input' || checkpoint.gate?.id !== gate.id || checkpoint.gate.expiresAt === undefined) return
    if (Date.now() < checkpoint.gate.expiresAt) {
      scheduleWorkflowTimeout(id, checkpoint.gate, 50)
      return
    }
    const decisions = { ...checkpoint.decisions, [gate.id]: 'timeout' as const }
    const node = checkpoint.gate.taskId.split('@')[0]
    const branch = checkpoint.request.edges.some((edge) => edge.from === node && edge.when === 'timeout')
    const provider = getProvider(checkpoint.request.providerId)
    const apiKey = provider && resolveKey(provider.id)
    if (!branch || !provider || !apiKey || Object.keys(checkpoint.pendingWrites ?? {}).length) {
      const reason = branch ? '人工关卡超时，需核对权限、模型配置或写入后再处理' : '人工关卡超时，没有配置超时分支'
      await localCheckpoints.save({
        ...checkpoint, at: Date.now(), status: branch ? 'failed' : 'cancelled', decisions,
        gate: undefined, terminal: { type: 'failed', code: 'timeout', message: reason },
      })
      return
    }
    const runId = `wf-${randomUUID()}`
    const request = { ...checkpoint.request, runId }
    const saved: WorkflowCheckpoint = {
      ...checkpoint, request, status: 'running', at: Date.now(), decisions, gate: undefined, terminal: undefined,
    }
    await localCheckpoints.save(saved)
    registry.create(runId)
    launched = true
    workflowExecutions.add(runId)
    void executeWorkflow(registry, runId, request, provider, apiKey, openAICompatClient, {
      resume: saved, runId: id, onGate: (next) => scheduleWorkflowTimeout(id, next),
    }).finally(() => {
      workflowExecutions.delete(runId)
      localCheckpoints.release(id)
    })
  } finally {
    if (!launched) localCheckpoints.release(id)
  }
}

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
/** 来源与鉴权：抽在 trust.ts，逻辑可单测，路由层只做拒绝。 */

/**
 * 打开一条 SSE 流：先按游标补放历史，再挂实时。
 * run 与 meeting 共用 —— 两条流的补放语义完全一致，没必要写两遍。
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  from: number,
  subscribe: (send: (frame: { kind: string; event: { seq: number } }) => void) => () => void,
) {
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

  const unsubscribe = subscribe(write)
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000)
  req.on('close', () => {
    clearInterval(keepAlive)
    unsubscribe()
  })
}

const server = createServer((req, res) => {
  void handle(req, res).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    fail(res, 400, message)
  })
})

/**
 * 终态落盘：刷新页面或重启服务后，前端先来这里确认那个 run 到底怎么样了，
 * 而不是靠「本地还在 running 就当已停止」猜。
 */
const registry = createRunRegistry({
  onFinish: ({ runId, status, startedAt, endedAt, outcome }) => {
    const summary = outcome.type === 'success'
      ? outcome.result.summary
      : outcome.type === 'failed'
        ? `失败：${outcome.message}`
        : outcome.type === 'cancelled'
          ? `已停止${outcome.reason ? `：${outcome.reason}` : ''}`
          : '等待你回答'
    void saveRunLog({ runId, status, startedAt, endedAt, summary }).then(() => pruneRunLogs())
  },
})
const meetings = createMeetingRegistry()

/**
 * 前端产物必须相对「这个文件」算，不能相对 process.cwd()。
 *
 * 打包后应用是从开始菜单/桌面启动的，cwd 可能是 System32 或安装目录，
 * 那里没有 dist —— 实测窗口里会直接显示 {"error":"not found"}。
 *
 * 三种运行形态的落点不同，按顺序试：
 *   1. build/server/index.js（编译后）：../../dist
 *   2. server/index.ts（开发直接跑源码）：../dist
 *   3. 兜底：cwd/dist
 */
const DIST = (() => {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', '..', 'dist'),
    resolve(here, '..', 'dist'),
    resolve(process.cwd(), 'dist'),
  ]
  return candidates.find((dir) => existsSync(join(dir, 'index.html'))) ?? candidates[0]
})()
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

/** 托管 dist；找不到的路径回 index.html（前端路由自己接） */
async function serveDist(res: ServerResponse, path: string): Promise<boolean> {
  const safe = resolve(DIST, `.${decodeURIComponent(path)}`)
  /* 防 ../ 穿出去 */
  if (!safe.startsWith(DIST)) return false
  const file = safe === DIST ? join(DIST, 'index.html') : safe
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
    return true
  } catch {
    try {
      const html = await readFile(join(DIST, 'index.html'))
      res.writeHead(200, { 'content-type': MIME['.html'] })
      res.end(html)
      return true
    } catch {
      return false
    }
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  const path = url.pathname
  const method = req.method ?? 'GET'

  if (!isTrustedRequest(method, req.headers.origin, req.headers.host)) {
    fail(res, 403, '这个来源不被信任：只接受本机页面发起的请求')
    return
  }
  if (!tokenOk(req, url)) {
    fail(res, 401, '需要访问令牌（SAGENT_TOKEN）')
    return
  }

  if (method === 'GET' && path === '/api/health') {
    send(res, 200, {
      ok: true,
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      uptime: Math.round(process.uptime()),
    })
    return
  }

  /* 图片：只回已落盘的内容，id 是内容哈希，天然不可穿越 */
  const fileMatch = /^\/api\/file\/([a-f0-9]{20})$/.exec(path)
  if (fileMatch && method === 'GET') {
    /* ?w=480 走缩略图；不带就是原图 */
    const requested = Number(url.searchParams.get('w'))
    const found = Number.isFinite(requested) && requested > 0
      ? await readThumb(fileMatch[1], requested)
      : await readImage(fileMatch[1])
    if (!found) {
      fail(res, 404, '图片不存在')
      return
    }
    res.writeHead(200, {
      'content-type': found.mime,
      'content-length': found.buffer.length,
      'cache-control': 'public, max-age=31536000, immutable',
    })
    res.end(found.buffer)
    return
  }

  /* 运行账本：内存里没有时，回落到磁盘（刷新、重启后的校准） */
  const runLogMatch = /^\/api\/runs\/([\w.-]+)$/.exec(path)
  if (runLogMatch && method === 'GET') {
    const runId = decodeURIComponent(runLogMatch[1])
    const live = registry.snapshot(runId)
    if (live) {
      send(res, 200, { run: live, source: 'live' } as unknown as Json)
      return
    }
    const saved = await readRunLog(runId)
    if (!saved) {
      fail(res, 404, '这个运行没有记录')
      return
    }
    send(res, 200, { run: saved, source: 'disk' } as unknown as Json)
    return
  }

  /* 文件变更台账：列一次 run 改过哪些文件，以及整体撤销 */
  const changesMatch = /^\/api\/changes\/([\w.-]+)$/.exec(path)
  if (changesMatch && method === 'GET') {
    const changes = await listChanges(decodeURIComponent(changesMatch[1]))
    send(res, 200, { changes } as unknown as Json)
    return
  }

  /* 变更明细：界面拿它算 diff（before/after 全文，单条限 240KB） */
  const detailMatch = /^\/api\/changes\/([\w.-]+)\/detail$/.exec(path)
  if (detailMatch && method === 'GET') {
    const details = await listChangeDetails(decodeURIComponent(detailMatch[1]))
    send(res, 200, { changes: details } as unknown as Json)
    return
  }

  const undoMatch = /^\/api\/changes\/([\w.-]+)\/undo$/.exec(path)
  if (undoMatch && method === 'POST') {
    const body = await readBody(req, 64 * 1024) as { workspaceDir?: unknown; ids?: unknown }
    const workspaceDir = typeof body.workspaceDir === 'string' ? body.workspaceDir : ''
    if (!workspaceDir) {
      fail(res, 400, '缺少 workspaceDir：撤销要知道文件在哪')
      return
    }
    const ids = Array.isArray(body.ids)
      ? (body.ids as unknown[]).filter((id): id is string => typeof id === 'string')
      : undefined
    const result = await undoChanges({
      runId: decodeURIComponent(undoMatch[1]),
      workspaceDir,
      ids,
    })
    send(res, 200, result as unknown as Json)
    return
  }

  /* 连接器（MCP）：列配置、探测连通性、重新加载。
     探测要真 spawn 进程（npx 首次拉包几十秒），所以只在用户点「检测」时做 */
  if (method === 'GET' && path === '/api/mcp') {
    const servers = await listMcpServers()
    send(res, 200, { servers, configPath: mcpConfigPath } as unknown as Json)
    return
  }

  if (method === 'POST' && path === '/api/mcp/probe') {
    const results = await probeMcpServers()
    send(res, 200, { results } as unknown as Json)
    return
  }

  if (method === 'POST' && path === '/api/mcp/reload') {
    closeMcp()
    startMcp()
    /* 定时任务：每 30 秒看一次表；同一天同一分钟只跑一次（dueNow 里挡） */
    setInterval(() => {
      void tickSchedules(registry).catch(() => undefined)
    }, 30_000)
    send(res, 202, { ok: true } as unknown as Json)
    return
  }

  /* 记忆：只读 + 删除，不做自动改写。写错了比没有更糟 */
  if (method === 'GET' && path === '/api/memory') {
    const kind = (url.searchParams.get('kind') ?? undefined) as MemoryKind | undefined
    const workspaceId = url.searchParams.get('workspaceId') ?? undefined
    const entries = await localMemory.list(kind, workspaceId)
    send(res, 200, { entries } as unknown as Json)
    return
  }

  if (method === 'DELETE' && path === '/api/memory') {
    const kind = (url.searchParams.get('kind') ?? undefined) as MemoryKind | undefined
    const workspaceId = url.searchParams.get('workspaceId') ?? undefined
    const removed = await localMemory.clear(kind, workspaceId)
    send(res, 200, { ok: true, removed })
    return
  }

  /* 记忆：读 + 手动新增 + 改 + 删。自动改写仍然不做，手写的是用户自己的话 */
  if (method === 'POST' && path === '/api/memory') {
    const body = await readBody(req, 16 * 1024) as { kind?: unknown; text?: unknown; workspaceId?: unknown }
    const kind = body.kind
    if (kind !== 'profile' && kind !== 'project' && kind !== 'daily') {
      fail(res, 400, 'kind 只能是 profile / project / daily')
      return
    }
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text.length < 2) {
      fail(res, 400, '内容太短：至少写两个字，否则记下来也读不出意思')
      return
    }
    /* 手动写入也走同一套策略：去重 + 说「改成…」时让旧说法失效 */
    const saved = await rememberFact(localMemory, {
      kind,
      text,
      workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
      source: 'manual',
    })
    send(res, 200, { entry: saved.entry, superseded: saved.superseded } as unknown as Json)
    return
  }

  const memoryMatch = /^\/api\/memory\/([^/]+)$/.exec(path)
  if (memoryMatch && method === 'PATCH') {
    const body = await readBody(req, 16 * 1024) as { text?: unknown }
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) {
      fail(res, 400, '内容不能为空')
      return
    }
    const entry = await localMemory.update(decodeURIComponent(memoryMatch[1]), text)
    if (!entry) {
      fail(res, 404, '这条记忆不存在')
      return
    }
    send(res, 200, { entry } as unknown as Json)
    return
  }

  if (memoryMatch && method === 'DELETE') {
    const removed = await localMemory.forget(decodeURIComponent(memoryMatch[1]))
    send(res, removed ? 200 : 404, removed ? { ok: true } : { error: '这条记忆不存在' })
    return
  }

  /* 失效与恢复：旧结论不删，只是不再注入。误判要能一键回头 */
  const memoryLife = /^\/api\/memory\/([^/]+)\/(invalidate|restore)$/.exec(path)
  if (memoryLife && method === 'POST') {
    const id = decodeURIComponent(memoryLife[1])
    const entry = memoryLife[2] === 'invalidate'
      ? await localMemory.invalidate(id)
      : await localMemory.restore(id)
    if (!entry) {
      fail(res, 404, '这条记忆不存在')
      return
    }
    send(res, 200, { entry } as unknown as Json)
    return
  }

  /* 技能：列表 / 启停 / 删除。技能住在工作区里，所以每个请求都要带 dir */
  if (method === 'GET' && path === '/api/skills') {
    const dir = url.searchParams.get('dir') ?? ''
    if (!dir) {
      fail(res, 400, '缺少 dir：技能跟着工作区走，不知道是哪个工作区就读不出来')
      return
    }
    const { skills, broken } = await scanSkills(dir)
    const calls = await readCalls(dir, 200)
    const view: SkillView[] = skills.map((skill) => ({
      name: skill.name,
      when: skill.when,
      calls: skill.calls,
      failures: skill.failures,
      status: skill.status,
      idleRuns: skill.idleRuns,
      createdAt: skill.createdAt,
      lastUsedAt: skill.lastUsedAt,
      ...(skill.lastError ? { lastError: skill.lastError } : {}),
      /* 最近几条就够判断「是不是坏了」，整份流水留给命令行 */
      recent: calls.filter((call) => call.name === skill.name).slice(-5),
    }))
    send(res, 200, { skills: view, broken } as unknown as Json)
    return
  }

  if (method === 'POST' && path === '/api/skills/toggle') {
    const body = await readBody(req, 8 * 1024) as { dir?: unknown; name?: unknown; status?: unknown }
    const dir = typeof body.dir === 'string' ? body.dir : ''
    const name = typeof body.name === 'string' ? body.name : ''
    const status = body.status
    if (!dir || !name) {
      fail(res, 400, '缺少 dir 或 name')
      return
    }
    if (status !== 'active' && status !== 'disabled' && status !== 'archived') {
      fail(res, 400, 'status 只能是 active / disabled / archived')
      return
    }
    try {
      await setSkillStatus(dir, name, status)
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
      return
    }
    send(res, 200, { ok: true } as unknown as Json)
    return
  }

  const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(path)
  if (skillMatch && method === 'DELETE') {
    const dir = url.searchParams.get('dir') ?? ''
    if (!dir) {
      fail(res, 400, '缺少 dir')
      return
    }
    try {
      await removeSkill(dir, decodeURIComponent(skillMatch[1]))
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
      return
    }
    send(res, 200, { ok: true } as unknown as Json)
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
    if (body.goal.length > MAX_GOAL_CHARS) {
      fail(res, 400, `goal 太长（${Math.round(body.goal.length / 1024)}KB，上限 ${MAX_GOAL_CHARS / 1024}KB）—— 请把它拆成几条，或者存成文件后让我读`)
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
    /* 同一个 runId 重复提交时不能悄悄覆盖：正在跑的那条会变成孤儿 ——
       SSE 连接还挂着，但 registry 里已经换成新的对象，它的终态永远发不出去，
       而它的模型调用还在继续花钱 */
    if (registry.get(runId)?.status === 'running') {
      fail(res, 409, '这个 runId 已经在跑了，换一个或等它结束')
      return
    }
    registry.create(runId)
    void executeRun(registry, runId, body, provider, apiKey).finally(() => registry.prune())
    send(res, 202, { runId })
    return
  }

  /* 断点续跑：用检查点里的请求继续，新开一条 run，旧检查点保留审计 */
  const resumeMatch = /^\/api\/workflows\/([^/]+)\/(resume|decide)$/.exec(path)
  if (resumeMatch && method === 'POST') {
    const workflowId = decodeURIComponent(resumeMatch[1])
    const body = await readBody(req, 64 * 1024) as Record<string, unknown>
    const decide = resumeMatch[2] === 'decide'
    const gateId = typeof body.gateId === 'string' ? body.gateId : ''
    const decision = body.decision
    if (decide && (!gateId || (decision !== 'approve' && decision !== 'reject' && decision !== 'cancel'))) {
      fail(res, 400, '需要有效的关卡与决策')
      return
    }
    if (!localCheckpoints.acquire(workflowId)) {
      const pending = decide ? workflowDecisions.get(workflowId) : undefined
      if (pending?.gateId === gateId && pending.decision === decision) await pending.ready
      const saved = decide ? await localCheckpoints.load(workflowId) : null
      if (saved?.decisions?.[gateId] === decision && saved) {
        send(res, 200, { runId: saved.request.runId, status: saved.status, done: Object.keys(saved.outputs).length })
        return
      }
      fail(res, 409, '这条流水线正在运行')
      return
    }
    let releaseDecision = () => {}
    if (decide) {
      const ready = new Promise<void>((resolveDecision) => { releaseDecision = resolveDecision })
      workflowDecisions.set(workflowId, { gateId, decision, ready })
    }
    let launched = false
    try {
      const checkpoint = await localCheckpoints.load(workflowId)
      if (!checkpoint || checkpoint.runId !== workflowId) {
        fail(res, 404, '没有这个工作流的检查点')
        return
      }
      if (decide && checkpoint.decisions?.[gateId]) {
        if (checkpoint.decisions[gateId] === decision) {
          send(res, 200, { runId: checkpoint.request.runId, status: checkpoint.status, done: Object.keys(checkpoint.outputs).length })
        } else fail(res, 409, '这个关卡已经处理')
        return
      }
      if (decide && (checkpoint.status !== 'waiting_input' || checkpoint.gate?.id !== gateId)) {
        fail(res, 409, '关卡已失效')
        return
      }
      if (decide && checkpoint.gate?.expiresAt !== undefined && Date.now() >= checkpoint.gate.expiresAt) {
        scheduleWorkflowTimeout(workflowId, checkpoint.gate)
        fail(res, 409, '关卡已超时，正在处理超时分支')
        return
      }
      if (!decide && checkpoint.status === 'waiting_input') {
        fail(res, 409, '请先处理人工关卡')
        return
      }
      if (checkpoint.status === 'done' || checkpoint.status === 'cancelled') {
        fail(res, 409, '这个工作流已经跑完了，不需要继续')
        return
      }
      const gateNode = checkpoint.gate?.taskId.split('@')[0]
      const rejectionBranch = checkpoint.request.edges.some((edge) => edge.from === gateNode && edge.when === 'reject')
      if (decide && (decision === 'cancel' || (decision === 'reject' && !rejectionBranch))) {
        const reason = decision === 'reject' ? '用户拒绝通过人工关卡' : '用户在人工关卡取消'
        const partial = checkpoint.revisionProposal && decision === 'reject'
        const artifacts = Object.values(checkpoint.artifacts ?? {}).map(({ content: _content, taskId: _taskId, ...ref }) => ref)
        await localCheckpoints.save({
          ...checkpoint, at: Date.now(), status: partial ? 'done' : 'cancelled', gate: undefined, revisionProposal: undefined,
          decisions: { ...checkpoint.decisions, [gateId]: decision },
          terminal: partial ? { type: 'success', result: {
            taskId: workflowId, status: 'partial', summary: `部分完成，现有产物已保留。尚未满足：${checkpoint.revisionProposal?.reason}`,
            artifacts, evidence: [], criteria: [{ id: 'overall', met: false }], risks: [], spend: { tokens: checkpoint.tokens, ms: 0 },
          } } : { type: 'cancelled', reason },
        })
        cancelWorkflowTimer(workflowId)
        send(res, 200, { runId: checkpoint.request.runId, status: partial ? 'done' : 'cancelled', done: Object.keys(checkpoint.outputs).length })
        return
      }

      if (Object.keys(checkpoint.pendingWrites ?? {}).length && body.reviewedAt !== checkpoint.at) {
        fail(res, 409, '存在未完成节点的写入记录，请先核对工作区再继续')
        return
      }

      const providerId = !decide && typeof body.providerId === 'string' ? body.providerId : checkpoint.request.providerId
      const model = !decide && typeof body.model === 'string' ? body.model : checkpoint.request.model
      const provider = getProvider(providerId)
      const apiKey = provider ? resolveKey(provider.id) : null
      if (!provider || !apiKey || !provider.models.includes(model)
        || checkpoint.request.blocks.some((block) => block.model && !provider.models.includes(block.model))) {
        fail(res, 400, 'provider 或密钥不可用')
        return
      }

      const runId = `wf-${randomUUID()}`

      /* 新额度：显式传了才算「重新授权」，预算从 0 起算（见 ORCHESTRATION §5）。
         不传就沿用上次用量 —— 预算用尽过的流水线会立刻再次中止，这是刻意的：
         无限续跑等于没有预算。 */
      const asked = decide ? undefined : body.budget
      const maxTokens = asked && typeof asked === 'object' && typeof (asked as { maxTokens?: unknown }).maxTokens === 'number'
        ? Math.max(10_000, (asked as { maxTokens: number }).maxTokens)
        : undefined
      const revision = decide && decision === 'approve' ? checkpoint.revisionProposal : undefined
      const request = {
        ...checkpoint.request,
        ...(revision ? { blocks: revision.blocks, edges: revision.edges, revision: 1 } : {}),
        runId,
        providerId,
        model,
        /* 没给新额度就沿用检查点里的旧额度；重置与否由 freshBudget 单独表达 */
        budget: maxTokens ? { ...checkpoint.request.budget, maxTokens } : checkpoint.request.budget,
      }
      const saved = {
        ...checkpoint,
        request,
        gate: undefined,
        terminal: undefined,
        revisionProposal: undefined,
        status: 'running' as const,
        at: Date.now(),
        decisions: decide ? { ...checkpoint.decisions, [gateId]: decision as 'approve' | 'reject' } : checkpoint.decisions,
        returned: revision ? checkpoint.returned?.filter((id) => !revision.reopen.includes(id.split('@')[0])) : checkpoint.returned,
        pendingWrites: {},
      }
      await localCheckpoints.save(saved)
      cancelWorkflowTimer(workflowId)
      registry.create(runId)
      /* 锁的释放在这条 run 真正结束时 —— 不是在这里发出去就算结束 */
      launched = true
      workflowExecutions.add(runId)
      void executeWorkflow(registry, runId, request, provider, apiKey, openAICompatClient, {
        resume: saved,
        runId: checkpoint.runId,
        /* 显式给了新额度才算重新授权（预算从 0 起算），不传就沿用上次用量 */
        freshBudget: Boolean(maxTokens),
        onGate: (next) => scheduleWorkflowTimeout(workflowId, next),
      }).finally(() => {
        workflowExecutions.delete(runId)
        localCheckpoints.release(checkpoint.runId)
      })
      send(res, 202, { runId, status: 'running', resumedFrom: checkpoint.runId, done: Object.keys(checkpoint.outputs).length } as unknown as Json)
      return
    } finally {
      if (decide) {
        workflowDecisions.delete(workflowId)
        releaseDecision()
      }
      if (!launched) localCheckpoints.release(workflowId)
    }
  }

  /* 检查点状态：界面据此决定要不要显示「继续」 */
  const checkpointMatch = /^\/api\/workflows\/([^/]+)\/checkpoint$/.exec(path)
  if (checkpointMatch && method === 'GET') {
    const checkpoint = await localCheckpoints.load(decodeURIComponent(checkpointMatch[1]))
    if (!checkpoint || checkpoint.runId !== decodeURIComponent(checkpointMatch[1])) {
      fail(res, 404, '没有这个工作流的检查点')
      return
    }
    if (checkpoint.gate?.expiresAt && !workflowTimers.has(checkpoint.runId)) scheduleWorkflowTimeoutList(checkpoint)
    send(res, 200, {
      runId: checkpoint.runId,
      status: checkpoint.status === 'running' && !workflowExecutions.has(checkpoint.request.runId)
        ? 'interrupted' : checkpoint.status,
      done: Object.keys(checkpoint.outputs).length,
      at: checkpoint.at,
      goal: checkpoint.request.goal,
      activeRunId: checkpoint.request.runId,
      outputs: checkpoint.outputs,
      skippedIds: checkpoint.outcomes.filter((item) => item.status === 'skipped' && item.summary === '分支未选中').map((item) => item.nodeId),
      pendingWrites: checkpoint.pendingWrites,
      gate: checkpoint.gate,
      revisionProposal: checkpoint.revisionProposal,
      terminal: checkpoint.terminal,
      workspaceId: checkpoint.request.workspaceId,
      source: checkpoint.request.source,
      plan: { blocks: checkpoint.request.blocks, edges: checkpoint.request.edges, startId: checkpoint.request.startId, goal: checkpoint.request.goal, rounds: checkpoint.request.rounds },
      revision: checkpoint.request.revision,
      reviews: checkpoint.reviews,
      artifacts: Object.values(checkpoint.artifacts ?? {}).map(({ content: _content, ...ref }) => ref),
      /* 前端据此判断「是不是预算把它挡住的」，续跑时给一个更大的额度 */
      tokens: checkpoint.budgetUsed ?? checkpoint.tokens,
      budget: checkpoint.request.budget?.maxTokens ?? WORKFLOW_TOKEN_BUDGET,
    } as unknown as Json)
    return
  }

  const workflowDetail = /^\/api\/workflows\/([^/]+)\/(trace|artifacts\/([^/]+))$/.exec(path)
  if (workflowDetail && method === 'GET') {
    const checkpoint = await localCheckpoints.load(decodeURIComponent(workflowDetail[1]))
    if (!checkpoint) {
      fail(res, 404, '没有找到工作流记录')
      return
    }
    if (workflowDetail[3]) {
      const artifact = checkpoint.artifacts?.[decodeURIComponent(workflowDetail[3])]
      if (!artifact) fail(res, 404, '产物或版本不存在')
      else send(res, 200, artifact as unknown as Json)
      return
    }
    const safeTrace = scrub(JSON.stringify({
      workflowId: checkpoint.runId, status: checkpoint.status, revision: checkpoint.request.revision ?? 0,
      tokens: checkpoint.tokens, judgeTokens: checkpoint.judgeTokens, outcomes: checkpoint.outcomes,
      attempts: checkpoint.attempts, reviews: checkpoint.reviews, operations: checkpoint.operations,
      decisions: checkpoint.decisions,
    }))
    send(res, 200, JSON.parse(safeTrace) as Json)
    return
  }

  /* 装一个 MCP 连接器：写配置 + 热加载，不用重启 */
  if (method === 'POST' && path === '/api/mcp/servers') {
    const body = await readBody(req, 32 * 1024) as { name?: unknown; command?: unknown; args?: unknown; env?: unknown }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const command = typeof body.command === 'string' ? body.command.trim() : ''
    if (!name || !command) {
      fail(res, 400, '需要 name 与 command')
      return
    }
    const args = Array.isArray(body.args) ? body.args.map(String) : []
    const env = body.env && typeof body.env === 'object'
      ? Object.fromEntries(Object.entries(body.env as Record<string, unknown>).map(([key, value]) => [key, String(value)]))
      : undefined
    try {
      await saveMcpServer(name, { command, args, ...(env ? { env } : {}) })
      const tools = await loadMcpTools()
      registerTools(tools)
      send(res, 200, { ok: true, tools: tools.length })
    } catch (error) {
      fail(res, 500, error instanceof Error ? error.message : String(error))
    }
    return
  }

  /* 危险命令的确认回执：先告诉服务端，再把卡片置为已处理 */
  const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(path)
  if (approvalMatch && method === 'POST') {
    const body = await readBody(req, 8 * 1024) as { allow?: unknown }
    const ok = registry.resolveApproval(decodeURIComponent(approvalMatch[1]), body.allow === true)
    send(res, ok ? 200 : 404, { ok })
    return
  }

  /* 对话与工作区：从浏览器搬到服务端 */
  if (method === 'GET' && path === '/api/state') {
    const state = loadState()
    if (state.workspaces.length) {
      for (const checkpoint of (await localCheckpoints.list()).reverse()) {
        const source = checkpoint.request.source
        if (!source || !checkpoint.terminal) continue
        const space = state.workspaces.find((item) => item.id === checkpoint.request.workspaceId)
        const conversation = space?.conversations.find((item): item is { id: string; entries: { id?: string }[] } =>
          Boolean(item) && typeof item === 'object' && (item as { id?: string }).id === source.conversationId
          && Array.isArray((item as { entries?: unknown }).entries))
        if (!conversation) continue
        const entry = workflowDeliveryEntry(checkpoint.runId, checkpoint.terminal)
        const index = conversation.entries.findIndex((item) => item?.id === entry.id)
        if (index >= 0) conversation.entries[index] = entry
        else conversation.entries.push(entry)
      }
    }
    send(res, 200, state)
    return
  }

  if (method === 'PUT' && path === '/api/workspaces') {
    const body = await readBody(req, 512 * 1024) as { items?: unknown }
    const items = Array.isArray(body.items)
      ? (body.items as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string')
        .map((item) => ({
          ...item,
          id: String(item.id),
          name: String(item.name ?? '工作区'),
          directory: String(item.directory ?? ''),
          fullAccess: item.fullAccess === true,
        }))
      : []
    saveWorkspaces(items)
    send(res, 200, { ok: true })
    return
  }

  const conversationMatch = /^\/api\/conversations\/([^/]+)$/.exec(path)
  if (conversationMatch) {
    const id = decodeURIComponent(conversationMatch[1])
    if (method === 'PUT') {
      const body = await readBody(req, 8 * 1024 * 1024) as { workspaceId?: unknown; data?: unknown }
      if (typeof body.workspaceId !== 'string' || !body.workspaceId || !body.data) {
        fail(res, 400, '缺少 workspaceId 或 data')
        return
      }
      saveConversation(id, body.workspaceId, body.data)
      send(res, 200, { ok: true })
      return
    }
    if (method === 'DELETE') {
      deleteConversation(id)
      send(res, 200, { ok: true })
      return
    }
  }

  /* 定时任务：列表 / 新建 / 改开关 / 删除 / 立即跑 */
  /* ── 产物 ── */
  if (method === 'GET' && path === '/api/artifacts') {
    const conversationId = url.searchParams.get('conversationId') ?? ''
    if (!conversationId) { fail(res, 400, '缺少 conversationId'); return }
    send(res, 200, { artifacts: listArtifacts(conversationId) })
    return
  }

  if (method === 'GET' && path === '/api/artifacts/versions') {
    const conversationId = url.searchParams.get('conversationId') ?? ''
    const slug = url.searchParams.get('slug') ?? ''
    if (!conversationId || !slug) { fail(res, 400, '缺少 conversationId 或 slug'); return }
    send(res, 200, { versions: listVersions(conversationId, slug) })
    return
  }

  /* 前端每次渲染都会同步一遍，接口是幂等的：内容没变不新增版本 */
  if (method === 'POST' && path === '/api/artifacts/sync') {
    const body = (await readBody(req, 1024 * 1024)) as unknown as {
      conversationId?: string
      messageId?: string
      items?: { slug?: string; title?: string; kind?: string; code?: string }[]
    }
    if (!body.conversationId) { fail(res, 400, '缺少 conversationId'); return }
    const items = (body.items ?? [])
      .filter((item) => item.slug && item.code)
      .map((item) => ({
        slug: String(item.slug),
        title: String(item.title ?? item.slug),
        kind: String(item.kind ?? 'html'),
        code: String(item.code),
      }))
    if (!items.length) { send(res, 200, { saved: [] }); return }
    send(res, 200, { saved: saveArtifacts(String(body.conversationId), String(body.messageId ?? ''), items) })
    return
  }

  /* 从一段回答里抠产物并落库：客户端不用自己解析围栏 */
  if (method === 'POST' && path === '/api/artifacts/capture') {
    const body = (await readBody(req, 2 * 1024 * 1024)) as unknown as {
      conversationId?: string
      messageId?: string
      text?: string
    }
    if (!body.conversationId || typeof body.text !== 'string') {
      fail(res, 400, '缺少 conversationId 或 text')
      return
    }
    const items = extractArtifacts(body.text)
    const saved = items.length
      ? saveArtifacts(String(body.conversationId), String(body.messageId ?? ''), items)
      : []
    send(res, 200, { saved, count: items.length })
    return
  }

  if (method === 'POST' && path === '/api/artifacts/revert') {
    const body = (await readBody(req, 64 * 1024)) as unknown as {
      conversationId?: string
      slug?: string
      version?: number
    }
    if (!body.conversationId || !body.slug || !body.version) {
      fail(res, 400, '缺少 conversationId / slug / version')
      return
    }
    const row = revertArtifact(String(body.conversationId), String(body.slug), Number(body.version))
    if (!row) { fail(res, 404, '找不到这个版本'); return }
    send(res, 200, { artifact: row })
    return
  }

  if (method === 'POST' && path === '/api/artifacts/revise') {
    const body = (await readBody(req, 256 * 1024)) as unknown as {
      conversationId?: string
      slug?: string
      instruction?: string
      providerId?: string
      model?: string
    }
    if (!body.conversationId || !body.slug || !body.instruction?.trim()) {
      fail(res, 400, '缺少 conversationId / slug / instruction')
      return
    }
    const versions = listVersions(String(body.conversationId), String(body.slug))
    const latest = versions[0]
    if (!latest) { fail(res, 404, '找不到这个产物'); return }

    /* 用哪个模型：客户端指定 > 第一个配了密钥的服务商 */
    const provider = body.providerId
      ? getProvider(String(body.providerId))
      : listProviders().find((item) => resolveKey(item.id))
    if (!provider) { fail(res, 400, '还没有配置可用的服务商'); return }
    const apiKey = resolveKey(provider.id)
    if (!apiKey) { fail(res, 400, '这个服务商还没有密钥'); return }
    const model = body.model && provider.models.includes(body.model) ? body.model : provider.defaultModel

    try {
      const code = await reviseCode({
        title: latest.title,
        kind: latest.kind,
        code: latest.code,
        instruction: String(body.instruction).trim().slice(0, 1000),
        provider,
        apiKey,
        model,
      })
      const row = appendArtifact(String(body.conversationId), String(body.slug), { code })
      if (!row) { fail(res, 404, '找不到这个产物'); return }
      send(res, 200, { artifact: row })
    } catch (error) {
      fail(res, 502, error instanceof Error ? error.message : '改写失败')
    }
    return
  }

  if (method === 'GET' && path === '/api/schedules') {
    send(res, 200, { items: await listSchedules() })
    return
  }

  if (method === 'POST' && path === '/api/schedules') {
    const body = await readBody(req, 64 * 1024) as Record<string, unknown>
    try {
      const item = await createSchedule({
        goal: String(body.goal ?? ''),
        time: String(body.time ?? ''),
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
        workspaceDir: String(body.workspaceDir ?? ''),
        roleId: String(body.roleId ?? 'implementer'),
        roleName: String(body.roleName ?? '实现工程师'),
        providerId: String(body.providerId ?? 'deepseek'),
        model: String(body.model ?? 'deepseek-chat'),
        fullAccess: body.fullAccess === true,
      })
      send(res, 200, { item })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }

  const scheduleMatch = /^\/api\/schedules\/([^/]+)$/.exec(path)
  if (scheduleMatch) {
    const id = decodeURIComponent(scheduleMatch[1])
    if (method === 'PATCH') {
      const body = await readBody(req, 16 * 1024) as Record<string, unknown>
      const item = await updateSchedule(id, {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
        ...(typeof body.time === 'string' ? { time: body.time } : {}),
      })
      if (!item) {
        fail(res, 404, '定时任务不存在')
        return
      }
      send(res, 200, { item })
      return
    }
    if (method === 'DELETE') {
      send(res, 200, { ok: await removeSchedule(id) })
      return
    }
  }

  const scheduleRunMatch = /^\/api\/schedules\/([^/]+)\/run$/.exec(path)
  if (scheduleRunMatch && method === 'POST') {
    const id = decodeURIComponent(scheduleRunMatch[1])
    const job = (await listSchedules()).find((item) => item.id === id)
    if (!job) {
      fail(res, 404, '定时任务不存在')
      return
    }
    const started = await runSchedule(job, registry)
    if ('error' in started) {
      fail(res, 400, started.error)
      return
    }
    send(res, 200, { runId: started.runId })
    return
  }

  /* 用户贴图：前端把 dataUrl 发上来，落盘成 /api/file/<id> 可显示的资源 */
  if (method === 'POST' && path === '/api/uploads') {
    const body = await readBody(req, 12 * 1024 * 1024) as { dataUrl?: unknown }
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : ''
    const matched = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
    if (!matched) {
      fail(res, 400, '需要一个图片 dataUrl（png/jpeg/webp/gif）')
      return
    }
    try {
      const saved = await saveImage(Buffer.from(matched[2], 'base64'))
      send(res, 200, { id: saved.id, width: saved.width, height: saved.height })
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }

  /* 按目标拆画布：一次性调用，不影响正在跑的任务 */
  if (method === 'POST' && path === '/api/workflows/roles') {
    const body = await readBody(req, 32 * 1024) as Record<string, unknown>
    const gaps = Array.isArray(body.gaps) ? body.gaps.slice(0, 4) : []
    if ((body.kind !== 'meeting' && body.kind !== 'workflow') || typeof body.topic !== 'string' || !body.topic.trim()
      || !gaps.length || gaps.some((gap) => !gap || typeof gap.group !== 'string' || !gap.group.trim() || typeof gap.why !== 'string')) {
      fail(res, 400, '角色清单或议题无效')
      return
    }
    const provider = getProvider(typeof body.providerId === 'string' ? body.providerId : 'deepseek')
    const model = typeof body.model === 'string' ? body.model : provider?.defaultModel
    const apiKey = provider && resolveKey(provider.id)
    if (!provider || !apiKey || !model || !provider.models.includes(model)) {
      fail(res, 400, '请先为生成角色配置可用模型')
      return
    }
    try {
      const roles = await draftWorkflowRoles({
        topic: body.topic.slice(0, 4000), kind: body.kind, provider, model, apiKey, client: openAICompatClient,
        gaps: gaps.map((gap) => ({ group: gap.group.trim().slice(0, 60), why: gap.why.slice(0, 400) })), signal: AbortSignal.timeout(30_000),
      })
      send(res, 200, { roles } as unknown as Json)
    } catch (error) {
      /* 早先这里吞掉原因只说「生成失败」，用户没法判断是模型不听话还是服务没通 */
      fail(res, 502, `角色提示词生成失败：${scrub(error instanceof Error ? error.message : String(error))}。可以重试或调整角色`)
    }
    return
  }

  if (method === 'POST' && path === '/api/workflows/plan') {
    const body = await readBody(req, 64 * 1024) as {
      goal?: unknown
      roles?: unknown
      providerId?: unknown
      model?: unknown
    }
    const goal = typeof body.goal === 'string' ? body.goal.trim() : ''
    if (!goal) {
      fail(res, 400, 'goal 不能为空')
      return
    }
    const roles = Array.isArray(body.roles)
      ? (body.roles as unknown[])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          id: String(item.id ?? ''),
          name: String(item.name ?? ''),
          brief: typeof item.brief === 'string' ? item.brief : undefined,
        }))
        .filter((role) => role.id)
      : []
    if (!roles.length) {
      fail(res, 400, '缺少角色列表：拆出来的节点要能指定负责人')
      return
    }

    const provider = getProvider(typeof body.providerId === 'string' ? body.providerId : 'deepseek')
    const apiKey = provider ? resolveKey(provider.id) : null
    if (!provider || !apiKey) {
      fail(res, 400, '还没有配置密钥')
      return
    }

    const model = typeof body.model === 'string' && body.model ? body.model : provider.defaultModel
    const generated = await generateWorkflowPlan({
      client: openAICompatClient,
      provider,
      apiKey,
      model,
      goal,
      roles,
    }).catch(() => null)

    if (!generated?.plan) {
      fail(res, 422, '没能把目标拆成能跑的画布 —— 可以重试，或手工搭')
      return
    }
    send(res, 200, { plan: generated.plan, tokens: generated.tokens })
    return
  }

  if (method === 'POST' && path === '/api/workflows') {
    const body = (await readBody(req, 1024 * 1024)) as unknown as WorkflowRequest
    if (body.protocol !== PROTOCOL_VERSION) {
      fail(res, 400, `协议版本不匹配：${String(body.protocol)}`)
      return
    }
    if (!body.goal?.trim()) {
      fail(res, 400, 'goal 不能为空')
      return
    }
    if (body.goal.length > MAX_GOAL_CHARS) {
      fail(res, 400, `goal 太长（${Math.round(body.goal.length / 1024)}KB，上限 ${MAX_GOAL_CHARS / 1024}KB）—— 请把它拆成几条，或者存成文件后让我读`)
      return
    }
    if (!Array.isArray(body.blocks) || !body.blocks.length) {
      fail(res, 400, '画布是空的')
      return
    }
    if (!Array.isArray(body.edges) || !Array.isArray(body.roles)
      || !Number.isInteger(body.rounds) || body.rounds < 1 || body.rounds > 10
      || (body.maxNodeTokens !== undefined && (!Number.isInteger(body.maxNodeTokens) || body.maxNodeTokens < 1000 || body.maxNodeTokens > 400_000))
      || (body.maxConcurrency !== undefined && (!Number.isInteger(body.maxConcurrency) || body.maxConcurrency < 1 || body.maxConcurrency > 8))) {
      fail(res, 400, '工作流的连线、角色、轮次或并发设置不合法')
      return
    }
    const validation = validateFlow(body.blocks, body.edges, body.startId)
    const parentError = validateDispatchParents(body.blocks) ?? validateBranchEdges(body.blocks, body.edges)
    const roleIds = new Set(body.roles.map((role) => role.id))
    if (body.blocks.some((block) => (block.kind === 'agent' || block.kind === 'review') && !roleIds.has(block.roleId ?? ''))) {
      fail(res, 400, '工作流仍有尚未创建或未分配的执行角色')
      return
    }
    if (body.blocks.some((block) => (block.maxOutputTokens !== undefined && (!Number.isInteger(block.maxOutputTokens)
      || block.maxOutputTokens < 64 || block.maxOutputTokens > 8192))
      || (block.approvalPrompt !== undefined && (typeof block.approvalPrompt !== 'string' || block.approvalPrompt.length > 600))
      || (block.approvalTimeoutMs !== undefined && (!Number.isInteger(block.approvalTimeoutMs) || block.approvalTimeoutMs < 1000 || block.approvalTimeoutMs > 604800000))
      || (block.reviews !== undefined && (!Array.isArray(block.reviews) || block.reviews.length > 3
      || block.reviews.some((review) => !review || !roleIds.has(review.roleId) || typeof review.criterion !== 'string' || !review.criterion.trim() || review.criterion.length > 600)))
      || (block.checks !== undefined && (!Array.isArray(block.checks) || block.checks.length > 8
        || block.checks.some((check) => !check || (check.kind === 'changed' ? typeof check.path !== 'string' || !check.path.trim()
          : check.kind !== 'command' || typeof check.command !== 'string' || !check.command.trim())))))) {
      fail(res, 400, '专项审核或验收条件不合法')
      return
    }
    if (!validation.ok || parentError) {
      fail(res, 400, parentError ?? validation.issues.find((issue) => issue.level === 'error')?.message ?? '画布结构不合法')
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
    if (!/^[\w-]{1,120}$/.test(runId)) {
      fail(res, 400, '运行标识不合法')
      return
    }
    if (body.blocks.some((block) => block.model && !provider.models.includes(block.model))) {
      fail(res, 400, '节点模型必须属于本次运行选定的 Provider')
      return
    }
    const request = { ...body, runId, startFingerprint: undefined }
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const pending = startingWorkflows.get(runId)
    if (pending) {
      if (pending.fingerprint !== fingerprint) fail(res, 409, '这个运行标识已经用于另一份计划')
      else if (await pending.ready) send(res, 202, { runId })
      else fail(res, 503, '未能保存启动记录，可以重试')
      return
    }
    if (!localCheckpoints.acquire(runId)) {
      fail(res, 409, '这条工作流正在更新')
      return
    }
    let settleStart: (ready: boolean) => void = () => {}
    const ready = new Promise<boolean>((resolveStart) => { settleStart = resolveStart })
    startingWorkflows.set(runId, { fingerprint, ready })
    let launched = false
    try {
      const checkpoint = await localCheckpoints.load(runId)
      if (checkpoint || registry.get(runId)) {
        if (checkpoint?.request.startFingerprint === fingerprint) {
          settleStart(true)
          send(res, 202, { runId })
        } else fail(res, 409, '这个运行标识已经用于另一份计划')
        return
      }
      const approved = { ...request, startFingerprint: fingerprint }
      await localCheckpoints.save({ runId, at: Date.now(), status: 'running', request: approved, outputs: {}, outcomes: [], wavesDone: 0, tokens: 0 })
      registry.create(runId)
      launched = true
      workflowExecutions.add(runId)
      settleStart(true)
      void executeWorkflow(registry, runId, approved, provider, apiKey, openAICompatClient, {
        onGate: (next) => scheduleWorkflowTimeout(runId, next),
      })
        .finally(() => {
          workflowExecutions.delete(runId)
          startingWorkflows.delete(runId)
          localCheckpoints.release(runId)
          registry.prune()
        })
      send(res, 202, { runId })
      return
    } finally {
      if (!launched) {
        settleStart(false)
        startingWorkflows.delete(runId)
        localCheckpoints.release(runId)
      }
    }
  }

  const runEventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(path)
  if (runEventsMatch && method === 'GET') {
    const runId = decodeURIComponent(runEventsMatch[1])
    if (!registry.get(runId)) {
      fail(res, 404, 'run 不存在')
      return
    }
    const from = Number(url.searchParams.get('from') ?? 0) || 0
    streamEvents(req, res, from, (send) => registry.subscribe(runId, from, send))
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
    if (workflowExecutions.has(runId)) registry.get(runId)?.controller.abort()
    else registry.cancel(runId)
    send(res, 200, { ok: true })
    return
  }

  /* ───────────────────────── 会议室 ───────────────────────── */

  /* 目录浏览器：不依赖系统弹窗，后台启动的服务也能用 */
  if (method === 'GET' && path === '/api/browse') {
    try {
      send(res, 200, await browseDirectory(url.searchParams.get('path') ?? undefined))
    } catch (error) {
      fail(res, 400, error instanceof Error ? error.message : String(error))
    }
    return
  }

  /* 取消一个可能已经被挡在后面、用户看不见的选择框 */
  if (method === 'POST' && path === '/api/pick-directory/cancel') {
    send(res, 200, { cancelled: cancelPick() })
    return
  }

  /* 新建工作区时选目录：网页拿不到绝对路径，只能让本机服务弹原生对话框 */
  if (method === 'POST' && path === '/api/pick-directory') {
    const body = await readBody(req, 4 * 1024) as { initial?: unknown }
    try {
      const picked = await pickDirectory(typeof body.initial === 'string' ? body.initial : undefined)
      send(res, 200, { path: picked })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message === 'busy') fail(res, 409, '已经有一个选择框打开了，先完成它')
      else if (message === 'unsupported') fail(res, 501, '这个系统没有原生选择框，请手动填路径')
      else fail(res, 500, message)
    }
    return
  }

  if (method === 'POST' && path === '/api/meetings') {
    const body = (await readBody(req, 1024 * 1024)) as unknown as MeetingRequest
    if (body.protocol !== PROTOCOL_VERSION) {
      fail(res, 400, `协议版本不匹配：${String(body.protocol)}`)
      return
    }
    if (!body.topic?.trim()) {
      fail(res, 400, 'topic 不能为空')
      return
    }
    if (!Array.isArray(body.seats) || body.seats.length < 2) {
      fail(res, 400, '至少需要两个与席角色')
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

    const meetingId = body.meetingId || randomUUID()
    const request: MeetingRequest = {
      ...body,
      meetingId,
      seats: body.seats
        .filter((seat) => seat && typeof seat.id === 'string' && typeof seat.name === 'string')
        .map((seat) => ({ id: seat.id, name: seat.name, brief: typeof seat.brief === 'string' ? seat.brief : undefined })),
    }
    meetings.create(request)
    void driveMeeting({ registry: meetings, meetingId, provider, apiKey, client: openAICompatClient })
      .finally(() => meetings.prune())
    send(res, 202, { meetingId })
    return
  }

  if (method === 'GET' && path === '/api/meetings') {
    send(res, 200, { meetings: meetings.list() } as unknown as Json)
    return
  }

  const meetingEventsMatch = /^\/api\/meetings\/([^/]+)\/events$/.exec(path)
  if (meetingEventsMatch && method === 'GET') {
    const meetingId = decodeURIComponent(meetingEventsMatch[1])
    if (!meetings.get(meetingId)) {
      fail(res, 404, '会议不存在')
      return
    }
    const from = Number(url.searchParams.get('from') ?? 0) || 0
    streamEvents(req, res, from, (send) => meetings.subscribe(meetingId, from, send))
    return
  }

  const meetingAnswerMatch = /^\/api\/meetings\/([^/]+)\/answer$/.exec(path)
  if (meetingAnswerMatch && method === 'POST') {
    const meetingId = decodeURIComponent(meetingAnswerMatch[1])
    if (!meetings.get(meetingId)) {
      fail(res, 404, '会议不存在')
      return
    }
    const body = await readBody(req)
    const answerText = typeof body.answer === 'string' ? body.answer.trim() : ''
    if (!answerText) {
      fail(res, 400, 'answer 不能为空')
      return
    }
    /* 一次性消费：重复提交同一个回答不会让会议继续两次 */
    if (meetings.answer(meetingId, answerText)) {
      send(res, 200, { ok: true })
      return
    }

    /* 服务重启过：内存里的等待点没了，但问题还在记录里 —— 写进转写后重新拉起 */
    const meeting = meetings.get(meetingId)
    if (meeting && meeting.status === 'waiting_input' && meetings.recordAnswer(meetingId, answerText)) {
      const provider = getProvider(meeting.request.providerId)
      const apiKey = provider ? resolveKey(provider.id) : undefined
      if (provider && apiKey) {
        void driveMeeting({ registry: meetings, meetingId, provider, apiKey, client: openAICompatClient })
          .finally(() => meetings.prune())
        send(res, 200, { ok: true, resumed: true })
        return
      }
    }

    send(res, 409, { error: '这场会议当前没有待回答的问题' })
    return
  }

  /* 会议结论 → 画布草案。让「开完会」直接能接「开工」，不用手工搭节点 */
  const meetingPlanMatch = /^\/api\/meetings\/([^/]+)\/plan$/.exec(path)
  if (meetingPlanMatch && method === 'POST') {
    const meetingId = decodeURIComponent(meetingPlanMatch[1])
    const meeting = meetings.get(meetingId)
    if (!meeting) {
      fail(res, 404, '没有这场会议')
      return
    }
    if (!meeting.result) {
      fail(res, 409, '这场会还没有结论')
      return
    }
    const provider = getProvider(meeting.request.providerId)
    const apiKey = provider ? resolveKey(provider.id) : null
    if (!provider || !apiKey) {
      fail(res, 400, '还没有配置密钥')
      return
    }
    const generated = await generatePlan({
      client: openAICompatClient,
      provider,
      apiKey,
      model: meeting.request.model,
      topic: meeting.request.topic,
      result: meeting.result,
      seats: meeting.request.seats,
    }).catch(() => null)

    if (!generated?.plan) {
      fail(res, 422, '没能把结论排成一条能跑的画布 —— 可以重试一次，或者手动搭')
      return
    }
    send(res, 200, {
      plan: { ...generated.plan, goal: [generated.plan.goal || meeting.request.topic, `会议确认方案：\n${meeting.result.slice(0, 8000)}`].join('\n\n') },
      tokens: generated.tokens,
    })
    return
  }

  const meetingCancelMatch = /^\/api\/meetings\/([^/]+)\/cancel$/.exec(path)
  if (meetingCancelMatch && method === 'POST') {
    const meetingId = decodeURIComponent(meetingCancelMatch[1])
    if (!meetings.get(meetingId)) {
      fail(res, 404, '会议不存在')
      return
    }
    meetings.cancel(meetingId)
    send(res, 200, { ok: true })
    return
  }

  const meetingMatch = /^\/api\/meetings\/([^/]+)$/.exec(path)
  if (meetingMatch && method === 'GET') {
    const snapshot = meetings.snapshot(decodeURIComponent(meetingMatch[1]))
    if (!snapshot) {
      fail(res, 404, '会议不存在')
      return
    }
    send(res, 200, snapshot as unknown as Json)
    return
  }

  /* 生产形态：一个进程同时提供前端与接口（dist 存在才生效） */
  if (method === 'GET' && !path.startsWith('/api/')) {
    if (await serveDist(res, path)) return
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
/**
 * 单条 goal 的上限。
 *
 * 4MB 的 body 上限是给长对话历史留的，不是给一条指令留的。
 * 实测 300KB 的 goal 会被照收然后整段发给模型 —— 一次就把预算烧穿，
 * 用户的观感是「点了发送之后卡住、然后报超出预算」。
 * 32KB 约合一万 token，够放一篇长文了。
 */
const MAX_GOAL_CHARS = 32 * 1024

/** 给测试用：直接操作运行注册表（建一个占位的 run 验「重名被挡」） */
export const runRegistry = registry

export const app = server

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  server.listen(PORT, HOST, () => {
    console.log(`[sagent] local service on http://${HOST}:${PORT} (protocol ${PROTOCOL_VERSION})`)
    startMcp()
    /* 定时任务：每 30 秒看一次表；同一天同一分钟只跑一次（dueNow 里挡） */
    setInterval(() => {
      void tickSchedules(registry).catch(() => undefined)
    }, 30_000)
    void localCheckpoints.markInterrupted().then((count) => {
      if (count) console.log(`[sagent] ${count} 个工作流检查点标记为可续跑`)
    }).catch((error: unknown) => console.warn('[sagent] 无法更新工作流检查点', error))
    void localCheckpoints.list().then((items) => items.forEach(scheduleWorkflowTimeoutList))
    void meetings.restoreAll()
      .then((count) => { if (count) console.log(`[sagent] 已恢复 ${count} 场会议记录`) })
      .catch(() => { /* 记录读不出来不影响服务 */ })
  })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      server.close(() => process.exit(0))
    })
  }
}
