/**
 * 运行账本：把每次 run 的终态落盘。
 *
 * 为什么需要：事件和状态都在内存里，刷新页面后前端只能猜（它现在的做法是
 * 「本地还在 running 就当已停止」）。服务重启更彻底 —— 状态全丢，
 * 用户不知道刚才那个任务到底跑完没有。
 *
 * 只存终态摘要，不存事件流：补放序列要另做（那是下一步），
 * 这里先解决「这个 run 最后怎么样了」。
 */

import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './config.ts'
import type { RunStatus } from './runs.ts'

export type RunLogEntry = {
  runId: string
  status: RunStatus
  startedAt: number
  endedAt: number
  /** 结论或失败原因，够用户认出这是哪个任务 */
  summary: string
  tokens?: number
}

/**
 * 目录要和检查点分开。
 *
 * 两者都用 `<runId>.json` 命名，早先都落在 `.data/runs/` 里 ——
 * 结果工作流跑到一半，终态落盘把检查点覆盖了，续跑时读到的是一份
 * 「状态 done、但没有任何节点产出」的文件。这是数据损坏，不是显示问题。
 */
const dirOf = (root: string) => join(root, 'runlogs')
const fileOf = (root: string, runId: string) => join(dirOf(root), `${runId.replace(/[^\w.-]/g, '_')}.json`)

/** 正文可能很长，只留前 2000 字：这是「认得出」用的，不是归档 */
const clip = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text)

export async function saveRunLog(entry: RunLogEntry, root = dataRoot): Promise<void> {
  try {
    const dir = dirOf(root)
    await mkdir(dir, { recursive: true })
    await writeFile(
      fileOf(root, entry.runId),
      JSON.stringify({ ...entry, summary: clip(entry.summary) }, null, 1),
      'utf8',
    )
  } catch {
    /* 写不进去不能影响 run 的收尾 */
  }
}

export async function readRunLog(runId: string, root = dataRoot): Promise<RunLogEntry | null> {
  try {
    const raw = await readFile(fileOf(root, runId), 'utf8')
    const parsed = JSON.parse(raw) as RunLogEntry
    return parsed && typeof parsed.runId === 'string' ? parsed : null
  } catch {
    return null
  }
}

/** 清理：只留最近 200 个 run */
export async function pruneRunLogs(root = dataRoot): Promise<number> {
  try {
    const dir = dirOf(root)
    const names = await readdir(dir)
    if (names.length <= 200) return 0
    const items = await Promise.all(names.map(async (name) => ({
      name,
      at: await stat(join(dir, name)).then((info) => info.mtimeMs).catch(() => 0),
    })))
    const stale = items.sort((left, right) => left.at - right.at).slice(0, names.length - 200)
    for (const item of stale) await unlink(join(dir, item.name)).catch(() => {})
    return stale.length
  } catch {
    return 0
  }
}
