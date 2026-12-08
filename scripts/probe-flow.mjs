/**
 * 临时探针：跑一个单节点工作流，看节点是否真的调用工具读文件。
 *
 * 用法：node --experimental-strip-types scripts/probe-flow.mjs "节点目标"
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeWorkflow } from '../server/workflow.ts'
import { openAICompatClient } from '../server/model.ts'

const goal = process.argv[2] ?? '读 server/tools/index.ts，列出它注册了哪些工具，每个一句话说明'
const roleBrief = process.argv[3] ?? '读代码、找事实、给结论'

const raw = await readFile(join(process.cwd(), '.data', 'config.json'), 'utf8')
const apiKey = JSON.parse(raw)?.secrets?.deepseek?.key
if (!apiKey) throw new Error('没找到 deepseek 密钥')

const provider = { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }

const registry = createRunRegistry()
const events = []
registry.create('flow-probe')
registry.subscribe('flow-probe', 0, (frame) => events.push(frame.event))

const startedAt = Date.now()
await executeWorkflow(
  registry,
  'flow-probe',
  {
    protocol: 1,
    runId: 'flow-probe',
    workspaceId: 'w',
    workflowId: 'probe',
    goal,
    blocks: [{ id: 'n1', kind: 'agent', roleId: 'impl', label: '查证并回答' }],
    edges: [],
    startId: 'n1',
    rounds: 1,
    roles: [{ id: 'impl', name: '工程师', brief: roleBrief }],
    providerId: 'deepseek',
    model: 'deepseek-chat',
    workspaceDir: process.cwd(),
    fullAccess: false,
  },
  provider,
  apiKey,
  openAICompatClient,
)

const snapshot = registry.snapshot('flow-probe')
const text = events.filter((e) => e.type === 'text.delta').map((e) => e.text).join('')

console.log('\n=== 耗时', Math.round((Date.now() - startedAt) / 1000) + 's | 状态', snapshot.status, '===')

console.log('\n--- 工具调用 ---')
const calls = events.filter((e) => e.type === 'tool.call')
if (!calls.length) console.log('  （一次都没调）')
for (const call of calls) console.log('  ·', call.text)
for (const result of events.filter((e) => e.type === 'tool.result')) {
  console.log('  →', result.ok ? '成功' : '失败', (result.detail ?? '').slice(0, 70).replace(/\n/g, ' '))
}

console.log('\n--- 产物 ---')
console.log(text)

console.log('\n--- 事件类型 ---')
const counts = {}
for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1
console.log(' ', Object.entries(counts).map(([k, v]) => `${k}×${v}`).join('  '))

const returned = events.find((e) => e.type === 'task.returned')
if (returned?.result?.evidence) {
  console.log('\n--- 证据 ---')
  returned.result.evidence.forEach((item) => console.log('  ·', item.kind, item.result, '|', item.detail))
}
