/**
 * A9 跨会话复用探针（真模型）。
 *
 * 验证的不是接线，是语义：会话 A 造出来的技能，会话 B 换了措辞之后，
 * 模型会不会真的想到去调它，而不是把脚本再写一遍。
 *
 * 接线那一段由 `probe-skills.mjs` 用假模型覆盖（快、免费、不会 flaky）；
 * 这一条必须用真模型，否则「它认得出该用技能」这句话没有证据。
 *
 * 用法：node --experimental-strip-types scripts/probe-skill-reuse.mjs
 * 退出码：0 通过；1 失败；2 没配密钥（跳过，不算通过）
 */
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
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
  console.log(`[probe] 没有配置 ${providerId} 的密钥（当前状态：${JSON.stringify(keyState(providerId))}），这条探针需要真模型，跳过。`)
  process.exit(2)
}

/* 记忆端口：探针不往真实记忆里写东西 */
const memory = {
  async digest() { return '' },
  async append(entry) { return entry },
  async list() { return [] },
  async forget() { return true },
  async clear() { return 0 },
}

const root = await mkdtemp(join(tmpdir(), 'sagent-probe-reuse-'))
const transcript = []

async function runOnce(label, goal) {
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
    roleBrief: '直接动手改代码，边写边解释为什么这么改。',
    providerId,
    model: provider.defaultModel,
    goal,
    workspaceDir: root,
    fullAccess: true,
    history: [],
    budget: { maxSteps: 14, maxWallClockMs: 4 * 60 * 1000, maxTokens: 300_000 },
  }, provider, apiKey, openAICompatClient, memory)

  const tools = events.filter((event) => event.type === 'tool.call').map((event) => event.text ?? event.tool)
  const finished = events.find((event) => event.type === 'run.finished')
  const text = events.filter((event) => event.type === 'text.delta').map((event) => event.text).join('')
  transcript.push({ label, goal, tools, text: text.slice(0, 400), outcome: finished?.outcome?.type, seconds: Math.round((Date.now() - started) / 1000) })
  return { tools, text, outcome: finished?.outcome }
}

const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ok' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`)
  if (!ok) process.exitCode = 1
}

try {
  /* 造几个文件，任务才具体：统计各扩展名的数量 */
  await writeFile(join(root, 'notes.txt'), 'a\n', 'utf8')
  await writeFile(join(root, 'todo.txt'), 'b\n', 'utf8')
  await writeFile(join(root, 'readme.md'), '# x\n', 'utf8')
  await writeFile(join(root, 'data.json'), '{}\n', 'utf8')
  await mkdir(join(root, 'shots'), { recursive: true })
  await writeFile(join(root, 'shots', 'a.png'), '', 'utf8')
  await writeFile(join(root, 'shots', 'b.png'), '', 'utf8')

  console.log(`[probe] 工作区：${root}`)
  console.log('[probe] 会话 A：让模型做一遍并做成技能…')

  const a = await runOnce('A', '统计一下这个目录里每种扩展名各有多少个文件。这件事我以后经常要查，做成技能吧。')
  console.log(`    工具：${a.tools.join(' / ') || '（没调工具）'}`)
  check(a.tools.some((name) => name === 'create_skill'), '会话 A 调了 create_skill')

  const skillsDir = join(root, '.sagent', 'skills')
  const dirs = await readdir(skillsDir, { withFileTypes: true }).then((items) => items.filter((item) => item.isDirectory() && !item.name.startsWith('.')).map((item) => item.name)).catch(() => [])
  check(dirs.length === 1, '技能落盘且只有一个', dirs.join('、') || '（没有）')

  if (!dirs.length) {
    console.log('[probe] 没有技能可复用，后面的断言没有意义，停在这里。')
  } else {
    const name = dirs[0]
    const skillFile = await stat(join(skillsDir, name, 'run.mjs')).then((info) => info.isFile()).catch(() => false)
    check(skillFile, `技能 ${name} 有 run.mjs`)

    /* 新开一条对话：registry 是新的、history 是空的，只有工作区是同一个 */
    console.log('[probe] 会话 B：换一种说法，看它会不会用现成的…')
    const b = await runOnce('B', '这个目录里各种类型的文件各有几个？')
    console.log(`    工具：${b.tools.join(' / ') || '（没调工具）'}`)

    const used = b.tools.find((item) => item.startsWith(`skill__${name}`) || item.includes(`skill__${name}`))
    check(Boolean(used), `会话 B 复用了 skill__${name}`, used ?? '（没用到）')

    const rewrote = b.tools.some((item) => /write_file|run_command/.test(item) && /count|统计/.test(item))
    check(!rewrote, '会话 B 没有重写一遍脚本')
  }
} finally {
  console.log('\n[probe] 两轮的工具调用：')
  for (const item of transcript) {
    console.log(`  ${item.label}（${item.seconds}s，${item.outcome}）：${item.goal}`)
    console.log(`    工具：${item.tools.join(' / ') || '（没调工具）'}`)
    console.log(`    回答：${item.text.replace(/\s+/g, ' ').slice(0, 160) || '（空）'}`)
  }
  await rm(root, { recursive: true, force: true })
}
