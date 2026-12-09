import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'

/** 危险命令的确认闸门：允许才跑，没人确认按拒绝 */

const provider = { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }

test('注册表：审批事件能发出去，允许后 resolve 为真', async () => {
  const registry = createRunRegistry()
  registry.create('r1')
  const seen = []
  registry.subscribe('r1', 0, (frame) => seen.push(frame.event))

  const pending = registry.requestApproval('r1', { command: 'rm -rf /', reason: '递归删除根目录' })
  const event = seen.find((item) => item.type === 'approval.requested')
  assert.ok(event)
  assert.equal(event.command, 'rm -rf /')

  assert.equal(registry.resolveApproval(event.approvalId, true), true)
  assert.equal(await pending, true)
  /* 一次性：再点一次不生效 */
  assert.equal(registry.resolveApproval(event.approvalId, true), false)
})

test('注册表：超时按拒绝处理', async () => {
  const registry = createRunRegistry()
  registry.create('r2')
  const allow = await registry.requestApproval('r2', { command: 'x', reason: 'y', timeoutMs: 40 })
  assert.equal(allow, false)
})

test('危险命令没人确认：不执行，并说清原因', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-approval-'))
  const previous = process.env.SAGENT_APPROVAL_TIMEOUT_MS
  process.env.SAGENT_APPROVAL_TIMEOUT_MS = '50'
  try {
    const registry = createRunRegistry()
    registry.create('r3')
    const events = []
    registry.subscribe('r3', 0, (frame) => events.push(frame.event))

    let step = 0
    const client = {
      async *stream() {
        step += 1
        if (step === 1) {
          yield { type: 'tool_call', index: 0, id: 'c1', name: 'run_command', argsDelta: JSON.stringify({ command: 'rm -rf /' }) }
          yield { type: 'done', reason: 'tool_calls' }
          return
        }
        yield { type: 'text', text: '那我换一种做法。' }
        yield { type: 'done', reason: 'stop' }
      },
    }

    await executeRun(registry, 'r3', {
      protocol: 1, runId: 'r3', threadId: 't', workspaceId: 'w', conversationId: 'c',
      roleId: 'implementer', providerId: 'deepseek', model: 'deepseek-chat',
      goal: '清理目录', workspaceDir: root, fullAccess: true, history: [],
    }, provider, 'sk-test', client, { digest: async () => '', append: async (entry) => entry })

    const result = events.find((item) => item.type === 'tool.result')
    assert.equal(result.ok, false)
    assert.match(JSON.stringify(result), /没有执行/)
    assert.ok(events.some((item) => item.type === 'approval.requested'))
  } finally {
    if (previous === undefined) delete process.env.SAGENT_APPROVAL_TIMEOUT_MS
    else process.env.SAGENT_APPROVAL_TIMEOUT_MS = previous
    await rm(root, { recursive: true, force: true })
  }
})
