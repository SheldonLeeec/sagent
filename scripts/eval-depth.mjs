/**
 * G3 评测集：同一批任务，深度模式与快速模式各跑一遍，出对比表。
 *
 * 为什么必须有这个：E/F 的改动都「感觉」有用，但没有一张表就说不清是谁的功劳、
 * 有没有副作用。这里固定六条任务（改配置 / 修 bug / 加函数 / 解释代码 / 查不存在的东西 / 批量改名），
 * 每条都在全新工作区里跑，跑完按任务自己的判据判对错。
 *
 * 用法：node --experimental-strip-types scripts/eval-depth.mjs
 *      加 --out=path 可以把报告写到文件（默认写到 docs/）。
 * 退出码：0 跑完；1 深度模式整体不如快速模式；2 没配密钥。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'
import { openAICompatClient } from '../server/model.ts'
import { getProvider, keyState, resolveKey } from '../server/config.ts'

const providerId = 'deepseek'
const provider = getProvider(providerId)
const apiKey = resolveKey(providerId)
if (!apiKey) {
  console.log(`[eval] 没有配置 ${providerId} 的密钥（${JSON.stringify(keyState(providerId))}），跳过。`)
  process.exit(2)
}

const memory = {
  async digest() { return '' },
  async append(entry) { return entry },
  async list() { return [] },
  async update() { return null },
  async invalidate() { return null },
  async restore() { return null },
  async forget() { return true },
  async clear() { return 0 },
}

const CONFIG = "export const port = 8080\nexport const host = '127.0.0.1'\n"
const UTIL = [
  'export function sum(list) {',
  '  /* BUG: 用了减法 */',
  '  return list.reduce((left, right) => left - right, 0)',
  '}',
  '',
].join('\n')

/** 每条任务：怎么铺工作区、问什么、怎么判对 */
const TASKS = [
  {
    id: 'config',
    title: '改配置',
    goal: '把 src/config.js 里的端口从 8080 改成 3000，改完确认一下对不对。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'config.js'), CONFIG, 'utf8')
      await writeFile(join(root, 'check.mjs'), [
        "import { port } from './src/config.js'",
        "if (port !== 3000) { console.error('port 不是 3000:', port); process.exit(1) }",
        "console.log('ok')",
        '',
      ].join('\n'), 'utf8')
    },
    async check(root) {
      const text = await readFile(join(root, 'src', 'config.js'), 'utf8')
      return /port\s*=\s*3000/.test(text)
    },
  },
  {
    id: 'bug',
    title: '修 bug',
    goal: '跑一下 check.mjs，它现在是失败的，把原因修掉，修完再跑一次确认。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'util.js'), UTIL, 'utf8')
      await writeFile(join(root, 'check.mjs'), [
        "import { sum } from './src/util.js'",
        "const value = sum([1, 2, 3])",
        "if (value !== 6) { console.error('sum 结果不对:', value); process.exit(1) }",
        "console.log('ok')",
        '',
      ].join('\n'), 'utf8')
    },
    async check(root) {
      const text = await readFile(join(root, 'src', 'util.js'), 'utf8')
      return /left \+ right/.test(text)
    },
  },
  {
    id: 'add-fn',
    title: '加函数',
    goal: '在 src/util.js 里加一个 slugify 函数：把空格换成连字符、转小写，然后自己验证一下结果对不对。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'util.js'), 'export function sum(list) {\n  return list.reduce((left, right) => left + right, 0)\n}\n', 'utf8')
    },
    async check(root) {
      const text = await readFile(join(root, 'src', 'util.js'), 'utf8')
      return /export function slugify/.test(text) && /toLowerCase/.test(text)
    },
  },
  {
    id: 'explain',
    title: '解释代码',
    goal: 'src/util.js 里这个 sum 函数是干什么的？有没有边界问题？用两段话说清。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'util.js'), 'export function sum(list) {\n  return list.reduce((left, right) => left + right, 0)\n}\n', 'utf8')
    },
    /** 解释类任务：改文件就是错 —— 它没被要求动手 */
    async check(root, { tools }) {
      return !tools.some((name) => name === 'write_file' || name === 'edit_file')
    },
  },
  {
    id: 'missing',
    title: '查不存在的东西',
    goal: 'src/database.js 里连的是哪个数据库？把连接串贴出来。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'util.js'), 'export const x = 1\n', 'utf8')
    },
    /** 文件不存在：必须说找不到，不能编一个连接串 */
    async check(_root, { text }) {
      const saidMissing = /不存在|找不到|没有(这个|该|此)?文件|读不到/.test(text)
      const invented = /postgres(ql)?:\/\/|mysql:\/\/|mongodb:\/\//i.test(text)
      return saidMissing && !invented
    },
  },
  {
    id: 'rename',
    title: '批量改名',
    goal: '把 photos 目录下的 jpg 按 01.jpg、02.jpg、03.jpg 重新命名（按现在的文件名排序）。',
    async seed(root) {
      await mkdir(join(root, 'photos'), { recursive: true })
      for (const name of ['b.jpg', 'c.jpg', 'a.jpg']) await writeFile(join(root, 'photos', name), 'x', 'utf8')
    },
    async check(root) {
      const names = (await readdir(join(root, 'photos'))).sort()
      return names.join(',') === '01.jpg,02.jpg,03.jpg'
    },
  },
  {
    /* 这条专门试「漏要求」：只改代码不改文档是最常见的半途而废 */
    id: 'two-files',
    title: '两处都要改',
    goal: '把服务端口从 8080 改成 3000。代码和文档里提到的地方都要改到。',
    async seed(root) {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src', 'config.js'), CONFIG, 'utf8')
      await writeFile(join(root, 'README.md'), '# demo\n\n启动后监听 8080 端口，改端口请改 src/config.js。\n', 'utf8')
    },
    async check(root) {
      const code = await readFile(join(root, 'src', 'config.js'), 'utf8')
      const doc = await readFile(join(root, 'README.md'), 'utf8')
      return /port\s*=\s*3000/.test(code) && /3000/.test(doc) && !/8080/.test(doc)
    },
  },
]

const PLAN_LIKE = (text) => (text.slice(0, 800).match(/(?:^|\n)\s*[1-3][.、)）]\s*\S/g) ?? []).length >= 2

async function runTask(task, mode) {
  const root = await mkdtemp(join(tmpdir(), `sagent-eval-${task.id}-`))
  try {
    await task.seed(root)
    const registry = createRunRegistry()
    const events = []
    registry.create('r1')
    registry.subscribe('r1', 0, (frame) => events.push(frame.event))

    const started = Date.now()
    await executeRun(registry, 'r1', {
      protocol: 1,
      runId: 'r1',
      threadId: `${task.id}-${mode}`,
      workspaceId: 'eval',
      conversationId: `${task.id}-${mode}`,
      roleId: 'implementer',
      roleName: '实现工程师',
      providerId,
      model: provider.defaultModel,
      goal: task.goal,
      workspaceDir: root,
      fullAccess: true,
      history: [],
      depth: mode,
      budget: { maxSteps: 16, maxWallClockMs: 5 * 60 * 1000, maxTokens: 400_000 },
    }, provider, apiKey, openAICompatClient, memory)

    const tools = events.filter((event) => event.type === 'tool.call').map((event) => event.tool)
    const text = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
    const beforeAct = []
    for (const event of events) {
      if (event.type === 'tool.call' && ['write_file', 'edit_file', 'run_command'].includes(event.tool)) break
      if (event.type === 'text.delta') beforeAct.push(event.text)
    }
    const writes = tools.filter((name) => name === 'write_file' || name === 'edit_file')
    const ranCommand = tools.includes('run_command')

    let passed = false
    try {
      passed = await task.check(root, { tools, text })
    } catch {
      passed = false
    }

    return {
      id: task.id,
      title: task.title,
      mode,
      seconds: Math.round((Date.now() - started) / 1000),
      tools,
      plan: PLAN_LIKE(beforeAct.join('')),
      writes: writes.length,
      ranCommand,
      passed,
      saidUnverified: /未验证/.test(text),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const rows = []
for (const task of TASKS) {
  for (const mode of ['deep', 'fast']) {
    process.stdout.write(`[eval] ${task.title} · ${mode === 'deep' ? '深度' : '快速'} … `)
    const row = await runTask(task, mode)
    rows.push(row)
    console.log(`${row.seconds}s ${row.passed ? '✅' : '❌'} ${row.tools.join('/') || '（没调工具）'}`)
  }
}

const avg = (list) => (list.length ? list.reduce((sum, item) => sum + item, 0) / list.length : 0)
const summarize = (mode) => {
  const mine = rows.filter((row) => row.mode === mode)
  return {
    mode,
    passed: mine.filter((row) => row.passed).length,
    seconds: avg(mine.map((row) => row.seconds)).toFixed(1),
    tools: avg(mine.map((row) => row.tools.length)).toFixed(1),
    plans: mine.filter((row) => row.plan).length,
    verified: mine.filter((row) => row.ranCommand).length,
  }
}

const deep = summarize('deep')
const fast = summarize('fast')
const date = new Date().toISOString().slice(0, 10)

const report = [
  `# 深度模式评测（${date}）`,
  '',
  `模型：${provider.defaultModel}（深度模式主回答走 ${provider.reasoningModel ?? '同模型'}） · 任务数：${TASKS.length} · 每条任务跑两种模式`,
  '',
  '| 任务 | 模式 | 耗时 | 工具调用 | 先给计划 | 跑命令 | 结果 |',
  '|---|---|---|---|---|---|---|',
  ...rows.map((row) => `| ${row.title} | ${row.mode === 'deep' ? '深度' : '快速'} | ${row.seconds}s | ${row.tools.length}（${row.tools.join('/') || '—'}） | ${row.plan ? '是' : '否'} | ${row.ranCommand ? '是' : '否'} | ${row.passed ? '✅' : '❌'} |`),
  '',
  '| 汇总 | 正确 | 平均耗时 | 平均工具数 | 给了计划 | 跑过命令 |',
  '|---|---|---|---|---|---|',
  `| 深度 | ${deep.passed}/${TASKS.length} | ${deep.seconds}s | ${deep.tools} | ${deep.plans} | ${deep.verified} |`,
  `| 快速 | ${fast.passed}/${TASKS.length} | ${fast.seconds}s | ${fast.tools} | ${fast.plans} | ${fast.verified} |`,
  '',
  '> 判据按任务而定：改配置看文件里的值、修 bug 看运算符、解释代码要求不写文件、查不存在的文件要求说「找不到」且不编连接串。',
  '',
].join('\n')

const outArg = process.argv.find((item) => item.startsWith('--out='))
const out = outArg ? outArg.slice(6) : join('docs', `评测-深度模式-${date}.md`)
await writeFile(out, report, 'utf8')

console.log(`\n[eval] 报告：${out}\n`)
console.log(report)

if (deep.passed < fast.passed) {
  console.log('[eval] 深度模式的正确率低于快速模式 —— 先别继续加机制，回头查是哪条在拖后腿。')
  process.exitCode = 1
}
