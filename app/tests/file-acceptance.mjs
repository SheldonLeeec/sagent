import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preview } from 'vite'
import { defaultProvider, defaultRoles } from '../src/model.ts'

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { DEEPSEEK_API_KEY } = process.env
if (!DEEPSEEK_API_KEY) throw new Error('Set DEEPSEEK_API_KEY before running the real-model acceptance test')
const scratch = join(app, '..', '.sagent')
await mkdir(scratch, { recursive: true })
const directory = await mkdtemp(join(scratch, 'file-acceptance-'))
const [host, product, engineer, reviewer] = defaultRoles
const node = (id, label, kind, phase, role, instruction, tools = false) => ({
  id, position: { x: 0, y: 0 }, data: { label, kind, phase, role: role.id, instruction, tools },
})
const graph = {
  nodes: [
    node('work', '写入公告', 'work', 'each', engineer, '用工具创建或更新当前目录的 release-note.md。首次没有退回意见时，故意只写标题「# 发布公告」和正文「帮助文档已发布。」。存在退回意见时，保持标题并将正文改为「帮助文档已发布，详见 /help。」。写完用读取工具核对。', true),
    node('link', '链接检查', 'review', 'each', reviewer, '必须用只读工具读取 release-note.md。正文只有包含 /help 才通过，缺失则退回。工具执行后只输出约定 JSON。', true),
    node('format', '格式检查', 'review', 'each', product, '必须用只读工具读取 release-note.md。只检查 Markdown 标题和一行正文是否存在。工具执行后只输出约定 JSON。', true),
    node('final', '总体验收', 'final', 'after', host, '根据两位审核者实际读取的结果验收，确认文件符合要求并给出检查证据。'),
  ],
  edges: [['work', 'link'], ['work', 'format'], ['link', 'final'], ['format', 'final']]
    .map(([source, target]) => ({ id: source + '-' + target, source, target })),
}
let server
try {
  server = await preview({ root: app, configFile: join(app, 'vite.config.ts'), preview: { port: 4197, strictPort: true } })
  const post = async (action, body) => {
    const response = await fetch('http://127.0.0.1:4197/api/runs/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error)
    return data
  }
  const id = crypto.randomUUID()
  await post('start', { id, run: {
    mode: 'flow', topic: '写 release-note.md，包含 Markdown 标题、一行帮助文档发布公告和 /help 链接。',
    roles: defaultRoles, providers: [defaultProvider], host, participants: [product],
    rounds: 1, graph, directory, skills: [], fullAccess: true,
  } })
  let seen = 0
  for (let attempt = 0; attempt < 240; attempt++) {
    const run = await post('status', { id })
    for (const entry of run.entries.slice(seen)) {
      if (['agenda', 'decision', 'error', 'result'].includes(entry.kind)) console.log(entry.title)
    }
    seen = run.entries.length
    if (run.status !== 'running') {
      assert.equal(run.status, 'completed', run.entries.at(-1)?.text)
      assert.ok(run.entries.some((entry) => entry.title.includes('验收未通过')))
      assert.ok(run.entries.filter((entry) => entry.title.includes('工具记录')).length >= 5)
      const file = await readFile(join(directory, 'release-note.md'), 'utf8')
      assert.match(file, /^# 发布公告/m)
      assert.match(file, /\/help/)
      console.log('Passed: actual file writes, parallel read-only checks, rework, final delivery and disk verification')
      break
    }
    if (attempt === 239) throw new Error('Workflow timed out')
    await new Promise((done) => setTimeout(done, 1000))
  }
} finally {
  if (server) {
    server.httpServer.closeAllConnections()
    await new Promise((done) => server.httpServer.close(done))
  }
  await rm(directory, { recursive: true, force: true })
}


