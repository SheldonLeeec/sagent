/**
 * 临时探针：直接跑一轮真实对话，看模型到底贴不贴图。
 * 不依赖浏览器 —— 界面那边这几轮老是无帧/滚动失效。
 *
 * 用法：node --experimental-strip-types scripts/probe-reply.mjs "问题"
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'

const goal = process.argv[2] ?? '给我看看腾龙28-200样片'

const raw = await readFile(join(process.cwd(), '.data', 'config.json'), 'utf8')
const apiKey = JSON.parse(raw)?.secrets?.deepseek?.key
if (!apiKey) throw new Error('没找到 deepseek 密钥')

const registry = createRunRegistry()
const events = []
registry.create('probe')
registry.subscribe('probe', 0, (frame) => events.push(frame.event))

const startedAt = Date.now()
await executeRun(
  registry,
  'probe',
  {
    protocol: 1,
    runId: 'probe',
    threadId: 't',
    workspaceId: 'w',
    conversationId: 'c',
    roleId: 'implementer',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal,
    workspaceDir: process.cwd(),
    fullAccess: false,
    history: [],
  },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' },
  apiKey,
)

const snapshot = registry.snapshot('probe')
const text = events.filter((e) => e.type === 'text.delta').map((e) => e.text).join('')
const replaced = events.filter((e) => e.type === 'text.replace')

console.log('\n=== 耗时', Math.round((Date.now() - startedAt) / 1000) + 's | 状态', snapshot.status, '===')
console.log('\n--- 工具调用 ---')
for (const e of events.filter((e) => e.type === 'tool.call')) console.log('  ·', e.text)
for (const e of events.filter((e) => e.type === 'tool.result')) console.log('  →', e.ok ? '成功' : '失败', (e.detail ?? '').slice(0, 90).replace(/\n/g, ' '))

console.log('\n--- 正文里的图片引用 ---')
const refs = [...text.matchAll(/!\[[^\]]*\]\(\/api\/file\/[a-f0-9]{20}\)/g)].map((m) => m[0])
console.log('  共', refs.length, '处')
refs.forEach((r) => console.log('  ', r.slice(0, 100)))

console.log('\n--- 用了哪些围栏 ---')
const fences = [...text.matchAll(/^:::([a-z][\w-]*)/gm)].map((m) => m[1])
console.log(' ', fences.length ? fences.join(', ') : '（没有）')

if (replaced.length) console.log('\n--- 服务端清洗了', replaced[0].dropped, '个假地址 ---')

console.log('\n--- 正文 ---')
console.log(text)
