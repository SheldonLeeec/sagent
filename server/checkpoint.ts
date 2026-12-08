import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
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
  /** 抢一个 run 的执行权。已被占用说明有人正在续跑它，返回 false */
  acquire(runId: string): boolean
  release(runId: string): void
}

const fileOf = (root: string, runId: string) => join(root, `${runId.replace(/[^\w.-]/g, '_')}.json`)

export function createCheckpointStore(root: string = join(dataRoot, 'runs')): CheckpointStore {
  /**
   * 原子写：先写临时文件再 rename。
   *
   * 直接 writeFile 的话，进程在写的中途被杀会留下半截 JSON ——
   * 下次 load 解析失败返回 null，整条流水线的进度就白丢了。
   * rename 在同一分区上是原子的，读到的永远是「完整的上一版」或「完整的新版」。
   */
  const save = async (checkpoint: WorkflowCheckpoint) => {
    await mkdir(root, { recursive: true }).catch(() => {})
    const target = fileOf(root, checkpoint.runId)
    const temp = `${target}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify(checkpoint, null, 2), 'utf8')
    /* Windows 上 rename 到已存在的文件可能报 EPERM（杀软/索引占用），重试一次 */
    for (let tries = 0; tries < 3; tries++) {
      try {
        await rename(temp, target)
        return
      } catch (error) {
        if (tries === 2) {
          await writeFile(target, JSON.stringify(checkpoint, null, 2), 'utf8').catch(() => {})
          await unlink(temp).catch(() => {})
          throw error
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 40))
      }
    }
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

  /**
   * 执行权互斥：同一条流水线不能同时被两份续跑覆盖。
   *
   * 用户连点两次「继续」时，两个 run 会同时往同一个检查点里写 ——
   * 后写的覆盖先写的，已经花钱跑完的节点被抹掉，再续一次就重跑一遍。
   * 进程重启后这个集合是空的，正好对应「上次那个已经不是我在跑了」。
   */
  const active = new Set<string>()
  const acquire = (runId: string) => {
    if (active.has(runId)) return false
    active.add(runId)
    return true
  }
  const release = (runId: string) => {
    active.delete(runId)
  }

  return { save, load, list, markInterrupted, acquire, release }
}

export const localCheckpoints = createCheckpointStore()
