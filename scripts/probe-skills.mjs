/**
 * 技能库探针：不用真模型，跑一遍「造 → 入库 → 新会话复用」的完整链路。
 *
 * 为什么用脚本化的假模型：这一步要验证的是**接线**（目录注入、动态注册、派发、入库门槛），
 * 不是模型的语义判断。接错了必须报错，接对了不该因为模型换了说法就红。
 * 语义那一段（换个措辞它会不会想到用技能）得用真模型，见 docs 里的说明。
 *
 * 用法：node --experimental-strip-types scripts/probe-skills.mjs
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'

const provider = { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }

const memory = {
  async digest() { return '' },
  async append(entry) { return entry },
  async list() { return [] },
  async forget() { return true },
  async clear() { return 0 },
}

const scripted = (steps, onSystem) => {
  let index = 0
  return {
    async *stream(input) {
      onSystem?.(input)
      const step = steps[Math.min(index, steps.length - 1)]
      index += 1
      for (const chunk of step) yield chunk
    },
  }
}

const call = (name, args, id) => ({ type: 'tool_call', index: 0, id, name, argsDelta: JSON.stringify(args) })

async function runOnce(workspaceDir, goal, client) {
  const registry = createRunRegistry()
  const events = []
  registry.create('r1')
  registry.subscribe('r1', 0, (frame) => events.push(frame.event))
  await executeRun(registry, 'r1', {
    protocol: 1, runId: 'r1', threadId: 't1', workspaceId: 'probe', conversationId: 'c1',
    roleId: 'implementer', providerId: 'deepseek', model: 'deepseek-chat', goal,
    workspaceDir, fullAccess: true, history: [],
  }, provider, 'sk-probe', client, memory)
  return events
}

const check = (ok, label, extra = '') => {
  console.log(`${ok ? '  ok' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`)
  if (!ok) process.exitCode = 1
}

const root = await mkdtemp(join(tmpdir(), 'sagent-probe-skill-'))
try {
  console.log(`[probe] 工作区：${root}`)

  /* 会话 A：造技能，然后立刻用它 */
  const code = [
    'export async function run(args) {',
    '  return `renamed ${args.count ?? 0} files`',
    '}',
    'export async function selftest() {',
    '  const out = await run({ count: 2 })',
    '  if (!out.includes("2")) throw new Error("selftest 输出不对")',
    '}',
    '',
  ].join('\n')

  const sessionA = scripted([
    [call('create_skill', {
      name: 'rename-by-date',
      when: '当用户要把一批文件按拍摄日期重命名时使用',
      params: { type: 'object', properties: { count: { type: 'number' } } },
      code,
    }, 'c1'), { type: 'done', reason: 'tool_calls' }],
    [call('skill__rename-by-date', { count: 12 }, 'c2'), { type: 'done', reason: 'tool_calls' }],
    [{ type: 'text', text: '建好了，也用过了' }, { type: 'done', reason: 'stop' }],
  ])

  const eventsA = await runOnce(root, '把这些照片按拍摄日期重命名，做成工具以后都用', sessionA)
  const resultsA = eventsA.filter((event) => event.type === 'tool.result')
  check(resultsA[0]?.ok === true, '会话 A：create_skill 通过自测并入库', resultsA[0]?.detail?.split('\n')[0])
  check(resultsA[1]?.ok === true, '会话 A：入库后下一步就能调 skill__rename-by-date', resultsA[1]?.detail)
  check((await stat(join(root, '.sagent', 'skills', 'rename-by-date', 'run.mjs'))).isFile(), '技能文件落在 .sagent/skills/ 下')
  check(eventsA.some((event) => event.type === 'skill.proposed' && event.proposal.trigger === 'user-intent'), 'A5：用户原话命中「做成工具」并发出提议')

  const head = await readFile(join(root, '.sagent', 'skills', 'rename-by-date', 'SKILL.md'), 'utf8')
  check(/^---\nname: rename-by-date/.test(head) && /when:/.test(head), 'SKILL.md 的 front-matter 可读')

  /* 会话 B：新开一条对话，换一种措辞，看工具表和提示词里有没有它 */
  let seenSystem = ''
  let seenTools = []
  const sessionB = scripted([[{ type: 'text', text: '我可以用现成的技能' }, { type: 'done', reason: 'stop' }]], (input) => {
    seenSystem = input.messages[0].content
    seenTools = (input.tools ?? []).map((tool) => tool.name)
  })

  await runOnce(root, '这些照片名字太乱，按日期整理一下', sessionB)
  check(seenTools.includes('skill__rename-by-date'), '会话 B：工具表里有 skill__rename-by-date')
  check(seenTools.includes('create_skill'), '会话 B：create_skill 也在（完全访问）')
  check(/已经造好的技能/.test(seenSystem) && /skill__rename-by-date/.test(seenSystem), '会话 B：系统提示里有技能目录')
  check(/当用户要把一批文件按拍摄日期重命名时使用/.test(seenSystem), '会话 B：目录带的是触发条件，不是名字复述')

  console.log('[probe] 提示词里的技能段：')
  const section = seenSystem.split('\n').filter((line, index, all) => {
    const start = all.findIndex((item) => item.includes('已经造好的技能'))
    return start >= 0 && index >= start && index <= start + 4
  })
  section.forEach((line) => console.log(`    ${line}`))
} finally {
  await rm(root, { recursive: true, force: true })
}
