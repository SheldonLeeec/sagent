import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalMemory, extractRemember } from '../server/memory.ts'

/** 记忆端口：读写往返、按类型/工作区隔离、预算裁剪、坏文件不炸 */
const temp = () => mkdtemp(join(tmpdir(), 'sagent-mem-'))

test('追加与读取：三类记忆各自可读', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await memory.append({ kind: 'profile', text: '中文交流，喜欢先结论' })
    await memory.append({ kind: 'project', workspaceId: 'ws-a', text: '事件流是唯一真相' })
    await memory.append({ kind: 'daily', workspaceId: 'ws-a', day: '2026-12-07', text: '做了身份块' })

    assert.equal((await memory.list('profile')).length, 1)
    assert.equal((await memory.list('project', 'ws-a')).length, 1)
    /* 别的看不到 ws-a 的项目记忆 */
    assert.equal((await memory.list('project', 'ws-b')).length, 0)
    /* 画像跨工作区可见 */
    assert.equal((await memory.list(undefined, 'ws-b')).filter((e) => e.kind === 'profile').length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('摘要按优先级裁：预算紧时保画像，先丢日志', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await memory.append({ kind: 'profile', text: '用户是学生，节奏紧' })
    await memory.append({ kind: 'project', workspaceId: 'ws', text: '项目叫 Sagent' })
    await memory.append({ kind: 'daily', workspaceId: 'ws', day: '2026-12-07', text: '今天做了身份块与角色保真，还改了渲染' })

    const tight = await memory.digest('ws', 40)
    assert.match(tight, /学生/)
    assert.equal(tight.includes('今天做了身份块'), false)

    const wide = await memory.digest('ws', 2000)
    assert.match(wide, /Sagent/)
    assert.match(wide, /身份块/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('忘记与清空', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    const entry = await memory.append({ kind: 'project', workspaceId: 'ws', text: '可删' })
    assert.equal(await memory.forget(entry.id), true)
    assert.equal(await memory.forget(entry.id), false)
    assert.equal((await memory.list()).length, 0)

    await memory.append({ kind: 'daily', workspaceId: 'ws', day: '2026-12-07', text: 'a' })
    await memory.append({ kind: 'daily', workspaceId: 'ws', day: '2026-12-07', text: 'b' })
    assert.equal(await memory.clear('daily', 'ws'), 2)
    assert.equal((await memory.list()).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('坏文件当作空，不抛错', async () => {
  const dir = await temp()
  try {
    await writeFile(join(dir, 'memory.json'), '{ 不是 json', 'utf8')
    const memory = createLocalMemory(dir)
    assert.deepEqual(await memory.list(), [])
    await memory.append({ kind: 'profile', text: '还能继续写' })
    assert.equal((await memory.list()).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ---------- B1：显式记住 ---------- */

test('认出「记住：…」：冒号或逗号都行，否定说法不算', () => {
  assert.equal(extractRemember('记住：以后都用 pnpm'), '以后都用 pnpm')
  assert.equal(extractRemember('请记住，我不喜欢 emoji。'), '我不喜欢 emoji')
  assert.equal(extractRemember('帮我记一下：这个项目用 npm'), '这个项目用 npm')
  assert.equal(extractRemember('不要记住：这条'), null, '「不要记住」不是指令')
  assert.equal(extractRemember('记住我昨天说的'), null, '没有冒号/逗号不算显式指令')
  assert.equal(extractRemember('先看看这个目录'), null)
})

test('改一条：只动正文，归属与时间不变', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    const entry = await memory.append({ kind: 'profile', text: '旧说法' })
    const updated = await memory.update(entry.id, '  新说法  ')
    assert.equal(updated.text, '新说法')
    assert.equal(updated.kind, 'profile')
    assert.equal(updated.at, entry.at)
    assert.equal((await memory.list('profile'))[0].text, '新说法')

    assert.equal(await memory.update('m-nope', 'x'), null)
    assert.equal(await memory.update(entry.id, '   '), null, '空内容不写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ---------- B4：注入优先级 ---------- */

test('注入顺序：画像永远在项目之前，项目在日志之前', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await memory.append({ kind: 'daily', workspaceId: 'ws', day: '2026-12-07', text: '今天写了记忆' })
    await memory.append({ kind: 'project', workspaceId: 'ws', text: '项目叫 Sagent' })
    await memory.append({ kind: 'profile', text: '用中文' })

    const digest = await memory.digest('ws', 3000)
    assert.ok(digest.indexOf('用中文') < digest.indexOf('项目叫 Sagent'))
    assert.ok(digest.indexOf('项目叫 Sagent') < digest.indexOf('今天写了记忆'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('预算紧时先丢日志，再丢旧偏好：新的那条要留住', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await memory.append({ kind: 'profile', text: '旧偏好甲', at: 1000 })
    await memory.append({ kind: 'profile', text: '新偏好乙', at: 2000 })
    await memory.append({ kind: 'project', workspaceId: 'ws', text: '项目事实丙' })
    await memory.append({ kind: 'daily', workspaceId: 'ws', day: '2026-12-07', text: '日志丁' })

    const tight = await memory.digest('ws', 20)
    assert.match(tight, /新偏好乙/, '预算只够一条时要留最近的')
    assert.equal(tight.includes('旧偏好甲'), false)
    assert.equal(tight.includes('日志丁'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('预算只够标题：给第一条的截断版，不能只回一个标题或空串', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await memory.append({ kind: 'profile', text: '用中文交流，回复要短' })
    const digest = await memory.digest('ws', 20)
    assert.match(digest, /用中文/)
    assert.equal(digest.includes('用户偏好（长期）'), false, '只留标题等于什么都没说')
    assert.ok(digest.length <= 20)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ---------- C1：失效与恢复 ---------- */

test('标为失效后不再注入，但记录还在；恢复后又能注入', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    const entry = await memory.append({ kind: 'project', workspaceId: 'ws', text: '数据库用 MySQL' })

    const dead = await memory.invalidate(entry.id)
    assert.ok(dead.validTo)
    assert.equal((await memory.digest('ws', 3000)).includes('MySQL'), false, '失效的不该注入')
    assert.equal((await memory.list('project', 'ws')).length, 1, '失效不等于删除')

    await memory.restore(entry.id)
    assert.match(await memory.digest('ws', 3000), /MySQL/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ---------- D1：按需检索 ---------- */

test('项目事实多时按这一轮的目标挑相关的，而不是全塞', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    /* 20 条无关事实都比相关那条新：只按新旧排就会把它挤掉 */
    for (let i = 0; i < 20; i += 1) {
      await memory.append({ kind: 'project', workspaceId: 'ws', text: `无关事实 ${i}：界面颜色是灰的`, at: 1000 + i })
    }
    await memory.append({ kind: 'project', workspaceId: 'ws', text: '部署方案用 docker compose', at: 900 })

    const digest = await memory.digest('ws', 3000, '这次要改部署方案')
    assert.match(digest, /docker compose/)
    const items = digest.split('\n').filter((line) => line.startsWith('- '))
    assert.ok(items.length <= 10, `项目事实最多 10 条，实际 ${items.length}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('200 条记忆也不超预算', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    for (let i = 0; i < 200; i += 1) {
      await memory.append({ kind: 'project', workspaceId: 'ws', text: `事实 ${i}：${'细节'.repeat(30)}`, at: 1000 + i })
    }
    const digest = await memory.digest('ws', 3000, '')
    assert.ok(digest.length <= 3000, `注入长度 ${digest.length}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
