import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildJudgeMessages, criteriaFor, parseVerdict } from '../server/judge.ts'

const text = '## 实现方案\n把 runStore 的 checkpoints 抽成独立文件，重启时按 runId 读取。风险：并发写要加锁。'

test('有真实依据才通过', () => {
  const raw = JSON.stringify({ accepted: true, reason: '有具体改动点与风险', evidence: ['把 runStore 的 checkpoints 抽成独立文件'] })
  const verdict = parseVerdict(raw, text)
  assert.equal(verdict.accepted, true)
  assert.equal(verdict.evidence.length, 1)
})

test('声称通过但没给依据 → 不算通过', () => {
  const raw = JSON.stringify({ accepted: true, reason: '看起来不错', evidence: [] })
  const verdict = parseVerdict(raw, text)
  assert.equal(verdict.accepted, false)
  assert.match(verdict.reason, /没有给出可核对的依据|没给出/)
})

test('证据不在产出里 → 视为验收员编的，不算通过', () => {
  const raw = JSON.stringify({ accepted: true, reason: 'ok', evidence: ['我加了三层缓存'] })
  const verdict = parseVerdict(raw, text)
  assert.equal(verdict.accepted, false)
})

test('围栏与前后解释都能容错', () => {
  const raw = '好的，结论如下：\n```json\n{"accepted":false,"reason":"只有框架","evidence":[],"missing":"缺具体实现"}\n```\n以上。'
  const verdict = parseVerdict(raw, text)
  assert.equal(verdict.accepted, false)
  assert.match(verdict.missing, /具体实现/)
})

test('非 JSON 输入不抛错，按未通过处理', () => {
  const verdict = parseVerdict('我觉得挺好的', text)
  assert.equal(verdict.accepted, false)
  assert.ok(verdict.missing)
})

test('验收标准按节点类型切换', () => {
  assert.match(criteriaFor('review'), /至少指出一个具体问题/)
  assert.match(criteriaFor('output'), /可直接交付/)
  assert.match(criteriaFor('input'), /拆成本步要处理的要点/)
})

test('验收提示里带产出原文与标记，便于模型引用', () => {
  const messages = buildJudgeMessages({ label: '实现方案', kind: 'agent', goal: '加断点续跑', text })
  assert.match(messages[0].content, /验收员/)
  assert.match(messages[0].content, /evidence/)
  assert.match(messages[1].content, /把 runStore 的 checkpoints/)
})

test('有工具记录时，验收提示里要出现「事实来源」与逐条记录', () => {
  const messages = buildJudgeMessages({
    label: '实现',
    kind: 'agent',
    goal: '把合并逻辑写出来',
    text: '测试通过，全部绿灯。',
    evidence: [
      { name: 'run_command', ok: false, summary: 'npm test' },
      { name: 'write_file', ok: true, summary: 'write_file src/merge.ts' },
    ],
  })
  const joined = messages.map((message) => message.content).join('\n')
  assert.match(joined, /事实来源/)
  assert.match(joined, /npm test — 失败/)
  assert.match(joined, /write_file src\/merge\.ts — 成功/)
  /* 关键：要明确告诉验收员「声称测试通过但记录失败」该判什么 */
  assert.match(joined, /测试通过/)
})

test('没有工具记录时不加这段，避免凭空要求证据', () => {
  const messages = buildJudgeMessages({
    label: '输入', kind: 'input', goal: '拆要点', text: '要点一：先定冲突语义。',
  })
  const joined = messages.map((message) => message.content).join('\n')
  assert.ok(!joined.includes('事实来源'))
})
