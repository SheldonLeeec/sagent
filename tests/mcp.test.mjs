/**
 * MCP 客户端断言：用一个假服务器跑真协议（stdio + JSON-RPC）。
 * 验的是握手、工具发现、调用透传，以及「某个服务器挂了不影响别人」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeMcp, loadMcpTools, probeMcpServers } from '../server/mcp.ts'

const FAKE_SERVER = `
let buffer = ''
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      reply(message.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })
    } else if (message.method === 'tools/list') {
      reply(message.id, {
        tools: [{
          name: 'echo',
          description: '把输入原样返回',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        }],
      })
    } else if (message.method === 'tools/call') {
      reply(message.id, { content: [{ type: 'text', text: 'echo:' + message.params.arguments.text }] })
    }
  }
})
`

const config = (command, args) => JSON.stringify({
  mcpServers: { fake: { command, args } },
})

test('握手 + 工具发现 + 调用透传', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    const serverPath = join(dir, 'fake-mcp.mjs')
    await writeFile(serverPath, FAKE_SERVER, 'utf8')
    const configPath = join(dir, 'mcp.json')
    await writeFile(configPath, config(process.execPath, [serverPath]), 'utf8')

    const tools = await loadMcpTools(configPath)
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'mcp__fake__echo')
    assert.match(tools[0].description, /原样返回/)

    const result = await tools[0].run({ text: '你好' }, {
      workspaceDir: dir,
      fullAccess: false,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, true)
    assert.equal(result.content, 'echo:你好')
  } finally {
    closeMcp()
    await rm(dir, { recursive: true, force: true })
  }
})

test('配置为空时不启动任何进程', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    const configPath = join(dir, 'mcp.json')
    await writeFile(configPath, '{}', 'utf8')
    assert.deepEqual(await loadMcpTools(configPath), [])
  } finally {
    closeMcp()
    await rm(dir, { recursive: true, force: true })
  }
})

test('配置文件不存在时静默返回空', async () => {
  assert.deepEqual(await loadMcpTools(join(tmpdir(), 'definitely-missing.json')), [])
})

test('服务器起不来只跳过它，不抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    const configPath = join(dir, 'mcp.json')
    await writeFile(configPath, config(process.execPath, ['-e', 'process.exit(1)']), 'utf8')
    const tools = await loadMcpTools(configPath)
    assert.deepEqual(tools, [])
  } finally {
    closeMcp()
    await rm(dir, { recursive: true, force: true })
  }
})

test('参数里有空格也能起来（Windows 上曾整段起不来）', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    /* 目录名带空格：路径会被当成两个参数，是 Windows shell 拼接的经典坑 */
    const spaced = join(base, 'dir with space')
    await mkdir(spaced, { recursive: true })
    const serverPath = join(spaced, 'fake mcp.mjs')
    await writeFile(serverPath, FAKE_SERVER, 'utf8')

    const configPath = join(base, 'mcp.json')
    await writeFile(configPath, config(process.execPath, [serverPath]), 'utf8')

    const tools = await loadMcpTools(configPath)
    assert.equal(tools.length, 1, '带空格的路径必须能起')
    assert.equal(tools[0].name, 'mcp__fake__echo')
  } finally {
    closeMcp()
    await rm(base, { recursive: true, force: true })
  }
})

test('探测结果说清每个服务器起没起来、为什么', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    const goodPath = join(dir, 'fake-mcp.mjs')
    await writeFile(goodPath, FAKE_SERVER, 'utf8')
    const configPath = join(dir, 'mcp.json')
    await writeFile(configPath, JSON.stringify({
      mcpServers: {
        good: { command: process.execPath, args: [goodPath] },
        /* 这个命令根本不存在：探测要能报出来，而不是悄悄消失 */
        bad: { command: 'definitely-not-a-real-command-xyz', args: [] },
      },
    }), 'utf8')

    const results = await probeMcpServers(configPath)
    const good = results.find((item) => item.name === 'good')
    const bad = results.find((item) => item.name === 'bad')

    assert.equal(results.length, 2)
    assert.equal(good?.ok, true)
    assert.equal(good?.tools, 1)
    assert.equal(bad?.ok, false)
    assert.ok((bad?.error ?? '').length > 0, '起不来的要给原因')
  } finally {
    closeMcp()
    await rm(dir, { recursive: true, force: true })
  }
})

test('命令路径不存在时走 error 事件，不能把整个进程带崩', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-mcp-'))
  try {
    const configPath = join(dir, 'mcp.json')
    /* 绝对路径 + 不存在：不经过 cmd 包装，spawn 直接 ENOENT ——
       走的是 error 事件而不是 exit。没监听器的话这一下会把服务进程带崩 */
    await writeFile(configPath, JSON.stringify({
      mcpServers: { broken: { command: 'D:/definitely/missing/binary.exe', args: [] } },
    }), 'utf8')

    const tools = await loadMcpTools(configPath)
    assert.deepEqual(tools, [])
    /* 能跑到这行就说明进程还活着 */
  } finally {
    closeMcp()
    await rm(dir, { recursive: true, force: true })
  }
})
