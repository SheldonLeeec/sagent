import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Tool, ToolContext, ToolResult } from './tools/index.ts'

/**
 * MCP 客户端：stdio + JSON-RPC 2.0。
 *
 * 为什么不装 SDK：协议本身很短（initialize / tools/list / tools/call），
 * 自己实现能少一个依赖，也方便在出错时给出人话。
 *
 * 约定：
 * - 工具名加前缀 `mcp__<server>__<tool>`，避免与内置撞名；
 * - 单个服务器起不来只影响它自己，不影响对话；
 * - 首次调用才真正 spawn，配置为空时完全不启动任何进程。
 */

type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> }
type Config = { mcpServers?: Record<string, ServerConfig> }

type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> }

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const configFile = join(root, '.data', 'mcp.json')

const REQUEST_TIMEOUT = 60_000
/* npx 首次拉包可能要几十秒，握手给足时间；服务启动不等它，见 index.ts */
const INIT_TIMEOUT = 90_000

/** 活着的连接，退出或测试收尾时要统一关掉，否则子进程会让事件循环不退出 */
const connections = new Set<Connection>()

export function closeMcp() {
  connections.forEach((connection) => connection.close())
  connections.clear()
}

class Connection {
  private child: ChildProcessWithoutNullStreams
  private name: string
  private buffer = ''
  private nextId = 1
  private pending = new Map<number, Pending>()
  private ready: Promise<void>

  /* 注意：Node 的 strip-only 模式不支持 TS 的参数属性（constructor(private x)），
     必须显式声明字段再赋值，否则 tsc 过、运行时直接抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX */
  constructor(name: string, config: ServerConfig) {
    this.name = name
    this.child = spawn(config.command, config.args ?? [], {
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      /* Windows 上 npx 是 .cmd，不套 shell 起不来 */
      shell: process.platform === 'win32',
      windowsHide: true,
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr.on('data', () => { /* 服务器日志不往用户界面抛 */ })
    this.child.on('exit', () => this.failAll(new Error(`${this.name} 已退出`)))

    this.ready = this.initialize()
  }

  private onData(chunk: string) {
    this.buffer += chunk
    let boundary = this.buffer.indexOf('\n')
    while (boundary >= 0) {
      const line = this.buffer.slice(0, boundary).trim()
      this.buffer = this.buffer.slice(boundary + 1)
      if (line) this.onMessage(line)
      boundary = this.buffer.indexOf('\n')
    }
  }

  private onMessage(line: string) {
    let message: { id?: number; result?: unknown; error?: { message?: string } }
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.error) pending.reject(new Error(message.error.message ?? 'MCP 调用失败'))
    else pending.resolve(message.result)
  }

  private failAll(error: Error) {
    this.pending.forEach((pending) => {
      clearTimeout(pending.timer)
      pending.reject(error)
    })
    this.pending.clear()
  }

  private send(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT): Promise<unknown> {
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.name} 响应超时（${method}）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${payload}\n`)
    })
  }

  private async initialize() {
    await this.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'sagent', version: '0.1.0' },
    }, INIT_TIMEOUT)
    /* 握手完成的单向通知，没有 id 也没有回包 */
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  }

  async listTools(): Promise<McpTool[]> {
    await this.ready
    const result = await this.send('tools/list', {}) as { tools?: McpTool[] }
    return result.tools ?? []
  }

  async callTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    await this.ready
    if (ctx.signal.aborted) return { ok: false, content: '已取消' }

    const result = await this.send('tools/call', { name, arguments: args }) as {
      content?: { type: string; text?: string }[]
      isError?: boolean
    }

    const text = (result.content ?? [])
      .map((item) => (item.type === 'text' ? item.text ?? '' : `[${item.type}]`))
      .join('\n')
      .slice(0, 20_000)

    return { ok: !result.isError, content: text || '(无输出)' }
  }

  close() {
    this.child.kill()
  }
}

export async function readMcpConfig(path = configFile): Promise<Config> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Config) : {}
  } catch {
    return {}
  }
}

/**
 * 读取配置并把每个服务器的工具包装成内置工具的同款接口。
 * 任何一个服务器失败都只跳过它自己 —— 少几个工具，不影响对话。
 */
export async function loadMcpTools(path = configFile): Promise<Tool[]> {
  const config = await readMcpConfig(path)
  const servers = Object.entries(config.mcpServers ?? {})
  if (!servers.length) return []

  const tools: Tool[] = []

  await Promise.all(servers.map(async ([name, server]) => {
    try {
      const connection = new Connection(name, server)
      connections.add(connection)
      const list = await connection.listTools()
      for (const item of list) {
        tools.push({
          name: `mcp__${name}__${item.name}`,
          description: item.description ?? `${name} 提供的工具`,
          parameters: item.inputSchema ?? { type: 'object', properties: {} },
          needsWrite: true,
          run: (args, ctx) => connection.callTool(item.name, args, ctx),
        })
      }
    } catch (error) {
      console.warn(`[mcp] ${name} 不可用：${error instanceof Error ? error.message : String(error)}`)
    }
  }))

  return tools
}

export type { ServerConfig }
