/**
 * MCP 客户端断言：用一个假服务器跑真协议（stdio + JSON-RPC）。
 * 验的是握手、工具发现、调用透传，以及「某个服务器挂了不影响别人」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeMcp, loadMcpTools } from '../server/mcp.ts'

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
