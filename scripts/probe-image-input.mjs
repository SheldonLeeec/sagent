/**
 * 贴图实测：上传 → 视觉描述 → 对话模型回答。
 *
 * 模型本身看不到像素；服务端先用视觉模型把图讲清楚，再拼进对话。
 * 断言：回答能说出图里的内容，而不是「我看不到图片」。
 *
 * 用法：node scripts/probe-image-input.mjs [图片路径]
 */

import { readFile } from 'node:fs/promises'

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const file = process.argv[2] ?? '.data/uploads/efba91195b4827bc798f.png'

const bytes = await readFile(file)
const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`

const uploaded = await fetch(`${BASE}/api/uploads`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ dataUrl }),
}).then(async (response) => ({ ok: response.ok, body: await response.json() }))

if (!uploaded.ok || !uploaded.body?.id) {
  console.log('FAIL 上传：', JSON.stringify(uploaded.body).slice(0, 200))
  process.exit(1)
}
console.log('上传成功：', uploaded.body.id, `${uploaded.body.width}×${uploaded.body.height}`)

const runId = `img-in-${Date.now().toString(36)}`
const created = await fetch(`${BASE}/api/runs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    runId,
    threadId: 'probe-image-input',
    workspaceId: 'ws',
    conversationId: 'probe-image-input',
    roleId: 'implementer',
    roleName: '实现工程师',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal: '我发的这张图是什么？用两三句话说清楚，不要联网搜。',
    images: [uploaded.body.id],
    workspaceDir: process.cwd(),
    fullAccess: false,
    history: [],
  }),
})
if (!created.ok) throw new Error(`HTTP ${created.status}`)

const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 240_000)
const events = []
try {
  const response = await fetch(`${BASE}/api/runs/${encodeURIComponent(runId)}/events?from=0`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  })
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
        events.push(parsed.event ?? parsed)
      } catch { /* 心跳 */ }
    }
    if (events.some((event) => ['run.finished', 'run.failed'].includes(event.type))) break
  }
} finally {
  clearTimeout(timer)
}

const finished = events.find((event) => event.type === 'run.finished')
const replaced = events.find((event) => event.type === 'text.replace')
const streamed = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
const text = replaced?.text ?? finished?.outcome?.result?.summary ?? streamed

console.log('\n回答：\n' + text.slice(0, 500))
console.log('\n检查：')
console.log('  认出了书法/兰亭：', /兰亭|书法|行书|王羲之/.test(text))
console.log('  没有说看不到图：', !/看不到|无法查看|没有视觉/.test(text))
process.exit(0)
