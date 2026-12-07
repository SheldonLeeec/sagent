import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalMemory } from '../server/memory.ts'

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
