/**
 * 技能库断言：契约（SKILL.md）、入库门槛（自测）、动态注册、目录注入、造工具触发。
 *
 * 这几件事的共同点是「错了不会立刻报错，只会让技能库慢慢变脏」——
 * 所以每条都要有硬断言：坏代码不入库、坏文件要报出来、提示词里真的看得见。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'
import { buildSystemPrompt } from '../server/context.ts'
import { checkName, createSkillLibrary, parseSkill, readCalls, removeSkill, renderSkill, scanSkills, setSkillStatus } from '../server/skills/index.ts'
import { detectBannedTrigger, detectIntentTrigger, detectRepeatTrigger } from '../server/skills/trigger.ts'

const provider = {
  id: 'deepseek',
  name: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  models: ['deepseek-chat'],
  defaultModel: 'deepseek-chat',
}

const HEAD = (name, when = '当用户要跑这个技能时使用', params = '{"type":"object","properties":{}}') =>
  `---\nname: ${name}\nwhen: ${when}\nparams: ${params}\n---\n`

async function withWorkspace(fn) {
  const root = await mkdtemp(join(tmpdir(), 'sagent-skill-'))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 手写一个技能（模拟「上一次会话造好的」） */
async function seedSkill(root, name, code, when) {
  const dir = join(root, '.sagent', 'skills', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), HEAD(name, when), 'utf8')
  await writeFile(join(dir, 'run.mjs'), code, 'utf8')
  return dir
}

/* ---------- A1：契约与解析 ---------- */

test('解析 SKILL.md：三个字段都读得出来', () => {
  const parsed = parseSkill(HEAD('rename-by-date', '当用户要把一批文件按拍摄日期重命名时使用', '{"type":"object","properties":{"dir":{"type":"string"}},"required":["dir"]}'))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.head.name, 'rename-by-date')
  assert.match(parsed.head.when, /拍摄日期/)
  assert.deepEqual(parsed.head.params.required, ['dir'])
})

test('解析 SKILL.md：params 写成多行 JSON 也认', () => {
  const text = [
    '---',
    'name: multi-line',
    'when: 当用户要验证多行参数时使用',
    'params:',
    '{',
    '  "type": "object",',
    '  "properties": {',
    '    "path": { "type": "string" }',
    '  }',
    '}',
    '---',
    '',
  ].join('\n')
  const parsed = parseSkill(text)
  assert.equal(parsed.ok, true)
  assert.deepEqual(Object.keys(parsed.head.params.properties), ['path'])
})

test('解析 SKILL.md：缺 front-matter / 坏名字 / 坏 JSON 都要报出原因', () => {
  const noHead = parseSkill('# 就是一个 markdown 文件\n')
  assert.equal(noHead.ok, false)
  assert.match(noHead.error, /front-matter/)

  const badName = parseSkill(HEAD('Rename By Date'))
  assert.equal(badName.ok, false)
  assert.match(badName.error, /name 只能用/)

  const badJson = parseSkill(HEAD('ok-name', undefined, '{oops}'))
  assert.equal(badJson.ok, false)
  assert.match(badJson.error, /JSON/)
})

test('名字规则：拒绝首尾分隔符与连续分隔符（工具名要能被稳定解析）', () => {
  assert.equal(checkName('rename-by-date'), null)
  assert.equal(checkName('a1_b2'), null)
  assert.ok(checkName('-lead'))
  assert.ok(checkName('trail-'))
  assert.ok(checkName('double__under'))
  assert.ok(checkName(''))
})

test('render 与 parse 互为逆运算', () => {
  const head = { name: 'roundtrip', when: '当用户要验证往返时使用', params: { type: 'object', properties: { n: { type: 'number' } } } }
  const parsed = parseSkill(renderSkill(head))
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.head, head)
})

/* ---------- A3：扫描与注册 ---------- */

test('扫描：正常技能进列表，坏技能单独报出来而不是静默丢掉', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'good-one', 'export async function run() { return "ok" }\nexport async function selftest() {}\n')

    /* 缺 run.mjs */
    const missing = join(root, '.sagent', 'skills', 'no-code')
    await mkdir(missing, { recursive: true })
    await writeFile(join(missing, 'SKILL.md'), HEAD('no-code'), 'utf8')

    /* 目录名与 name 不一致 */
    const mismatch = join(root, '.sagent', 'skills', 'wrong-dir')
    await mkdir(mismatch, { recursive: true })
    await writeFile(join(mismatch, 'SKILL.md'), HEAD('other-name'), 'utf8')
    await writeFile(join(mismatch, 'run.mjs'), 'export async function run() {}\n', 'utf8')

    const scan = await scanSkills(root)
    assert.deepEqual(scan.skills.map((item) => item.name), ['good-one'])
    assert.deepEqual(scan.broken.map((item) => item.dir).sort(), ['no-code', 'wrong-dir'])
  })
})

test('注册：技能以 skill__<名字> 进工具表，执行后返回它自己的输出', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'echo-args', [
      'export async function run(args) { return `got:${args.word ?? ""}` }',
      'export async function selftest() {}',
      '',
    ].join('\n'))

    const library = await createSkillLibrary(root)
    const names = library.tools().map((tool) => tool.name)
    assert.deepEqual(names, ['skill__echo-args'])

    const tool = library.tools().find((item) => item.name === 'skill__echo-args')
    assert.ok(tool, '注册后应该在工具表里')

    const result = await tool.run({ word: 'hi' }, {
      workspaceDir: root,
      fullAccess: true,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, true)
    assert.match(result.content, /got:hi/)
  })
})

test('注册：只读权限下技能不执行（技能代码可能写文件）', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'writer', 'export async function run() { return "wrote" }\nexport async function selftest() {}\n')
    const library = await createSkillLibrary(root)
    const tool = library.tools().find((item) => item.name === 'skill__writer')
    const result = await tool.run({}, { workspaceDir: root, fullAccess: false, signal: new AbortController().signal })
    assert.equal(result.ok, false)
    assert.match(result.content, /完全访问/)
  })
})

/* ---------- A2：create_skill 的入库门槛 ---------- */

const scripted = (steps) => {
  let index = 0
  return {
    async *stream() {
      const step = steps[Math.min(index, steps.length - 1)]
      index += 1
      for (const chunk of step) yield chunk
    },
  }
}

const call = (name, args, id = 'c1') => ({ type: 'tool_call', index: 0, id, name, argsDelta: JSON.stringify(args) })

async function runOnce(root, client, overrides = {}) {
  const registry = createRunRegistry()
  const events = []
  registry.create('r1')
  registry.subscribe('r1', 0, (frame) => events.push(frame.event))
  const request = {
    protocol: 1,
    runId: 'r1',
    threadId: 't1',
    workspaceId: 'ws',
    conversationId: 'c1',
    roleId: 'implementer',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal: '跑一下',
    workspaceDir: root,
    fullAccess: true,
    history: [],
    ...overrides,
  }
  const memory = {
    async digest() { return '' },
    async append(entry) { return entry },
    async list() { return [] },
    async forget() { return true },
    async clear() { return 0 },
  }
  await executeRun(registry, 'r1', request, provider, 'sk-test', client, memory)
  return { snapshot: registry.snapshot('r1'), events }
}

test('create_skill：自测通过才入库，下一步就能直接调用', async () => {
  await withWorkspace(async (root) => {
    const code = [
      'export async function run(args) { return `made:${args.n ?? 0}` }',
      'export async function selftest() { if (1 + 1 !== 2) throw new Error("不可能") }',
      '',
    ].join('\n')

    const client = scripted([
      [call('create_skill', {
        name: 'add-one',
        when: '当用户要把一个数加一时使用',
        params: { type: 'object', properties: { n: { type: 'number' } } },
        code,
      }, 'c1'), { type: 'done', reason: 'tool_calls' }],
      /* 同一轮里紧接着调用刚建好的技能：证明它已经进了工具表 */
      [call('skill__add-one', { n: 41 }, 'c2'), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '好了' }, { type: 'done', reason: 'stop' }],
    ])

    const { events } = await runOnce(root, client)
    const results = events.filter((event) => event.type === 'tool.result')

    assert.equal(results[0].ok, true, results[0].detail)
    assert.equal(results[1].ok, true, results[1].detail)
    assert.match(results[1].detail, /made:41/)

    const dir = join(root, '.sagent', 'skills', 'add-one')
    assert.equal((await stat(dir)).isDirectory(), true)
    const head = parseSkill(await readFile(join(dir, 'SKILL.md'), 'utf8'))
    assert.equal(head.ok, true)
    assert.equal(head.head.when, '当用户要把一个数加一时使用')
  })
})

test('create_skill：自测失败不入库，工作区里不留半成品', async () => {
  await withWorkspace(async (root) => {
    const code = [
      'export async function run() { return "x" }',
      'export async function selftest() { throw new Error("自测就该失败") }',
      '',
    ].join('\n')

    const client = scripted([
      [call('create_skill', {
        name: 'broken-skill',
        when: '当用户要验证坏技能不入库时使用',
        params: { type: 'object', properties: {} },
        code,
      }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '没成' }, { type: 'done', reason: 'stop' }],
    ])

    const { events } = await runOnce(root, client)
    const result = events.find((event) => event.type === 'tool.result')
    assert.equal(result.ok, false)
    assert.match(result.detail, /自测/)

    const exists = await stat(join(root, '.sagent', 'skills', 'broken-skill')).then(() => true).catch(() => false)
    assert.equal(exists, false, '失败时不该留下目录')
  })
})

test('create_skill：同名技能默认不覆盖，带 overwrite 才替换', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'taken', 'export async function run() { return "old" }\nexport async function selftest() {}\n')

    const library = await createSkillLibrary(root)
    const tool = library.createTool()
    const ctx = { workspaceDir: root, fullAccess: true, signal: new AbortController().signal }
    const base = {
      name: 'taken',
      when: '当用户要验证覆盖规则时使用',
      params: { type: 'object', properties: {} },
      code: 'export async function run() { return "new" }\nexport async function selftest() {}\n',
    }

    const blocked = await tool.run(base, ctx)
    assert.equal(blocked.ok, false)
    assert.match(blocked.content, /overwrite/)

    const replaced = await tool.run({ ...base, overwrite: true }, ctx)
    assert.equal(replaced.ok, true)
    const code = await readFile(join(root, '.sagent', 'skills', 'taken', 'run.mjs'), 'utf8')
    assert.match(code, /new/)
  })
})

/* ---------- A7：调用流水与自动停用 ---------- */

const skillCtx = (root) => ({ workspaceDir: root, fullAccess: true, signal: new AbortController().signal })

test('调用记录：成功与失败都落一条，流水能读回来', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'flaky', [
      'export async function run(args) {',
      '  if (args.fail) throw new Error("boom")',
      '  return "ok"',
      '}',
      'export async function selftest() {}',
      '',
    ].join('\n'))

    const library = await createSkillLibrary(root)
    const tool = library.tools()[0]
    await tool.run({ fail: true }, skillCtx(root))
    await tool.run({}, skillCtx(root))

    const calls = await readCalls(root, 10)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].ok, false)
    assert.match(calls[0].error, /boom/)
    assert.equal(calls[1].ok, true)

    const entry = library.list()[0]
    assert.equal(entry.calls, 2)
    assert.equal(entry.failures, 1)
    assert.equal(entry.streak, 0, '成功一次要把连败清零')
  })
})

test('连续失败 3 次自动停用：工具表与目录都不再出现，但文件还在', async () => {
  await withWorkspace(async (root) => {
    const dir = await seedSkill(root, 'always-broken', 'export async function run() { throw new Error("nope") }\nexport async function selftest() {}\n')
    const library = await createSkillLibrary(root)
    const tool = library.tools()[0]

    for (let i = 0; i < 3; i += 1) await tool.run({}, skillCtx(root))

    assert.equal(library.tools().length, 0, '停用后不该再进工具表')
    assert.match(library.catalog(), /被停用/)
    assert.equal((await stat(join(dir, 'run.mjs'))).isFile(), true, '停用不删代码')

    const entry = library.list()[0]
    assert.equal(entry.status, 'disabled')
    assert.equal(entry.streak, 3)
  })
})

test('停用可恢复：重新启用后连败清零，工具回到表里', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'recoverable', 'export async function run() { throw new Error("x") }\nexport async function selftest() {}\n')
    const library = await createSkillLibrary(root)
    const tool = library.tools()[0]
    for (let i = 0; i < 3; i += 1) await tool.run({}, skillCtx(root))
    assert.equal(library.list()[0].status, 'disabled')

    await setSkillStatus(root, 'recoverable', 'active')
    const next = await createSkillLibrary(root)
    assert.equal(next.list()[0].status, 'active')
    assert.equal(next.list()[0].streak, 0)
    assert.deepEqual(next.tools().map((item) => item.name), ['skill__recoverable'])
  })
})

test('删除：代码与统计一起清，同名重建不会继承旧连败', async () => {
  await withWorkspace(async (root) => {
    const dir = await seedSkill(root, 'gone', 'export async function run() { throw new Error("x") }\nexport async function selftest() {}\n')
    const library = await createSkillLibrary(root)
    for (let i = 0; i < 3; i += 1) await library.tools()[0].run({}, skillCtx(root))

    await removeSkill(root, 'gone')
    assert.equal(await stat(dir).then(() => true).catch(() => false), false)

    const stats = JSON.parse(await readFile(join(root, '.sagent', 'skills', '.stats.json'), 'utf8'))
    assert.equal(stats.gone, undefined)
  })
})

test('删除：名字不合规要拒绝（不能让 .. 走到技能目录之外）', async () => {
  await withWorkspace(async (root) => {
    await assert.rejects(() => removeSkill(root, '../outside'), /name 只能用/)
  })
})

/* ---------- A4：目录注入 ---------- */

test('目录：带上 when 与调用次数，常用的排前面', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'rare-one', 'export async function run() {}\nexport async function selftest() {}\n', '当用户很少用到它时使用')
    await seedSkill(root, 'hot-one', 'export async function run() {}\nexport async function selftest() {}\n', '当用户经常用到它时使用')
    await writeFile(join(root, '.sagent', 'skills', '.stats.json'), JSON.stringify({ 'hot-one': { calls: 7, lastUsedAt: Date.now() } }), 'utf8')

    const library = await createSkillLibrary(root)
    const catalog = library.catalog()

    assert.match(catalog, /skill__hot-one/)
    assert.match(catalog, /当用户经常用到它时使用/)
    assert.match(catalog, /用过 7 次/)
    assert.ok(catalog.indexOf('skill__hot-one') < catalog.indexOf('skill__rare-one'), '常用的要排在前面')
  })
})

test('目录：没有技能时不产生空段，有技能时提示词里出现复用规则', () => {
  const base = { roleId: 'implementer', workspaceDir: 'D:/w', map: { text: '', files: 0, truncated: false }, fullAccess: false }

  const empty = buildSystemPrompt(base)
  assert.doesNotMatch(empty, /已经造好的技能/)

  const withSkills = buildSystemPrompt({ ...base, skills: '## 已经造好的技能（同类任务直接调，不要重写）\n\n- `skill__x` — 当用户要 x 时使用' })
  assert.match(withSkills, /skill__x/)
  assert.match(withSkills, /直接调 `skill__<名字>`/)
})

test('目录：超出预算就截断，不把提示词撑爆', async () => {
  await withWorkspace(async (root) => {
    for (const name of ['a-one', 'b-two', 'c-three', 'd-four']) {
      await seedSkill(root, name, 'export async function run() {}\nexport async function selftest() {}\n', `当用户要处理 ${name} 这类任务时使用`)
    }
    const library = await createSkillLibrary(root)
    const catalog = library.catalog(160)
    assert.ok(catalog.length <= 260, `目录过长：${catalog.length}`)
    assert.match(catalog, /没列出/)
  })
})

/* ---------- A5：四条触发线 ---------- */

test('触发：用户说「做成工具 / 以后都这样」→ user-intent', () => {
  const proposal = detectIntentTrigger('这个整理照片的流程帮我做成工具，以后都这样用')
  assert.equal(proposal.trigger, 'user-intent')
  assert.match(proposal.reason, /做成工具/)
  assert.ok(proposal.when.length > 0)
})

test('触发：出现「每天 / 批量」→ batch', () => {
  assert.equal(detectIntentTrigger('每天把下载目录里的图片按日期归档').trigger, 'batch')
  assert.equal(detectIntentTrigger('批量把这些表格的表头统一一下').trigger, 'batch')
  assert.equal(detectIntentTrigger('看看这个目录'), null)
})

test('触发：同一组参数第 2 次 → repeat；第 1 次不提', () => {
  assert.equal(detectRepeatTrigger({ tool: 'list_dir', repeats: 1 }), null)
  const proposal = detectRepeatTrigger({ tool: 'list_dir', repeats: 2, sample: 'list_dir .' })
  assert.equal(proposal.trigger, 'repeat')
  assert.match(proposal.reason, /2 次/)
})

test('触发：工具被摘掉 → banned', () => {
  const proposal = detectBannedTrigger({ tool: 'web_fetch', used: 10 })
  assert.equal(proposal.trigger, 'banned')
  assert.match(proposal.topic, /web_fetch/)
})

test('触发接入执行循环：同一组参数用两次，只发一条 repeat 提议', async () => {
  await withWorkspace(async (root) => {
    const client = scripted([
      [call('list_dir', { path: '.' }), { type: 'done', reason: 'tool_calls' }],
      [call('list_dir', { path: '.' }), { type: 'done', reason: 'tool_calls' }],
      [{ type: 'text', text: '好了' }, { type: 'done', reason: 'stop' }],
    ])

    const { events } = await runOnce(root, client, { fullAccess: false })
    const proposals = events.filter((event) => event.type === 'skill.proposed')

    assert.equal(proposals.length, 1, '一轮里同一类只提一次')
    assert.equal(proposals[0].proposal.trigger, 'repeat')
  })
})

test('触发接入执行循环：用户原话里的「每天」开局就提', async () => {
  await withWorkspace(async (root) => {
    const client = scripted([[{ type: 'text', text: '好' }, { type: 'done', reason: 'stop' }]])
    const { events } = await runOnce(root, client, { goal: '每天帮我整理一次下载目录' })
    const proposals = events.filter((event) => event.type === 'skill.proposed')
    assert.equal(proposals.length, 1)
    assert.equal(proposals[0].proposal.trigger, 'batch')
  })
})

test('执行循环：没有技能时提示词里不出现技能段', async () => {
  await withWorkspace(async (root) => {
    let system = ''
    const client = {
      async *stream(input) {
        system = input.messages[0].content
        yield { type: 'text', text: 'ok' }
        yield { type: 'done', reason: 'stop' }
      },
    }
    await runOnce(root, client)
    assert.doesNotMatch(system, /已经造好的技能/)
  })
})

/* ---------- D2：长期未用归档 ---------- */

test('连续 20 轮运行没用到：归档，工具表与目录里都不再出现，代码还在', async () => {
  await withWorkspace(async (root) => {
    const dir = await seedSkill(root, 'dusty', 'export async function run() { return "ok" }\nexport async function selftest() {}\n')
    let library = await createSkillLibrary(root)
    for (let i = 1; i < 20; i += 1) library = await createSkillLibrary(root)

    const entry = library.list()[0]
    assert.equal(entry.status, 'archived')
    assert.equal(entry.idleRuns, 20)
    assert.equal(library.tools().length, 0, '归档的不该再进工具表')
    assert.match(library.catalog(), /已归档/)
    assert.equal((await stat(join(dir, 'run.mjs'))).isFile(), true, '归档不删代码')
  })
})

test('用到一次就清零缺勤，不会被归档；归档后也能恢复', async () => {
  await withWorkspace(async (root) => {
    await seedSkill(root, 'used', 'export async function run() { return "ok" }\nexport async function selftest() {}\n')
    let library = await createSkillLibrary(root)
    for (let i = 0; i < 10; i += 1) library = await createSkillLibrary(root)
    await library.tools()[0].run({}, skillCtx(root))

    library = await createSkillLibrary(root)
    assert.equal(library.list()[0].idleRuns, 1, '用一次就把之前的缺勤清零')
    assert.equal(library.list()[0].status, 'active')

    /* 再空转 19 轮归档，然后手动恢复 */
    for (let i = 0; i < 20; i += 1) library = await createSkillLibrary(root)
    assert.equal(library.list()[0].status, 'archived')
    await setSkillStatus(root, 'used', 'active')
    library = await createSkillLibrary(root)
    assert.equal(library.list()[0].status, 'active')
    assert.deepEqual(library.tools().map((tool) => tool.name), ['skill__used'])
  })
})
