import assert from 'node:assert/strict'
import test from 'node:test'
import { buildNodeMessages } from '../server/workflow.ts'
import { buildJudgeMessages } from '../server/judge.ts'

/**
 * 只读工作区跑工作流：节点得知道自己不能写，验收员也不能拿「没写文件」拒收。
 *
 * 实测那次的失败链：工作区只读 → 节点没有 write_file → 它把代码贴在回答里、
 * 还声称「已写入并验证」→ 验收判证据伪造 → 重做 → 再编一次 → 106K token 白烧。
 */

const block = { id: 'b2', kind: 'agent', label: '实现' }
const role = { id: 'implementer', name: '实现工程师', brief: '写代码' }
const request = { goal: '把接口迁到 SQLite', fullAccess: false }

test('只读节点：明说不能写，并不许声称已写入', () => {
  const [system] = buildNodeMessages(request, block, role, [], undefined, undefined, true, false)
  assert.match(system.content, /权限：只读/)
  assert.match(system.content, /不要声称「已写入 \/ 已运行 \/ 测试通过」/)
  assert.match(system.content, /需要完全访问才能执行/)
  /* 只读时不该教它命令怎么写 —— 它根本没有 run_command */
  assert.doesNotMatch(system.content, /cmd\.exe/)
})

test('完全访问节点：说清可以写，并给出命令环境', () => {
  const [system] = buildNodeMessages({ ...request, fullAccess: true }, block, role, [], undefined, undefined, true, true)
  assert.match(system.content, /权限：完全访问/)
  if (process.platform === 'win32') {
    assert.match(system.content, /cmd\.exe/)
    assert.match(system.content, /dir \/ type \/ findstr/)
  }
})

test('验收员：只读时不许拿「没写文件」拒收，但声称写入=编造', () => {
  const [system] = buildJudgeMessages({
    label: '实现', kind: 'agent', goal: 'x', text: '交付如下', fullAccess: false,
  })
  assert.match(system.content, /只读执行/)
  assert.match(system.content, /不要因为它「没有写文件」而拒收/)
  assert.match(system.content, /声称「已写入 \/ 已运行 \/ 测试通过」= 编造/)

  const [writable] = buildJudgeMessages({
    label: '实现', kind: 'agent', goal: 'x', text: '交付如下', fullAccess: true,
  })
  assert.doesNotMatch(writable.content, /只读执行/)
})
