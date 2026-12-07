import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './config.ts'
import type { NodeOutcome, WorkflowRequest } from '../shared/protocol.ts'

/**
 * 工作流检查点：每跑完一波就落盘，重启后能接着跑。
 *
 * 只存「可重建执行」所需的东西：请求原文、已完成节点的产出、已花预算。
 * 不存模型对话、不存事件流 —— 那些是过程，恢复要的是结果。
 *
 * 幂等键是 `节点@轮次`：已经有产出的节点不重跑，这是恢复不会重复花钱的前提。
 */

export type CheckpointStatus = 'running' | 'interrupted' | 'done' | 'failed'

export type WorkflowCheckpoint = {
  runId: string
  at: number
  status: CheckpointStatus
  request: WorkflowRequest
  /** `节点@轮次` → 产出全文 */
  outputs: Record<string, string>
  outcomes: NodeOutcome[]
  wavesDone: number
  tokens: number
}

export type CheckpointStore = {
  save(checkpoint: WorkflowCheckpoint): Promise<void>
  load(runId: string): Promise<WorkflowCheckpoint | null>
  list(): Promise<WorkflowCheckpoint[]>
  markInterrupted(): Promise<number>
}

const fileOf = (root: string, runId: string) => join(root, `${runId.replace(/[^\w.-]/g, '_')}.json`)

export function createCheckpointStore(root: string = join(dataRoot, 'runs')): CheckpointStore {
  const save = async (checkpoint: WorkflowCheckpoint) => {
    await mkdir(root, { recursive: true }).catch(() => {})
    await writeFile(fileOf(root, checkpoint.runId), JSON.stringify(checkpoint, null, 2), 'utf8')
  }

  const load = async (runId: string): Promise<WorkflowCheckpoint | null> => {
    try {
      const raw = await readFile(fileOf(root, runId), 'utf8')
      const parsed = JSON.parse(raw) as WorkflowCheckpoint
      if (!parsed || typeof parsed !== 'object' || !parsed.request) return null
      return parsed
    } catch {
      return null
    }
  }

  const list = async (): Promise<WorkflowCheckpoint[]> => {
    try {
      const names = await readdir(root)
      const items: WorkflowCheckpoint[] = []
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const item = await load(name.replace(/\.json$/, ''))
        if (item) items.push(item)
      }
      return items.sort((left, right) => right.at - left.at)
    } catch {
      return []
    }
  }

  /** 进程启动时调用：上次还 running 的，说明是被杀掉的，标成 interrupted 才能续 */
  const markInterrupted = async () => {
    const items = await list()
    let count = 0
    for (const item of items) {
      if (item.status !== 'running') continue
      await save({ ...item, status: 'interrupted', at: Date.now() })
      count += 1
    }
    return count
  }

  return { save, load, list, markInterrupted }
}

export const localCheckpoints = createCheckpointStore()
