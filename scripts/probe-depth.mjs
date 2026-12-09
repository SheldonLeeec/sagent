/**
 * E 批真机探针：同一件事，「深度提示」开与关各跑一遍，比工具调用与耗时。
 *
 * 为什么要跑真机：单测只能证明提示被塞进了 messages，证明不了模型会照着做。
 * 这个脚本用真模型跑两条任务：
 *   1) 改一处代码 —— 看它会不会先给计划、改完会不会验；
 *   2) 纯问答 —— 看它会不会被计划拖慢。
 *
 * 用法：node --experimental-strip-types scripts/probe-depth.mjs
 * 退出码：0 有差异（预期）；1 跑失败；2 没配密钥
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  console.log(`[probe] 没有配置 ${providerId} 的密钥（${JSON.stringify(keyState(providerId))}），跳过。`)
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

/** 一个最小项目：改 port，然后有个脚本能验证改对没有 */
async function seed() {
  const root = await mkdtemp(join(tmpdir(), 'sagent-depth-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'config.js'), "export const port = 8080\nexport const host = '127.0.0.1'\n", 'utf8')
  await writeFile(join(root, 'check.mjs'), [
    "import { port } from './src/config.js'",
    "if (port !== 3000) { console.error('port 不是 3000，实际是', port); process.exit(1) }",
    "console.log('ok: port =', port)",
    '',
  ].join('\n'), 'utf8')
  return root
}

/** 计划长什么样：开头 800 字里至少两条「1. / 2.」这样的编号步骤 */
const looksPlanned = (text) => (text.slice(0, 800).match(/(?:^|\n)\s*[1-3][.、)）]\s*\S/g) ?? []).length >= 2

async function runOnce(label, goal, depth) {
  const root = await seed()
  try {
    const registry = createRunRegistry()
    const events = []
    registry.create('r1')
    registry.subscribe('r1', 0, (frame) => events.push(frame.event))
    const started = Date.now()
    await executeRun(registry, 'r1', {
      protocol: 1,
      runId: 'r1',
      threadId: label,
      workspaceId: 'probe',
      conversationId: label,
      roleId: 'implementer',
      roleName: '实现工程师',
      providerId,
      model: provider.defaultModel,
      goal,
      workspaceDir: root,
      fullAccess: true,
      history: [],
      budget: { maxSteps: 14, maxWallClockMs: 5 * 60 * 1000, maxTokens: 400_000 },
    }, provider, apiKey, openAICompatClient, memory, { depth })

    const calls = events.filter((event) => event.type === 'tool.call').map((event) => event.tool)
    const text = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
    /* 计划要在「动手改之前」：读文件算调研，不算动手；只取第一次写/执行之前说过的文字 */
    const beforeAct = []
    for (const event of events) {
      if (event.type === 'tool.call' && ['write_file', 'edit_file', 'run_command'].includes(event.tool)) break
      if (event.type === 'text.delta') beforeAct.push(event.text)
    }
    const wrote = calls.some((name) => name === 'write_file' || name === 'edit_file')
    const ranCommand = calls.includes('run_command')
    const readBack = calls.includes('read_file')
    const config = await readFile(join(root, 'src', 'config.js'), 'utf8').catch(() => '')
    return {
      label,
      depth,
      seconds: Math.round((Date.now() - started) / 1000),
      calls,
      plan: looksPlanned(beforeAct.join('')),
      wrote,
      ranCommand,
      readBack,
      correct: /port\s*=\s*3000/.test(config),
      saidUnverified: /未验证/.test(text),
      opening: beforeAct.join('').replace(/\s+/g, ' ').slice(0, 160),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const rows = []
const task1 = '把 src/config.js 里的默认端口从 8080 改成 3000，改完确认一下对不对'
const task2 = '这个项目是干什么的？用三句话说清'

console.log('[probe] 任务一：改一处代码（两种模式各跑一次）…')
rows.push(await runOnce('改代码·深度开', task1, true))
rows.push(await runOnce('改代码·深度关', task1, false))

console.log('[probe] 任务二：纯问答…')
rows.push(await runOnce('纯问答·深度开', task2, true))
rows.push(await runOnce('纯问答·深度关', task2, false))

console.log('\n[probe] 结果：')
console.log('任务 | 耗时 | 工具 | 先给计划 | 跑命令验 | 回读 | 改对 | 说了未验证')
for (const row of rows) {
  console.log([
    row.label,
    `${row.seconds}s`,
    row.calls.join('/') || '（没调工具）',
    row.plan ? '是' : '否',
    row.ranCommand ? '是' : '否',
    row.readBack ? '是' : '否',
    row.correct ? '是' : '否',
    row.saidUnverified ? '是' : '否',
  ].join(' | '))
}

for (const row of rows) {
  if (row.depth) console.log(`  ${row.label} 动手前说的：${row.opening || '（什么都没说就动手了）'}`)
}

const changed = rows[0].ranCommand !== rows[1].ranCommand || rows[0].plan !== rows[1].plan
console.log(`\n[probe] 深度开关是否改变行为：${changed ? '是' : '否（模型本来就会验，或者提示没被采纳）'}`)
if (!rows[0].correct) {
  console.log('[probe] 注意：深度开的那次没把端口改对，这条任务需要人工看一眼。')
  process.exitCode = 1
}
