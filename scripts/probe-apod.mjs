import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'
import { openAICompatClient } from '../server/model.ts'
import { getProvider, resolveKey } from '../server/config.ts'

const provider = getProvider('deepseek')
const apiKey = resolveKey('deepseek')
const root = await mkdtemp(join(tmpdir(), 'apod-probe-'))
const target = join(root, 'apod_2026_03')
const memory = {
  async digest() { return '' }, async append(e) { return e }, async list() { return [] },
  async update() { return null }, async invalidate() { return null }, async restore() { return null },
  async forget() { return true }, async clear() { return 0 },
}
const registry = createRunRegistry(); registry.create('r1')
const events = []
registry.subscribe('r1', 0, (f) => events.push(f.event))
const started = Date.now()
await executeRun(registry, 'r1', {
  protocol: 1, runId: 'r1', threadId: 't', workspaceId: 'w', conversationId: 'c',
  roleId: 'implementer', providerId: 'deepseek', model: provider.defaultModel,
  goal: `把 2026 年 3 月 1 日到 3 日的 APOD 图片下载到 ${target} 下，按日期命名。下完告诉我每天的文件名和字节数。`,
  workspaceDir: root, fullAccess: true, history: [], depth: 'deep',
  budget: { maxSteps: 32, maxWallClockMs: 8 * 60 * 1000, maxTokens: 600000 },
}, provider, apiKey, openAICompatClient, memory)
const tools = events.filter((e) => e.type === 'tool.call').map((e) => e.tool)
const notes = events.filter((e) => e.type === 'task.note').map((e) => e.text)
const text = events.filter((e) => e.type === 'text.delta').map((e) => e.text).join('')
const files = await readdir(target).catch(() => [])
const sizes = []
for (const f of files) sizes.push(`${f}:${(await stat(join(target, f))).size}`)
console.log('用时', Math.round((Date.now() - started) / 1000) + 's')
console.log('工具', tools.length, tools.join('/'))
console.log('笔记', JSON.stringify(notes, null, 0))
console.log('文件', files.length, sizes.join(' | '))
console.log('回答开头', text.slice(0, 300).replace(/\s+/g, ' '))
await rm(root, { recursive: true, force: true })
