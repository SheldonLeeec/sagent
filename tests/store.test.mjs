/**
 * 存储端口断言：坏数据不能让界面起不来，内存实现要和本地实现行为一致。
 *
 * 运行：node --experimental-strip-types --test tests/*.test.mjs
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLocalStore, createMemoryStore } from '../src/runtime/store.ts'

const fakeStorage = () => {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    raw: map,
  }
}

const sample = [{ id: 'ws-1', name: 'sagent', directory: 'D:\\Apps\\sagent', fullAccess: true, conversations: [] }]

test('存了能读回来', async () => {
  const storage = fakeStorage()
  const store = createLocalStore(storage)

  await store.saveWorkspaces(sample)
  const loaded = await store.load()

  assert.deepEqual(loaded.workspaces, sample)
})

test('坏 JSON 当作没有，不抛错', async () => {
  const storage = fakeStorage()
  storage.setItem('sagent-workspaces', '{ 这不是 json')
  const store = createLocalStore(storage)

  const loaded = await store.load()
  assert.equal(loaded.workspaces, undefined)
})

test('没存过时各字段都是 undefined，由调用方兜默认值', async () => {
  const store = createLocalStore(fakeStorage())
  const loaded = await store.load()

  assert.equal(loaded.workspaces, undefined)
  assert.equal(loaded.roles, undefined)
  assert.equal(loaded.groups, undefined)
  assert.equal(loaded.roleUsage, undefined)
})

test('内存实现与本地实现同行为', async () => {
  const store = createMemoryStore()
  await store.saveRoles([{ id: 'r1', name: '实现工程师', category: '研发', description: '', model: 'deepseek-chat' }])

  const loaded = await store.load()
  assert.equal(loaded.roles?.length, 1)
  assert.equal(store.snapshot().roles?.[0].id, 'r1')
})
