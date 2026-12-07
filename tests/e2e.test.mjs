/**
 * E2E：真模型闭环。默认跳过。
 *
 * 打开方式（Git Bash）：SAGENT_E2E=1 npm test
 * 它会花真钱、依赖网络，所以不进默认门禁；断言只看结构，不看具体措辞。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRunRegistry } from '../server/runs.ts'
import { executeRun } from '../server/execute.ts'

const enabled = process.env.SAGENT_E2E === '1'

const loadKey = async () => {
  try {
    const raw = await readFile(join(process.cwd(), '.data', 'config.json'), 'utf8')
    const config = JSON.parse(raw)
    return config?.secrets?.deepseek?.key
  } catch {
    return undefined
  }
}

test('真实模型：一次问答能跑完并给出非空结论', { skip: !enabled && '未设置 SAGENT_E2E=1' }, async () => {
  const apiKey = await loadKey()
  assert.ok(apiKey, '需要在 .data/config.json 里配置 deepseek 密钥')

  const registry = createRunRegistry()
  const events = []
  registry.create('e2e')
  registry.subscribe('e2e', 0, (frame) => events.push(frame.event))

  const startedAt = Date.now()
  await executeRun(
    registry,
    'e2e',
    {
      protocol: 1,
      runId: 'e2e',
      threadId: 't',
      workspaceId: 'w',
      conversationId: 'c',
      roleId: 'implementer',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      goal: '只回复两个字：收到',
      workspaceDir: process.cwd(),
      fullAccess: false,
      history: [],
    },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' },
    apiKey,
  )

  const snapshot = registry.snapshot('e2e')
  assert.equal(snapshot.status, 'done')
  assert.equal(snapshot.outcome.type, 'success')
  assert.ok(events.some((event) => event.type === 'text.delta'), '应有流式增量')
  assert.ok(snapshot.outcome.result.summary.length > 0, '结论不能为空')
  assert.ok(Date.now() - startedAt < 60_000, '单轮问答不应超过 60s')
})
