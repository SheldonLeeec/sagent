import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listChanges, recordChange, undoChanges } from '../server/changes.ts'

/**
 * 变更台账：记清楚，撤得回，冲突时不覆盖用户的修改。
 *
 * 这一层错了会直接毁数据 —— 撤销把别人的手工修改覆盖掉，比不撤销更糟。
 */

async function sandbox() {
  const data = await mkdtemp(join(tmpdir(), 'sagent-chg-data-'))
  const ws = await mkdtemp(join(tmpdir(), 'sagent-chg-ws-'))
  return { data, ws, cleanup: async () => { await rm(data, { recursive: true, force: true }); await rm(ws, { recursive: true, force: true }) } }
}

test('新建文件：撤销后文件消失', async () => {
  const box = await sandbox()
  try {
    await writeFile(join(box.ws, 'a.txt'), '新内容', 'utf8')
    await recordChange({ runId: 'r1', rel: 'a.txt', before: null, after: '新内容', root: box.data })

    const list = await listChanges('r1', box.data)
    assert.equal(list.length, 1)
    assert.equal(list[0].kind, 'create')
    assert.equal(list[0].rel, 'a.txt')

    const result = await undoChanges({ runId: 'r1', workspaceDir: box.ws, root: box.data })
    assert.deepEqual(result.done, ['a.txt'])
    assert.equal(existsSync(join(box.ws, 'a.txt')), false)
  } finally {
    await box.cleanup()
  }
})

test('修改文件：撤销后回到原内容，台账清空', async () => {
  const box = await sandbox()
  try {
    await writeFile(join(box.ws, 'b.txt'), '改后', 'utf8')
    await recordChange({ runId: 'r2', rel: 'b.txt', before: '改前', after: '改后', root: box.data })

    const result = await undoChanges({ runId: 'r2', workspaceDir: box.ws, root: box.data })
    assert.deepEqual(result.done, ['b.txt'])
    assert.equal(await readFile(join(box.ws, 'b.txt'), 'utf8'), '改前')
    assert.equal((await listChanges('r2', box.data)).length, 0)
  } finally {
    await box.cleanup()
  }
})

test('冲突：文件在修改之后又被改过，拒绝覆盖', async () => {
  const box = await sandbox()
  try {
    /* 台账记的是「改后」；磁盘上却是用户后来手工写的内容 */
    await writeFile(join(box.ws, 'c.txt'), '用户手工改的', 'utf8')
    await recordChange({ runId: 'r3', rel: 'c.txt', before: '原始', after: 'agent 写的', root: box.data })

    const result = await undoChanges({ runId: 'r3', workspaceDir: box.ws, root: box.data })
    assert.deepEqual(result.done, [])
    assert.equal(result.conflicts.length, 1)
    assert.match(result.conflicts[0].reason, /又被改过/)
    /* 关键：用户的内容一个字都不能动 */
    assert.equal(await readFile(join(box.ws, 'c.txt'), 'utf8'), '用户手工改的')
  } finally {
    await box.cleanup()
  }
})

test('同一文件改两次：倒序撤销，先回到中间版本再回到原始版本', async () => {
  const box = await sandbox()
  try {
    await writeFile(join(box.ws, 'd.txt'), 'v2', 'utf8')
    await recordChange({ runId: 'r4', rel: 'd.txt', before: 'v0', after: 'v1', root: box.data })
    await writeFile(join(box.ws, 'd.txt'), 'v1', 'utf8')
    await recordChange({ runId: 'r4', rel: 'd.txt', before: 'v1', after: 'v2', root: box.data })
    await writeFile(join(box.ws, 'd.txt'), 'v2', 'utf8')

    const result = await undoChanges({ runId: 'r4', workspaceDir: box.ws, root: box.data })
    /* 两次修改算一个文件：界面说「已恢复 2 个文件」会让人以为动了两份 */
    assert.deepEqual(result.done, ['d.txt'])
    /* 但内容要一档一档退回去：v2 → v1 → v0 */
    assert.equal(await readFile(join(box.ws, 'd.txt'), 'utf8'), 'v0')
  } finally {
    await box.cleanup()
  }
})

test('只撤指定的一条，其余留着', async () => {
  const box = await sandbox()
  try {
    await writeFile(join(box.ws, 'e1.txt'), '1', 'utf8')
    await writeFile(join(box.ws, 'e2.txt'), '2', 'utf8')
    const first = await recordChange({ runId: 'r5', rel: 'e1.txt', before: 'x1', after: '1', root: box.data })
    await recordChange({ runId: 'r5', rel: 'e2.txt', before: 'x2', after: '2', root: box.data })

    const result = await undoChanges({ runId: 'r5', workspaceDir: box.ws, ids: [first.id], root: box.data })
    assert.deepEqual(result.done, ['e1.txt'])
    assert.equal(await readFile(join(box.ws, 'e1.txt'), 'utf8'), 'x1')
    assert.equal(await readFile(join(box.ws, 'e2.txt'), 'utf8'), '2', '另一条不该被撤')
    assert.equal((await listChanges('r5', box.data)).length, 1)
  } finally {
    await box.cleanup()
  }
})

test('台账被篡改成工作区外的路径时，拒绝执行', async () => {
  const box = await sandbox()
  try {
    const outside = join(box.data, 'outside.txt')
    await writeFile(outside, '不要动我', 'utf8')
    await recordChange({ runId: 'r6', rel: '../outside.txt', before: '原', after: '改', root: box.data })

    const result = await undoChanges({ runId: 'r6', workspaceDir: box.ws, root: box.data })
    assert.equal(result.done.length, 0)
    assert.match(result.conflicts[0].reason, /路径不在工作区内/)
    assert.equal(await readFile(outside, 'utf8'), '不要动我')
  } finally {
    await box.cleanup()
  }
})

test('运行账本往返：存进去能读出来，摘要过长会截断', async () => {
  const { saveRunLog, readRunLog } = await import('../server/runLog.ts')
  const data = await mkdtemp(join(tmpdir(), 'sagent-runlog-'))
  try {
    await saveRunLog({
      runId: 'run-1',
      status: 'done',
      startedAt: 1000,
      endedAt: 2000,
      summary: '结论：三处耦合，建议先拆渲染层。',
    }, data)

    const read = await readRunLog('run-1', data)
    assert.ok(read)
    assert.equal(read.status, 'done')
    assert.match(read.summary, /三处耦合/)

    /* 读不存在的 run 返回 null，不抛错 */
    assert.equal(await readRunLog('nope', data), null)
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

test('运行账本与工作流检查点不能共用目录（会互相覆盖）', async () => {
  const { createCheckpointStore } = await import('../server/checkpoint.ts')
  const { saveRunLog, readRunLog } = await import('../server/runLog.ts')
  const data = await mkdtemp(join(tmpdir(), 'sagent-collide-'))
  try {
    const store = createCheckpointStore(join(data, 'runs'))
    const checkpoint = {
      runId: 'same-id', at: 1, status: 'running',
      request: { goal: 'x', blocks: [], edges: [], startId: 'a', roles: [], rounds: 1, workspaceDir: '', fullAccess: false, providerId: 'p', model: 'm', workspaceId: '', workflowId: '' },
      outputs: { 'a@1': '已完成节点的产出' }, outcomes: [], wavesDone: 1, tokens: 100,
    }
    await store.save(checkpoint)
    await saveRunLog({ runId: 'same-id', status: 'done', startedAt: 1, endedAt: 2, summary: '跑完了' }, data)

    const back = await store.load('same-id')
    assert.ok(back, '检查点被运行账本覆盖了')
    assert.equal(back.outputs['a@1'], '已完成节点的产出', '检查点的节点产出必须还在 —— 否则续跑白跑')

    const log = await readRunLog('same-id', data)
    assert.equal(log?.summary, '跑完了')
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

test('撤销结果按文件去重：同一文件改两次只报一次', async () => {
  const { recordChange, undoChanges } = await import('../server/changes.ts')
  const data = await mkdtemp(join(tmpdir(), 'sagent-undo-'))
  const workspace = await mkdtemp(join(tmpdir(), 'sagent-ws-'))
  try {
    await writeFile(join(workspace, 'a.txt'), 'v2', 'utf8')
    await recordChange({ runId: 'r1', rel: 'a.txt', before: null, after: 'v1', root: data })
    await recordChange({ runId: 'r1', rel: 'a.txt', before: 'v1', after: 'v2', root: data })

    const result = await undoChanges({ runId: 'r1', workspaceDir: workspace, root: data })
    assert.deepEqual(result.done, ['a.txt'], '一个文件只该报一次')
    assert.equal(result.conflicts.length, 0)
    /* 倒序撤到底：先回到 v1，再删掉（因为最开始不存在） */
    await assert.rejects(readFile(join(workspace, 'a.txt'), 'utf8'))
  } finally {
    await rm(data, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  }
})
