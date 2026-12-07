import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateFlow } from '../shared/flow.ts'

/**
 * 结构校验：所有能在花掉第一个 token 之前发现的问题，都要在这里拦住。
 * 服务端和客户端共用同一份，所以断言就是行为契约。
 */

const block = (id, kind = 'agent', roleId = 'r') => ({ id, kind, roleId, label: id })
const edge = (from, to, loop) => ({ from, to, loop })

test('空画布：直接报错', () => {
  const result = validateFlow([], [], null)
  assert.equal(result.ok, false)
  assert.equal(result.issues[0].code, 'empty')
})

test('缺起点：报错并说明怎么设', () => {
  const result = validateFlow([block('a')], [], null)
  assert.equal(result.ok, false)
  assert.match(result.issues[0].message, /设为起点/)
})

test('正常的链：通过', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('c')],
    [edge('a', 'b'), edge('b', 'c')],
    'a',
  )
  assert.equal(result.ok, true)
  assert.equal(result.issues.filter((issue) => issue.level === 'error').length, 0)
})

test('非回环的环：拦下来并指出是哪几块', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('c')],
    [edge('a', 'b'), edge('b', 'c'), edge('c', 'b')],
    'a',
  )
  assert.equal(result.ok, false)
  const cycle = result.issues.find((issue) => issue.code === 'cycle')
  assert.ok(cycle)
  assert.match(cycle.message, /b → c → b|c → b → c/)
})

test('回环边不算环：返回上级是合法的', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('c')],
    [edge('a', 'b'), edge('b', 'c'), edge('c', 'a', true)],
    'a',
  )
  assert.equal(result.ok, true)
  assert.equal(result.issues.some((issue) => issue.code === 'cycle'), false)
})

test('回环边指向不在上游的节点：警告而不是报错', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('c')],
    [edge('a', 'b'), edge('c', 'b', true)],
    'a',
  )
  const warn = result.issues.find((issue) => issue.code === 'loop-unreachable')
  assert.ok(warn)
  assert.equal(warn.level, 'warn')
})

test('孤立节点：报错并列出名字', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('孤岛')],
    [edge('a', 'b')],
    'a',
  )
  assert.equal(result.ok, false)
  const orphan = result.issues.find((issue) => issue.code === 'orphan')
  assert.ok(orphan)
  assert.match(orphan.message, /孤岛/)
})

test('执行类积木缺角色：报错', () => {
  const result = validateFlow(
    [{ id: 'a', kind: 'agent', label: 'a' }, block('b')],
    [edge('a', 'b')],
    'a',
  )
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'no-role'))
})

test('入口类积木不需要角色', () => {
  const result = validateFlow(
    [{ id: 'in', kind: 'input', label: '需求' }, block('b')],
    [edge('in', 'b')],
    'in',
  )
  assert.equal(result.ok, true)
})

test('多入边：提醒会等齐全部上游', () => {
  const result = validateFlow(
    [block('a'), block('b'), block('c')],
    [edge('a', 'c'), edge('b', 'c')],
    'a',
  )
  /* b 没有入边也不是起点，会同时报孤立；这里只看 fan-in 提示 */
  assert.ok(result.issues.some((issue) => issue.code === 'fan-in'))
})

test('悬空连线：指向已删除的积木', () => {
  const result = validateFlow([block('a')], [edge('a', 'gone')], 'a')
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'dangling-edge'))
})
