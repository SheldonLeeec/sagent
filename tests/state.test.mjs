import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 对话落盘：工作区/对话的读写、删工作区时级联删对话。
 * 用临时 SAGENT_DATA_DIR 隔离，不碰真实的 .data。
 */

const dir = await mkdtemp(join(tmpdir(), 'sagent-state-'))
process.env.SAGENT_DATA_DIR = dir
const state = await import('../server/state.ts')

test.after(async () => {
  state.closeState()
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

test('工作区与对话：写进去、按顺序读出来', () => {
  state.saveWorkspaces([
    { id: 'w1', name: '写作', directory: 'D:/a', fullAccess: false },
    { id: 'w2', name: '代码', directory: 'D:/b', fullAccess: true },
  ])
  state.saveConversation('c1', 'w1', { id: 'c1', title: '第一篇', role: 'implementer', entries: [{ text: '你好' }] })
  state.saveConversation('c2', 'w2', { id: 'c2', title: '第二篇', role: 'implementer', entries: [] })

  const loaded = state.loadState()
  assert.deepEqual(loaded.workspaces.map((item) => item.id), ['w1', 'w2'])
  assert.equal(loaded.workspaces[0].conversations.length, 1)
  assert.equal(loaded.workspaces[0].conversations[0].title, '第一篇')
  assert.equal(loaded.workspaces[1].conversations[0].id, 'c2')
})

test('删掉工作区：它的对话一起删，不留孤儿', () => {
  state.saveWorkspaces([{ id: 'w1', name: '写作', directory: 'D:/a' }])
  const loaded = state.loadState()
  assert.deepEqual(loaded.workspaces.map((item) => item.id), ['w1'])
  assert.equal(loaded.workspaces[0].conversations.length, 1, 'w1 的对话要留着')
  assert.equal(loaded.workspaces.flatMap((item) => item.conversations).some((chat) => chat.id === 'c2'), false)
})

test('删对话：只删这一条', () => {
  state.deleteConversation('c1')
  const loaded = state.loadState()
  assert.equal(loaded.workspaces[0].conversations.length, 0)
})
