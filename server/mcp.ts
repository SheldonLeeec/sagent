import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Tool, ToolContext, ToolResult } from './tools/index.ts'
import { killTree } from './sandbox.ts'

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

/**
 * Windows 上 npx / node_modules/.bin 里的东西其实是 .cmd 包装器，
 * Node 不能直接 spawn 它们（EINVAL），必须经 cmd.exe 转一层。
 *
 * 但**不能对全部命令都开 shell**：`shell: true` 会把 args 重新拼成一行命令行，
 * 路径里有空格就被拆成两个参数（实测 `"C:/Program Files/mcp/index.js"` 起不来），
 * 也顺带把命令注入的口子开给配置。
 *
 * 走 cmd 时的引号有个坑：Node 给 cmd.exe 传参时会自己加一层引号并把内部 `"`
 * 转义成 `\"`，而 cmd 不认这种转义（实测报 `Cannot find module 'D:\...\"D:\...'`）。
 * 所以用 cross-spawn 那套办法：整条命令行外面再包一层引号，
 * 并开 windowsVerbatimArguments 让 Node 原样传递、不做任何 quoting。
 */
function spawnTarget(command: string, args: string[]): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== 'win32') return { file: command, args, verbatim: false }

  const lower = command.toLowerCase()
  const needsCmd = lower.endsWith('.cmd') || lower.endsWith('.bat')
  /* 裸名字（npx / npm / node）在 PATH 里解析到的也可能是 .cmd，一并走 cmd */
  const isBare = !command.includes('/') && !command.includes('\\')
  if (!needsCmd && !isBare) return { file: command, args, verbatim: false }

  const quote = (part: string) => (/[\s&|<>^()"]/.test(part) ? `"${part.replace(/"/g, '""')}"` : part)
  const inner = [command, ...args].map(quote).join(' ')
  return {
    file: process.env.comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${inner}"`],
    verbatim: true,
  }
}

class Connection {
  private child: ChildProcessWithoutNullStreams
  private name: string
  private buffer = ''
  private nextId = 1
  private pending = new Map<number, Pending>()
  private ready: Promise<void>
  private dead = false

  /* 注意：Node 的 strip-only 模式不支持 TS 的参数属性（constructor(private x)），
     必须显式声明字段再赋值，否则 tsc 过、运行时直接抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX */
  constructor(name: string, config: ServerConfig) {
    this.name = name
    const target = spawnTarget(config.command, config.args ?? [])
    this.child = spawn(target.file, target.args, {
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: target.verbatim,
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr.on('data', () => { /* 服务器日志不往用户界面抛 */ })

    /* spawn 失败（命令不存在、没有执行权限）走 error 事件，不是抛异常。
       没有这个监听器，一个拼错的命令名就能把整个服务进程带崩。 */
    this.child.on('error', (error: Error) => {
      this.dead = true
      this.failAll(new Error(`${this.name} 启动失败：${error.message}`))
    })
    this.child.on('exit', () => {
      this.dead = true
      this.failAll(new Error(`${this.name} 已退出`))
    })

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
    if (this.dead) return Promise.reject(new Error(`${this.name} 已退出`))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.name} 响应超时（${method}）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      /* 进程刚死时写管道会 EPIPE：不接住就是一个 uncaught，整个服务跟着挂 */
      try {
        this.child.stdin.write(`${payload}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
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
    this.dead = true
    /* 走 cmd.exe 时只 kill 它自己，真正的 node 进程会变孤儿一直挂着 */
    killTree(this.child.pid)
    this.child.kill()
  }
}

/** 新增/覆盖一个 MCP 服务器；写盘后再热加载，不用重启应用 */
export async function saveMcpServer(name: string, server: ServerConfig, path = configFile): Promise<void> {
  const config = await readMcpConfig(path)
  const next: Config = {
    ...config,
    mcpServers: { ...(config.mcpServers ?? {}), [name]: server },
  }
  await mkdir(dirname(path), { recursive: true }).catch(() => {})
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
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

/**
 * 探测每个服务器能不能起来。
 *
 * 为什么不复用 loadMcpTools：那个会顺手注册工具，探测只想「问一句怎么样」，
 * 失败了要在界面上给人看原因 —— 而不是只留一行 console.warn 让人去翻日志。
 */
export type McpProbe = {
  name: string
  command: string
  ok: boolean
  tools: number
  ms: number
  error?: string
}

export async function probeMcpServers(path = configFile): Promise<McpProbe[]> {
  const config = await readMcpConfig(path)
  const servers = Object.entries(config.mcpServers ?? {})
  if (!servers.length) return []

  return Promise.all(servers.map(async ([name, server]) => {
    const startedAt = Date.now()
    const command = [server.command, ...(server.args ?? [])].join(' ')
    const connection = new Connection(name, server)
    connections.add(connection)
    try {
      const list = await connection.listTools()
      return { name, command, ok: true, tools: list.length, ms: Date.now() - startedAt }
    } catch (error) {
      return {
        name,
        command,
        ok: false,
        tools: 0,
        ms: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      connection.close()
      connections.delete(connection)
    }
  }))
}

/** 配置里有哪些服务器（不启动进程，纯读文件） */
export async function listMcpServers(path = configFile): Promise<{ name: string; command: string }[]> {
  const config = await readMcpConfig(path)
  return Object.entries(config.mcpServers ?? {}).map(([name, server]) => ({
    name,
    command: [server.command, ...(server.args ?? [])].join(' '),
  }))
}

export const mcpConfigPath = configFile
