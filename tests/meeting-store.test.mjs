import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 会议落盘与恢复。
 *
 * 关键约定：进程重启后，running 的会议**不能**假装还在跑 —— 模型调用已经断了。
 * waiting_input 的可以留：问题还在，用户回答后能接着开。
 */

const dir = await mkdtemp(join(tmpdir(), 'sagent-meetings-'))
process.env.SAGENT_DATA_DIR = dir

const { saveMeetingRecord, loadMeetingRecords } = await import('../server/meetingStore.ts')
const { createMeetingRegistry } = await import('../server/meeting/index.ts')

const request = {
  protocol: 1,
  meetingId: 'mtg-disk',
  workspaceId: 'ws',
  topic: '第一版做到什么程度',
  seats: [{ id: 'architect', name: '架构师' }],
  providerId: 'deepseek',
  model: 'deepseek-chat',
  workspaceDir: 'D:/__none__',
}

const record = (patch = {}) => ({
  version: 1,
  request,
  status: 'concluded',
  round: 2,
  turns: 2,
  lines: [{ id: 'a-0', roleId: 'architect', name: '架构师', round: 1, kind: 'talk', text: '先定契约。' }],
  transcript: [{ roleId: 'architect', name: '架构师', text: '先定契约。' }],
  question: null,
  result: '结论：先定契约。',
  startedAt: 1,
  endedAt: 2,
  ...patch,
})

test('落盘与读取：往返一致', async () => {
  await saveMeetingRecord(record())
  const records = await loadMeetingRecords()
  const found = records.find((item) => item.request.meetingId === 'mtg-disk')
  assert.ok(found)
  assert.equal(found.status, 'concluded')
  assert.equal(found.result, '结论：先定契约。')
  assert.equal(found.lines.length, 1)
})

test('坏文件跳过，不影响其它记录', async () => {
  await mkdir(join(dir, 'meetings'), { recursive: true })
  await writeFile(join(dir, 'meetings', 'broken.json'), '{ not json', 'utf8')
  await writeFile(join(dir, 'meetings', 'wrong-version.json'), JSON.stringify({ version: 99 }), 'utf8')
  const records = await loadMeetingRecords()
  assert.ok(records.length >= 1)
  assert.ok(records.every((item) => item.version === 1))
})

test('恢复：running 的会议标成 failed，不假装还在跑', async () => {
  await saveMeetingRecord(record({ request: { ...request, meetingId: 'mtg-running' }, status: 'running', endedAt: undefined }))
  const registry = createMeetingRegistry()
  await registry.restoreAll()

  const snapshot = registry.snapshot('mtg-running')
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.error, /服务重启/)
  /* 已发言的内容要保住 */
  assert.equal(snapshot.lines.length, 1)
})

test('恢复：waiting_input 保留问题，回答能写进转写', async () => {
  await saveMeetingRecord(record({
    request: { ...request, meetingId: 'mtg-waiting' },
    status: 'waiting_input',
    question: { id: 'q1', taskId: 'mtg-waiting', text: '先保交付还是先保扩展？', options: [{ id: 'o1', label: '保交付' }] },
    result: null,
  }))
  const registry = createMeetingRegistry()
  await registry.restoreAll()

  const waiting = registry.snapshot('mtg-waiting')
  assert.equal(waiting.status, 'waiting_input')
  assert.equal(waiting.question.text, '先保交付还是先保扩展？')

  /* pending 是空的，answer 唤不醒 —— 走 recordAnswer 写进转写，由路由重新拉起 */
  assert.equal(registry.answer('mtg-waiting', '保交付'), false)
  assert.equal(registry.recordAnswer('mtg-waiting', '保交付'), true)

  const resumed = registry.snapshot('mtg-waiting')
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.question, null)
  assert.ok(resumed.lines.some((line) => line.kind === 'answer' && line.text === '保交付'))
})

test('收尾：清临时目录', async () => {
  await rm(dir, { recursive: true, force: true })
})
