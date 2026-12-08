import assert from 'node:assert/strict'
import test from 'node:test'
import { parseWorkflowPlan } from '../server/workflowPlan.ts'

/** 按目标拆画布：结构不对就退回，不能把跑不动的图交给用户 */

const roles = [{ id: 'architect' }, { id: 'implementer' }, { id: 'reviewer' }]

const valid = {
  goal: '闲鱼助手',
  blocks: [
    { id: 'b1', kind: 'input', label: '需求' },
    { id: 'b2', kind: 'agent', roleId: 'architect', label: '定契约' },
    { id: 'b3', kind: 'agent', roleId: 'implementer', label: '写采集器' },
    { id: 'b4', kind: 'review', roleId: 'reviewer', label: '验跑通' },
    { id: 'b5', kind: 'output', label: '交付' },
  ],
  edges: [
    { from: 'b1', to: 'b2' }, { from: 'b2', to: 'b3' },
    { from: 'b3', to: 'b4' }, { from: 'b4', to: 'b5' },
  ],
  startId: 'b1',
}

test('合法拆分：保留 5 个节点与顺序', () => {
  const plan = parseWorkflowPlan(JSON.stringify(valid), roles)
  assert.ok(plan)
  assert.equal(plan.blocks.length, 5)
  assert.equal(plan.startId, 'b1')
})

test('编造角色：退回', () => {
  const bad = { ...valid, blocks: valid.blocks.map((block) => block.roleId === 'implementer' ? { ...block, roleId: 'ghost' } : block) }
  assert.equal(parseWorkflowPlan(JSON.stringify(bad), roles), null)
})

test('缺交付节点 / 有环：退回', () => {
  assert.equal(parseWorkflowPlan(JSON.stringify({ ...valid, blocks: valid.blocks.filter((b) => b.kind !== 'output') }), roles), null)
  assert.equal(parseWorkflowPlan(JSON.stringify({
    ...valid,
    edges: [...valid.edges, { from: 'b5', to: 'b2' }],
  }), roles), null)
})

test('围栏里也能解析', () => {
  assert.ok(parseWorkflowPlan('```json\n' + JSON.stringify(valid) + '\n```', roles))
})
