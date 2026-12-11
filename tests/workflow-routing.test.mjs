import test from 'node:test'
import assert from 'node:assert/strict'
import { workflowRouteAdvisory } from '../shared/workflowRouting.ts'
import { draftWorkflowRoles } from '../server/workflowRoles.ts'
import { createSessionTrigger } from '../server/sessionTrigger.ts'

test('一轮只发一张提议卡，明确模式不允许被替换', () => {
  const explicit = createSessionTrigger('帮我搭建工作流，实现后需要审核')
  assert.equal(explicit.accept('meeting'), false)
  assert.equal(explicit.accept('workflow'), true)
  assert.equal(explicit.accept('workflow'), false)
  assert.equal(createSessionTrigger('直接回答这行代码').accept('meeting'), false)
  assert.match(createSessionTrigger('分成两支并行调研，最后审批交付').hint, /独立分工/)
})

test('路由样本：显式选择优先，模糊需求与一般工程任务由对话判断', () => {
  const tasks = [
    ['只解释这行代码', 'chat'],
    ['不用开会，直接做这项修复', 'chat'],
    ['先开会比较两种架构', 'meeting'],
    ['帮我搭建工作流，实现后需要审核', 'workflow'],
    ['给新功能选一个架构，我还没决定目标', 'decide'],
    ['实现一条固定的测试和交付流程', 'decide'],
    ['拆成两个独立调研对象，最后汇总', 'decide'],
    ['部署前需要人工审批', 'decide'],
  ]
  for (const [goal, route] of tasks) assert.equal(workflowRouteAdvisory(goal), route, goal)
})

test('会议和工作流补角共用已确认的角色清单，自动提示词不得增加角色', async () => {
  const base = {
    topic: '核对迁移前后的兼容性', gaps: [{ group: '迁移复核员', why: '需要单独核对旧数据' }],
    provider: { baseUrl: 'https://example.com' }, apiKey: 'unused', model: 'mock',
    signal: new AbortController().signal,
  }
  for (const kind of ['meeting', 'workflow']) {
    const result = await draftWorkflowRoles({
      ...base, kind, client: { async *stream(request) {
        assert.match(request.messages[1].content, new RegExp(kind))
        yield { type: 'text', text: '[{"prompt":"读取会前资料，并提交逐条证据。"}]' }
      } },
    })
    assert.equal(result[0].name, '迁移复核员')
    assert.match(result[0].prompt, /逐条证据/)
    assert.match(result[0].scope, /沿用本次已授权的权限/)
  }
  await assert.rejects(draftWorkflowRoles({ ...base, kind: 'workflow', client: { async *stream() {
    yield { type: 'text', text: '[{"prompt":"第一位"},{"prompt":"未经同意的第二位"}]' }
  } } }), /生成不完整/)
})

test('角色提示词：数组直接是字符串也认，条数对不上先纠正一次再判失败', async () => {
  const base = {
    topic: '给摇卦加视觉重做', gaps: [{ group: '视觉', why: '花名册无专职视觉角色' }],
    provider: { baseUrl: 'https://example.com' }, apiKey: 'unused', model: 'mock',
    signal: new AbortController().signal,
  }
  /* 模型把「每项只有 prompt 字符串」理解成数组里就是字符串 —— 这是真实发生过的形状 */
  const asStrings = await draftWorkflowRoles({ ...base, kind: 'workflow', client: { async *stream() {
    yield { type: 'text', text: '\n["负责配色与动效，交付改前改后截图。"]' }
  } } })
  assert.equal(asStrings[0].name, '视觉')
  assert.match(asStrings[0].prompt, /配色/)

  /* 第一次多给一条，纠正后收敛到正确条数：应当成功，而不是直接报失败 */
  let attempt = 0
  const retried = await draftWorkflowRoles({ ...base, kind: 'workflow', client: { async *stream(request) {
    attempt += 1
    if (attempt === 1) yield { type: 'text', text: '["实现一条","配套检查一条"]' }
    else {
      assert.match(request.messages.at(-1).content, /需要正好 1 条/)
      yield { type: 'text', text: '["实现并在同一条里写清配套检查"]' }
    }
  } } })
  assert.equal(retried.length, 1)
  assert.match(retried[0].prompt, /配套检查/)
})
