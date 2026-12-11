/**
 * HTTP 集成 + 契约断言：起真服务（随机端口），走真请求。
 * 这一层验的是「路由接线」和「响应形状」，不碰模型。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* 先把数据目录指到临时位置，避免污染真实 .data/config.json */
const dataDir = await mkdtemp(join(tmpdir(), 'sagent-api-'))
process.env.SAGENT_DATA_DIR = dataDir

const { app, runRegistry } = await import('../server/index.ts')

await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${app.address().port}`

const json = async (path, init) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null, raw: text }
}

test('健康检查带协议版本', async () => {
  const { status, body } = await json('/api/health')
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.protocol, 1)
})

test('provider 列表：默认 deepseek，未配置密钥', async () => {
  const { body } = await json('/api/providers')
  const provider = body.providers.find((item) => item.id === 'deepseek')
  assert.ok(provider)
  assert.equal(provider.baseUrl, 'https://api.deepseek.com')
  assert.equal(provider.keyConfigured, false)
  assert.equal(provider.keySource, null)
})

test('写入密钥：只回后四位，响应里没有明文', async () => {
  const secret = 'sk-integration-test-9f8e7d'
  const { body } = await json('/api/providers/deepseek/secret', {
    method: 'PUT',
    body: JSON.stringify({ key: secret }),
  })

  assert.equal(body.keyConfigured, true)
  assert.equal(body.keySource, 'config')
  assert.match(body.keyHint, /7d$/)
  assert.doesNotMatch(JSON.stringify(body), /integration-test/)

  const list = await json('/api/providers')
  assert.doesNotMatch(list.raw, /integration-test/)
})

test('改 host 后旧密钥立即失效', async () => {
  await json('/api/providers/deepseek', {
    method: 'PUT',
    body: JSON.stringify({ baseUrl: 'https://api.example.com' }),
  })
  const { body } = await json('/api/providers')
  assert.equal(body.providers.find((item) => item.id === 'deepseek').keyConfigured, false)

  await json('/api/providers/deepseek', {
    method: 'PUT',
    body: JSON.stringify({ baseUrl: 'https://api.deepseek.com' }),
  })
})

test('契约：非 https 地址被拒', async () => {
  const { status, body } = await json('/api/providers/deepseek', {
    method: 'PUT',
    body: JSON.stringify({ baseUrl: 'http://api.deepseek.com' }),
  })
  assert.equal(status, 400)
  assert.match(body.error, /https/)
})

test('契约：默认模型必须属于 models', async () => {
  const { status, body } = await json('/api/providers/deepseek', {
    method: 'PUT',
    body: JSON.stringify({ defaultModel: 'gpt-4o' }),
  })
  assert.equal(status, 400)
  assert.match(body.error, /models/)
})

test('契约：未知 provider 返回 404', async () => {
  const { status } = await json('/api/providers/nope/secret', {
    method: 'PUT',
    body: JSON.stringify({ key: 'sk-x' }),
  })
  assert.equal(status, 404)
})

test('契约：删除密钥后回到未配置', async () => {
  const { body } = await json('/api/providers/deepseek/secret', { method: 'DELETE' })
  assert.equal(body.keyConfigured, false)
})

test('起跑校验：未知 provider / 越界模型 / 协议版本 / 缺密钥', async () => {
  const base = {
    protocol: 1,
    runId: 'r1',
    threadId: 't1',
    workspaceId: 'w',
    conversationId: 'c',
    roleId: 'implementer',
    providerId: 'deepseek',
    model: 'deepseek-chat',
    goal: 'hi',
    workspaceDir: '.',
    fullAccess: false,
    history: [],
  }

  const unknown = await json('/api/runs', { method: 'POST', body: JSON.stringify({ ...base, providerId: 'nope' }) })
  assert.equal(unknown.status, 400)

  const badModel = await json('/api/runs', { method: 'POST', body: JSON.stringify({ ...base, model: 'gpt-4o' }) })
  assert.equal(badModel.status, 400)

  const badProtocol = await json('/api/runs', { method: 'POST', body: JSON.stringify({ ...base, protocol: 9 }) })
  assert.equal(badProtocol.status, 400)

  const noKey = await json('/api/runs', { method: 'POST', body: JSON.stringify(base) })
  assert.equal(noKey.status, 400)
  assert.match(noKey.body.error, /密钥/)
})

test('未知路由与不支持的方法', async () => {
  assert.equal((await json('/api/nope')).status, 404)
  const patch = await fetch(`${base}/api/providers/deepseek`, { method: 'PATCH' })
  assert.equal(patch.status, 405)
})

test('图片服务：回真图与正确 Content-Type，坏 id 404', async () => {
  const id = 'c'.repeat(20)
  await mkdir(join(dataDir, 'uploads'), { recursive: true })
  await writeFile(join(dataDir, 'uploads', `${id}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))

  const response = await fetch(`${base}/api/file/${id}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(bytes[0], 0x89)
  /* 内容寻址，可以长缓存 */
  assert.match(response.headers.get('cache-control') ?? '', /immutable/)

  const missing = await fetch(`${base}/api/file/${'d'.repeat(20)}`)
  assert.equal(missing.status, 404)

  /* 形状不对的 id 不进入读盘逻辑 */
  const bad = await fetch(`${base}/api/file/..%2F..%2Fetc%2Fpasswd`)
  assert.equal(bad.status, 404)
})

test('goal 太长直接拒：4MB 的 body 上限是给历史留的，不是给一条指令', async () => {
  const long = 'x'.repeat(40 * 1024)
  const { status, body } = await json('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      protocol: 1, runId: 'too-long', goal: long,
      providerId: 'deepseek', model: 'deepseek-chat',
      workspaceDir: dataDir, history: [],
    }),
  })
  assert.equal(status, 400)
  assert.match(body.error, /太长/)
})

test('同一个 runId 不能重复提交：会把正在跑的那条变成孤儿', async () => {
  /* 不真的跑模型：只验证「已存在且 running」这道闸。
     起一个永远跑不完的 run 不现实，所以直接占用 id 再打一次 */
  /* 先写一个假密钥过掉 provider 校验（不会真的调模型：下面这个 runId 我们
     自己先占住，请求在 create 之前就被挡回去了） */
  await json('/api/providers/deepseek/secret', {
    method: 'PUT',
    body: JSON.stringify({ key: 'sk-fake-for-test' }),
  })
  runRegistry.create('dup-test')

  const second = await json('/api/runs', {
    method: 'POST',
    body: JSON.stringify({
      protocol: 1, runId: 'dup-test', goal: '再发一次',
      providerId: 'deepseek', model: 'deepseek-chat',
      workspaceDir: dataDir, history: [],
    }),
  })
  assert.equal(second.status, 409, '重复的 runId 必须被挡住')
  assert.match(second.body.error, /已经在跑/)
  runRegistry.cancel('dup-test')
})

/* ---------- 技能接口：跟着工作区走 ---------- */

const skillRoot = await mkdtemp(join(tmpdir(), 'sagent-api-skill-'))

async function seedApiSkill(name, when = '当用户要测试接口时使用') {
  const dir = join(skillRoot, '.sagent', 'skills', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\nwhen: ${when}\nparams: {"type":"object","properties":{}}\n---\n`, 'utf8')
  await writeFile(join(dir, 'run.mjs'), 'export async function run() { return "ok" }\nexport async function selftest() {}\n', 'utf8')
}

test('技能接口：缺 dir 直接 400，不乱读目录', async () => {
  const { status, body } = await json('/api/skills')
  assert.equal(status, 400)
  assert.match(body.error, /dir/)
})

test('技能接口：列表带触发条件、次数与最近调用', async () => {
  await seedApiSkill('api-demo')
  const { status, body } = await json(`/api/skills?dir=${encodeURIComponent(skillRoot)}`)
  assert.equal(status, 200)
  const skill = body.skills.find((item) => item.name === 'api-demo')
  assert.ok(skill)
  assert.equal(skill.when, '当用户要测试接口时使用')
  assert.equal(skill.calls, 0)
  assert.equal(skill.status, 'active')
  assert.deepEqual(skill.recent, [])
})

test('技能接口：停用写回统计，再启用能恢复', async () => {
  const off = await json('/api/skills/toggle', {
    method: 'POST',
    body: JSON.stringify({ dir: skillRoot, name: 'api-demo', status: 'disabled' }),
  })
  assert.equal(off.status, 200)

  const after = await json(`/api/skills?dir=${encodeURIComponent(skillRoot)}`)
  assert.equal(after.body.skills.find((item) => item.name === 'api-demo').status, 'disabled')

  await json('/api/skills/toggle', {
    method: 'POST',
    body: JSON.stringify({ dir: skillRoot, name: 'api-demo', status: 'active' }),
  })
  const back = await json(`/api/skills?dir=${encodeURIComponent(skillRoot)}`)
  assert.equal(back.body.skills.find((item) => item.name === 'api-demo').status, 'active')
})

test('技能接口：非法名字 400，合法删除后列表里消失', async () => {
  const bad = await json(`/api/skills/${encodeURIComponent('../escape')}?dir=${encodeURIComponent(skillRoot)}`, { method: 'DELETE' })
  assert.equal(bad.status, 400)

  const gone = await json(`/api/skills/api-demo?dir=${encodeURIComponent(skillRoot)}`, { method: 'DELETE' })
  assert.equal(gone.status, 200)

  const after = await json(`/api/skills?dir=${encodeURIComponent(skillRoot)}`)
  assert.equal(after.body.skills.some((item) => item.name === 'api-demo'), false)
})

test('记忆接口：手动新增与修改，空/非法内容要挡', async () => {
  const added = await json('/api/memory', {
    method: 'POST',
    body: JSON.stringify({ kind: 'profile', text: '以后都用 pnpm' }),
  })
  assert.equal(added.status, 200)
  assert.equal(added.body.entry.text, '以后都用 pnpm')
  assert.equal(added.body.entry.source, 'manual')

  const badKind = await json('/api/memory', { method: 'POST', body: JSON.stringify({ kind: 'nope', text: '随便写点' }) })
  assert.equal(badKind.status, 400)

  const tooShort = await json('/api/memory', { method: 'POST', body: JSON.stringify({ kind: 'profile', text: 'x' }) })
  assert.equal(tooShort.status, 400)

  const id = added.body.entry.id
  const patched = await json(`/api/memory/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ text: '以后都用 pnpm，测试环境除外' }),
  })
  assert.equal(patched.status, 200)
  assert.match(patched.body.entry.text, /测试环境除外/)

  const listed = await json('/api/memory?kind=profile')
  assert.ok(listed.body.entries.some((entry) => entry.id === id && /测试环境除外/.test(entry.text)))

  const missing = await json('/api/memory/m-nope', { method: 'PATCH', body: JSON.stringify({ text: '改不到' }) })
  assert.equal(missing.status, 404)

  /* 失效与恢复：不删，只是不再注入 */
  const dead = await json(`/api/memory/${encodeURIComponent(id)}/invalidate`, { method: 'POST', body: '{}' })
  assert.equal(dead.status, 200)
  assert.ok(dead.body.entry.validTo)
  const afterDead = await json('/api/memory?kind=profile')
  assert.ok(afterDead.body.entries.find((entry) => entry.id === id).validTo, '列表里仍能看到，但带 validTo')

  const back = await json(`/api/memory/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' })
  assert.equal(back.status, 200)
  assert.equal(back.body.entry.validTo, undefined)
})

test('记忆接口：说「改成…」时旧说法自动失效', async () => {
  await json('/api/memory', {
    method: 'POST',
    body: JSON.stringify({ kind: 'project', workspaceId: 'ws-api', text: '项目用 pnpm 管理依赖' }),
  })
  const second = await json('/api/memory', {
    method: 'POST',
    body: JSON.stringify({ kind: 'project', workspaceId: 'ws-api', text: '项目改用 npm 管理依赖' }),
  })
  assert.equal(second.status, 200)
  assert.ok(second.body.superseded, '旧的那条应该被标为失效')
  assert.match(second.body.superseded.text, /pnpm/)
})

test('人工关卡持久化，重复批准只继续一次，拒绝后终止', async () => {
  const { getProvider, setSecret, clearSecret } = await import('../server/config.ts')
  const { createCheckpointStore } = await import('../server/checkpoint.ts')
  const { saveConversation, saveWorkspaces } = await import('../server/state.ts')
  const provider = getProvider('deepseek')
  setSecret(provider.id, 'sk-workflow-test-only')
  const runId = 'wf-approval-api'
  const root = `/api/workflows/${runId}`
  /* 按时间等，不按次数：全量跑的时候这台机器同时在跑别的测试，
     100 次 × 10ms 的一秒预算会让这条用例偶发超时（单独跑 300ms 就过） */
  const wait = async (predicate) => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      const { body } = await json(`${root}/checkpoint`)
      if (predicate(body)) return body
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail('等待关卡超时')
  }
  const decide = (gateId, decision) => json(`${root}/decide`, { method: 'POST', body: JSON.stringify({ gateId, decision }) })
  try {
    saveWorkspaces([{ id: 'test', name: '测试工作区', directory: '' }])
    saveConversation('workflow-origin', 'test', { id: 'workflow-origin', entries: [] })
    const created = await json('/api/workflows', { method: 'POST', body: JSON.stringify({
      protocol: 1, runId, workflowId: runId, workspaceId: 'test', goal: '检查两个审批环节',
      source: { conversationId: 'workflow-origin' },
      blocks: [{ id: 'a', kind: 'approval', label: '第一次' }, { id: 'b', kind: 'approval', label: '第二次' }],
      edges: [{ from: 'a', to: 'b' }], startId: 'a', rounds: 1,
      roles: [], providerId: provider.id, model: provider.defaultModel, fullAccess: false, workspaceDir: '',
    }) })
    assert.equal(created.status, 202)
    const first = await wait((body) => body.gate?.taskId === 'a@1')
    assert.equal(first.terminal.type, 'interrupt')
    const reopened = createCheckpointStore()
    await reopened.markInterrupted()
    assert.equal((await reopened.load(runId)).gate.id, first.gate.id)
    assert.equal((await json(`${root}/resume`, { method: 'POST', body: '{}' })).status, 409)
    const [a, b] = await Promise.all([decide(first.gate.id, 'approve'), decide(first.gate.id, 'approve')])
    assert.ok([a.status, b.status].includes(202))
    assert.equal(a.body.runId, b.body.runId)
    const second = await wait((body) => body.gate?.taskId === 'b@1')
    assert.match(second.outputs['a@1'], /用户已批准/)
    assert.equal((await decide(first.gate.id, 'reject')).status, 409)
    assert.equal((await decide(second.gate.id, 'reject')).status, 200)
    assert.equal((await decide(second.gate.id, 'reject')).status, 200)
    const cancelled = await wait((body) => body.status === 'cancelled')
    assert.equal(cancelled.terminal.type, 'cancelled')
    assert.equal(cancelled.outputs['b@1'], undefined)
    const { body: state } = await json('/api/state')
    const entries = state.workspaces.find((workspace) => workspace.id === 'test').conversations[0].entries
    assert.equal(entries.filter((entry) => entry.workflow?.id === runId).length, 1)
    assert.match(entries[0].text, /用户拒绝/)
  } finally {
    clearSecret(provider.id)
  }
})

test('限时人工关卡无需浏览器提交，自动进入超时分支', async () => {
  const { getProvider, setSecret, clearSecret } = await import('../server/config.ts')
  const provider = getProvider('deepseek')
  setSecret(provider.id, 'sk-workflow-test-only')
  try {
    const runId = 'wf-expiring-api'
    const response = await json('/api/workflows', { method: 'POST', body: JSON.stringify({
      protocol: 1, runId, workflowId: runId, workspaceId: 'test', goal: '检查超时分支',
      blocks: [
        { id: 'first', kind: 'approval', label: '限时确认', approvalTimeoutMs: 1000 },
        { id: 'normal', kind: 'approval', label: '正常路径' },
        { id: 'expired', kind: 'approval', label: '超时路径' },
      ],
      edges: [{ from: 'first', to: 'normal', when: 'approve' }, { from: 'first', to: 'expired', when: 'timeout' }],
      startId: 'first', rounds: 1, roles: [], providerId: provider.id, model: provider.defaultModel, fullAccess: false, workspaceDir: '',
    }) })
    assert.equal(response.status, 202)
    const { localCheckpoints } = await import('../server/checkpoint.ts')
    // Poll the files directly so the public checkpoint endpoint cannot schedule this timeout for us.
    for (let attempt = 0; attempt < 100; attempt++) {
      const checkpoint = await localCheckpoints.load(runId)
      if (checkpoint?.gate?.taskId === 'expired@1') {
        assert.equal(checkpoint.decisions[`${runId}:first@1`], 'timeout')
        assert.equal(checkpoint.outcomes.find((item) => item.nodeId === 'normal').summary, '分支未选中')
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail('超时分支没有启动')
  } finally {
    clearSecret(provider.id)
  }
})

test('收尾：关服务并清临时目录', async () => {
  /* fetch 会保持 keep-alive 连接，不主动断开的话进程不会退出 */
  app.closeAllConnections?.()
  await new Promise((resolve) => app.close(resolve))
  const { closeState } = await import('../server/state.ts')
  closeState()
  await rm(dataDir, { recursive: true, force: true })
  await rm(skillRoot, { recursive: true, force: true })
})
