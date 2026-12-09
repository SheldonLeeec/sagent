/**
 * 记忆写入策略：去重、改口、覆盖。
 *
 * 这里断言的重点不是「能覆盖」，而是「不乱覆盖」——
 * 两条并存的事实长得很像（「用 pnpm」和「不要用 npm」），自动顶掉一条比漏掉难查得多。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalMemory } from '../server/memory.ts'
import { looksLikeCorrection, rememberFact, similarity } from '../server/memoryPolicy.ts'

const temp = () => mkdtemp(join(tmpdir(), 'sagent-policy-'))

test('相似度：改口高，并列的两条事实低', () => {
  assert.ok(similarity('项目用 pnpm 管理依赖', '项目改用 npm 管理依赖') >= 0.4)
  assert.ok(similarity('数据库是 Postgres', '数据库连接池大小 20') < 0.4)
})

test('改口标记：只有明确的「改成/改用/不再」才算', () => {
  assert.equal(looksLikeCorrection('项目改用 npm 管理依赖'), true)
  assert.equal(looksLikeCorrection('以后不再用 yarn'), true)
  assert.equal(looksLikeCorrection('项目用 pnpm 管理依赖'), false)
  assert.equal(looksLikeCorrection('不要用 npm 装依赖'), false)
})

test('说「改用」时旧说法失效，注入里只剩新的', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await rememberFact(memory, { kind: 'project', workspaceId: 'ws', text: '项目用 pnpm 管理依赖' })
    const second = await rememberFact(memory, { kind: 'project', workspaceId: 'ws', text: '项目改用 npm 管理依赖' })

    assert.ok(second.superseded, '应该顶掉旧的那条')
    assert.match(second.superseded.text, /pnpm/)

    const digest = await memory.digest('ws', 3000)
    assert.equal(digest.includes('pnpm'), false, '旧结论不能再进提示词')
    assert.match(digest, /npm/)
    assert.equal((await memory.list('project', 'ws')).length, 2, '旧的只是失效，不是删除')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不是改口就不覆盖：两条并存的事实都保留', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await rememberFact(memory, { kind: 'project', workspaceId: 'ws', text: '项目用 pnpm 管理依赖' })
    const second = await rememberFact(memory, { kind: 'project', workspaceId: 'ws', text: '不要用 npm 装依赖' })
    assert.equal(second.superseded, undefined)

    const digest = await memory.digest('ws', 3000)
    assert.match(digest, /pnpm/)
    assert.match(digest, /npm/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('重复说同一句：不新增，也不顶掉任何东西', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    const first = await rememberFact(memory, { kind: 'profile', text: '以后都用 pnpm' })
    const again = await rememberFact(memory, { kind: 'profile', text: '以后都用 pnpm' })
    assert.equal(again.entry.id, first.entry.id)
    assert.equal(again.superseded, undefined)
    assert.equal((await memory.list('profile')).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('日志不参与覆盖：daily 是流水账，不判新旧', async () => {
  const dir = await temp()
  try {
    const memory = createLocalMemory(dir)
    await rememberFact(memory, { kind: 'daily', workspaceId: 'ws', day: '2026-12-08', text: '今天改了 A' })
    const second = await rememberFact(memory, { kind: 'daily', workspaceId: 'ws', day: '2026-12-09', text: '今天改成改 B' })
    assert.equal(second.superseded, undefined)
    assert.equal((await memory.list('daily', 'ws')).length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
