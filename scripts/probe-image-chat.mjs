/**
 * 对话里的搜图实测：模型会不会用上「画面」描述、还会不会写「未经核对」。
 *
 * 用法：node scripts/probe-image-chat.mjs "给我看看腾龙 28-200mm 的样片"
 */

const BASE = process.env.SAGENT_API ?? 'http://127.0.0.1:8787'
const goal = process.argv[2] ?? '给我看看腾龙 28-200mm 的样片，两三张就行。'

const runId = `img-${Date.now().toString(36)}`
const created = await fetch(`${BASE}/api/runs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    protocol: 1,
    runId,
    threadId: 'probe-image',
    workspaceId: 'ws',
    conversationId: 'probe-image',
    roleId: 'implementer',
    roleName: '实现工程师',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal,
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
const tools = events.filter((event) => event.type === 'tool.call').map((event) => event.tool)

console.log('工具：', tools.join(' → ') || '（没调）')
console.log('正文：\n' + text.slice(0, 1200))
console.log('\n检查：')
console.log('  调了 fetch_images：', tools.includes('fetch_images'))
console.log('  有可显示图片：', /!\[[^\]]*\]\(\/api\/file\/[a-f0-9]{20}\)/.test(text))
console.log('  图注带画面描述：', /画面：|产品图：/.test(text))
console.log('  还在写「未核对」：', /未经核对|未核对画面/.test(text))
process.exit(0)
