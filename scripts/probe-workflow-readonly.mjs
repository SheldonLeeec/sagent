/**
 * 只读工作流实测：节点不再假装写文件，验收也不再拿「没写文件」拒收。
 *
 * 失败现场：工作区只读 → 节点没有 write_file → 它把代码贴在回答里并声称
 * 「已写入、已验证」→ 验收判证据伪造 → 重做 → 再编一次 → 106K token 白烧。
 *
 * 断言：跑完 / 节点被接受 / 交付里没有「已写入 / 测试通过」这类claim。
 *
 * 用法：node scripts/probe-workflow-readonly.mjs
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const ROOT = process.cwd()
const WS = join(ROOT, '.data', 'e2e-workflow-ro', 'ws')

rmSync(join(ROOT, '.data', 'e2e-workflow-ro'), { recursive: true, force: true })
mkdirSync(join(WS, 'lib'), { recursive: true })
writeFileSync(join(WS, 'package.json'), JSON.stringify({ name: 'xy', type: 'module' }, null, 2), 'utf8')
writeFileSync(join(WS, 'lib', 'store.js'), [
  "import { readFile, writeFile } from 'node:fs/promises'",
  "const FILE = 'data/db.json'",
  'export async function load() { return JSON.parse(await readFile(FILE, "utf8")) }',
  'export async function save(db) { await writeFile(FILE, JSON.stringify(db)) }',
].join('\n'), 'utf8')

async function readStream(url, isDone, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const frames = []
  try {
    const response = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
        const line = chunk.split('\n').find((item) => item.startsWith('data:'))
        if (!line) continue
        try {
          const parsed = JSON.parse(line.slice(5).trim())
          frames.push(parsed.event ?? parsed)
        } catch { /* 心跳 */ }
      }
      if (isDone(frames)) break
    }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return frames
}

const runId = `ro-${Date.now().toString(36)}`
const created = await fetch(`${BASE}/api/workflows`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    runId,
    workspaceId: 'ws',
    workflowId: `wf-${runId}`,
    goal: '把 lib/store.js 从 JSON 文件迁到 SQLite：给出表结构、迁移步骤、风险与回滚方式。只读模式，给方案，不要贴完整实现。',
    blocks: [{ id: 'impl', kind: 'agent', roleId: 'implementer', label: '出方案' }],
    edges: [],
    startId: 'impl',
    rounds: 1,
    roles: [{ id: 'implementer', name: '实现工程师', brief: '直接动手改代码，边写边解释为什么这么改。' }],
    providerId: 'deepseek',
    model: 'deepseek-chat',
    workspaceDir: WS,
    fullAccess: false,
    budget: { maxTokens: 80_000 },
  }),
})
if (!created.ok) throw new Error(`启动失败：HTTP ${created.status} ${(await created.text()).slice(0, 160)}`)

const frames = await readStream(
  `${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`,
  (list) => list.some((frame) => ['run.finished', 'run.failed'].includes(frame.type)),
  300_000,
)

const returned = frames.filter((frame) => frame.type === 'task.returned').map((frame) => frame.result?.status)
const finished = frames.find((frame) => frame.type === 'run.finished')
const summary = finished?.outcome?.result?.summary ?? ''
const tokens = finished?.outcome?.result?.spend?.tokens ?? 0

const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

check('节点被接受（不再无休止退回）', returned.includes('done'), `status=${returned.join(',') || '无'}`)
check('交付没有声称已写入 / 已执行', !/已写入|已经写入|已落盘|测试通过|已执行迁移/.test(summary),
  (summary.match(/已写入|已经写入|已落盘|测试通过|已执行迁移/) ?? ['无'])[0])
check('token 花得合理（< 60K）', tokens > 0 && tokens < 60_000, `${tokens} token`)

console.log(`\n${results.filter(Boolean).length}/${results.length} 通过`)
process.exit(0)
