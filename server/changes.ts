/**
 * 文件变更台账：每次写入前后都记一笔，让「改错了」有退路。
 *
 * 为什么先做记录而不是先做预览：没有版本信息，预览没有对照物、撤销也没有依据。
 * 记录是这两件事共同的地基。
 *
 * 三条约束：
 * 1. 只记内容变更（write_file / edit_file），目录创建不记 —— 撤销一个空目录意义不大。
 * 2. 撤销前核 hash：文件在中途被手工改过就判冲突，宁可拒绝也不覆盖用户的修改。
 * 3. 台账按 run 分文件，一次 run 一个 JSON；条数少，读写整份足够。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { dataRoot } from './config.ts'

export type FileChangeRecord = {
  id: string
  runId: string
  at: number
  /** 相对工作区，展示与撤销都用它，避免把绝对路径写进界面 */
  rel: string
  kind: 'create' | 'update'
  before: string | null
  after: string
  beforeHash: string
  afterHash: string
}

const hashOf = (text: string | null) =>
  text === null ? '' : createHash('sha1').update(text).digest('hex').slice(0, 16)

const ledgerDir = (root: string) => join(root, 'changes')
const ledgerFile = (root: string, runId: string) =>
  join(ledgerDir(root), `${runId.replace(/[^\w.-]/g, '_')}.json`)

async function readLedger(runId: string, root = dataRoot): Promise<FileChangeRecord[]> {
  try {
    const raw = await readFile(ledgerFile(root, runId), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as FileChangeRecord[] : []
  } catch {
    return []
  }
}

async function writeLedger(runId: string, records: FileChangeRecord[], root = dataRoot): Promise<void> {
  const dir = ledgerDir(root)
  await mkdir(dir, { recursive: true }).catch(() => {})
  await writeFile(ledgerFile(root, runId), JSON.stringify(records, null, 1), 'utf8')
}

/** 记一笔。失败不影响写入本身 —— 台账是附加能力，不该让主流程挂掉 */
export async function recordChange(input: {
  runId: string
  rel: string
  before: string | null
  after: string
  root?: string
}): Promise<FileChangeRecord | null> {
  try {
    const root = input.root ?? dataRoot
    const records = await readLedger(input.runId, root)
    const record: FileChangeRecord = {
      id: `ch-${Date.now().toString(36)}-${records.length}`,
      runId: input.runId,
      at: Date.now(),
      rel: input.rel,
      kind: input.before === null ? 'create' : 'update',
      before: input.before,
      after: input.after,
      beforeHash: hashOf(input.before),
      afterHash: hashOf(input.after),
    }
    records.push(record)
    await writeLedger(input.runId, records, root)
    return record
  } catch {
    return null
  }
}

/** 列表：不含全文，只给摘要。正文可能有几百 KB，不该整份推给界面 */
export async function listChanges(runId: string, root = dataRoot): Promise<{
  id: string
  rel: string
  kind: 'create' | 'update'
  at: number
  beforeBytes: number
  afterBytes: number
}[]> {
  const records = await readLedger(runId, root)
  return records.map((record) => ({
    id: record.id,
    rel: record.rel,
    kind: record.kind,
    at: record.at,
    beforeBytes: record.before ? Buffer.byteLength(record.before) : 0,
    afterBytes: Buffer.byteLength(record.after),
  }))
}

/**
 * 带正文的变更明细，给界面的 diff 视图用。
 *
 * 为什么不让前端拉全文自己比：台账本来就是「改之前」的唯一副本，
 * 从磁盘读当前文件再比会把「用户后来手工改的」也算进去，diff 就失真了。
 *
 * 单条上限 240KB：再大的文件在前端算 diff 也没人看，直接标 truncated。
 */
export const MAX_DIFF_BYTES = 240 * 1024

export async function listChangeDetails(runId: string, root = dataRoot): Promise<{
  id: string
  rel: string
  kind: 'create' | 'update'
  at: number
  before: string
  after: string
  truncated: boolean
}[]> {
  const records = await readLedger(runId, root)
  return records.map((record) => {
    const before = record.before ?? ''
    const over = Buffer.byteLength(before) > MAX_DIFF_BYTES || Buffer.byteLength(record.after) > MAX_DIFF_BYTES
    return {
      id: record.id,
      rel: record.rel,
      kind: record.kind,
      at: record.at,
      before: over ? before.slice(0, MAX_DIFF_BYTES) : before,
      after: over ? record.after.slice(0, MAX_DIFF_BYTES) : record.after,
      truncated: over,
    }
  })
}

export type UndoResult = {
  done: string[]
  conflicts: { rel: string; reason: string }[]
}

/**
 * 撤销。
 *
 * 倒序处理：同一个文件被改了两次，要先撤后一次、再撤前一次，
 * 正序撤会把中间版本写回去。
 *
 * 每条都核 hash：当前内容不等于「改完之后」的内容，说明用户手工动过，
 * 这时候**不能覆盖** —— 宁可报冲突让人自己看。
 */
export async function undoChanges(input: {
  runId: string
  workspaceDir: string
  ids?: string[]
  root?: string
}): Promise<UndoResult> {
  const root = input.root ?? dataRoot
  const records = await readLedger(input.runId, root)
  if (!records.length) return { done: [], conflicts: [] }

  const wanted = input.ids?.length ? new Set(input.ids) : null
  const targets = records.filter((record) => !wanted || wanted.has(record.id)).reverse()

  const done: string[] = []
  const conflicts: { rel: string; reason: string }[] = []
  const remained = [...records]

  for (const record of targets) {
    const absolute = resolve(input.workspaceDir, record.rel)
    /* 路径必须仍在工作区内：台账可能被篡改，不能凭它写到外面去 */
    if (!absolute.startsWith(resolve(input.workspaceDir))) {
      conflicts.push({ rel: record.rel, reason: '路径不在工作区内' })
      continue
    }

    let current: string | null = null
    try {
      current = await readFile(absolute, 'utf8')
    } catch {
      current = null
    }

    if (hashOf(current) !== record.afterHash) {
      conflicts.push({
        rel: record.rel,
        reason: current === null ? '文件已被删除或移动' : '文件在这次修改之后又被改过',
      })
      continue
    }

    try {
      if (record.before === null) {
        await unlink(absolute)
      } else {
        await writeFile(absolute, record.before, 'utf8')
      }
      done.push(record.rel)
      const index = remained.findIndex((item) => item.id === record.id)
      if (index >= 0) remained.splice(index, 1)
    } catch (error) {
      conflicts.push({ rel: record.rel, reason: error instanceof Error ? error.message : '写入失败' })
    }
  }

  /* 撤掉的从台账里移除，冲突的留着 —— 用户处理完还能再撤一次 */
  await writeLedger(input.runId, remained, root).catch(() => {})
  /* 同一个文件改过两次会进 done 两次：界面说「已恢复 2 个文件」会让人
     以为动了两份，按路径去重 */
  return { done: [...new Set(done)], conflicts }
}

/** 清理：只留最近 50 个 run 的台账，避免磁盘无限长 */
export async function pruneLedgers(root = dataRoot): Promise<number> {
  try {
    const dir = ledgerDir(root)
    const names = await readdir(dir)
    if (names.length <= 50) return 0
    const stats = await Promise.all(names.map(async (name) => ({
      name,
      at: await readFile(join(dir, name), 'utf8').then((raw) => {
        try {
          const parsed = JSON.parse(raw) as FileChangeRecord[]
          return parsed.length ? parsed[parsed.length - 1].at : 0
        } catch {
          return 0
        }
      }).catch(() => 0),
    })))
    const stale = stats.sort((left, right) => left.at - right.at).slice(0, names.length - 50)
    for (const item of stale) await unlink(join(dir, item.name)).catch(() => {})
    return stale.length
  } catch {
    return 0
  }
}
