import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot, getProvider, resolveKey } from './config.ts'
import { executeRun } from './execute.ts'
import type { RunRegistry } from './runs.ts'
import type { RunRequest } from '../shared/protocol.ts'

/**
 * 定时任务：每天到点跑一条目标，结果留在本地。
 *
 * 对话是存在浏览器里的，服务端看不见；所以定时任务不写进对话，而是把最近一次的
 * 结果摘要存在任务自己身上 —— 打开设置页就能读，不会「跑完不知道跑哪去了」。
 *
 * 一个任务一天只跑一次：同一天重复命中（比如服务重启后又走到这个分钟）会被跳过。
 */

export type Schedule = {
  id: string
  goal: string
  /** HH:MM，本机时区 */
  time: string
  workspaceId?: string
  workspaceDir: string
  roleId: string
  roleName: string
  providerId: string
  model: string
  fullAccess: boolean
  enabled: boolean
  createdAt: number
  lastRunAt?: number
  lastStatus?: 'running' | 'done' | 'failed'
  lastResult?: string
  lastError?: string
}

const file = () => join(dataRoot, 'schedules.json')

export async function listSchedules(): Promise<Schedule[]> {
  try {
    const raw = JSON.parse(await readFile(file(), 'utf8')) as unknown
    return Array.isArray(raw) ? (raw as Schedule[]) : []
  } catch {
    return []
  }
}

async function saveAll(items: Schedule[]): Promise<void> {
  await mkdir(dataRoot, { recursive: true }).catch(() => {})
  /* 先写临时文件再改名：直接覆盖时，另一处正在读会读到半截或空文件 */
  const temp = `${file()}.tmp`
  await writeFile(temp, JSON.stringify(items, null, 2), 'utf8')
  await rename(temp, file())
}

function idOf(): string {
  return `sch-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`
}

export function timeValid(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

export async function createSchedule(input: Omit<Schedule, 'id' | 'createdAt' | 'enabled'> & { enabled?: boolean }): Promise<Schedule> {
  if (!input.goal.trim()) throw new Error('目标不能为空')
  if (!timeValid(input.time)) throw new Error('时间格式要是 HH:MM')
  if (!input.workspaceDir.trim()) throw new Error('缺少工作区目录')

  const item: Schedule = {
    ...input,
    goal: input.goal.trim(),
    id: idOf(),
    enabled: input.enabled ?? true,
    createdAt: Date.now(),
  }
  const items = await listSchedules()
  items.push(item)
  await saveAll(items)
  return item
}

export async function updateSchedule(id: string, patch: Partial<Pick<Schedule, 'enabled' | 'goal' | 'time'>>): Promise<Schedule | null> {
  const items = await listSchedules()
  const index = items.findIndex((item) => item.id === id)
  if (index < 0) return null
  if (patch.time !== undefined && !timeValid(patch.time)) throw new Error('时间格式要是 HH:MM')
  items[index] = { ...items[index], ...patch }
  await saveAll(items)
  return items[index]
}

export async function removeSchedule(id: string): Promise<boolean> {
  const items = await listSchedules()
  const next = items.filter((item) => item.id !== id)
  if (next.length === items.length) return false
  await saveAll(next)
  return true
}

async function mark(id: string, patch: Partial<Schedule>): Promise<void> {
  const items = await listSchedules()
  const index = items.findIndex((item) => item.id === id)
  if (index < 0) return
  items[index] = { ...items[index], ...patch }
  await saveAll(items)
}

function sameDay(left: number, right: number): boolean {
  const a = new Date(left)
  const b = new Date(right)
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function dueNow(job: Schedule, now = new Date()): boolean {
  if (!job.enabled) return false
  const [hour, minute] = job.time.split(':').map(Number)
  if (now.getHours() !== hour || now.getMinutes() !== minute) return false
  if (job.lastRunAt && sameDay(job.lastRunAt, now.getTime())) return false
  return true
}

/** 真正跑一次；结果摘要写回任务本身 */
export async function runSchedule(job: Schedule, registry: RunRegistry): Promise<{ runId: string } | { error: string }> {
  const provider = getProvider(job.providerId)
  const apiKey = provider ? resolveKey(job.providerId) : undefined
  if (!provider || !apiKey) {
    await mark(job.id, { lastRunAt: Date.now(), lastStatus: 'failed', lastError: '没有可用的模型密钥' })
    return { error: '没有可用的模型密钥' }
  }

  const runId = `sch-${job.id}-${Date.now().toString(36)}`
  registry.create(runId)
  /* 没人订阅时事件会在 registry 里堆着：订阅完立刻退订，只为把生命周期跑完 */
  const unsubscribe = registry.subscribe(runId, 0, () => {})
  await mark(job.id, { lastRunAt: Date.now(), lastStatus: 'running', lastError: undefined })

  const request: RunRequest = {
    protocol: 1,
    runId,
    threadId: `schedule:${job.id}`,
    workspaceId: job.workspaceId ?? 'ws',
    conversationId: `schedule:${job.id}`,
    roleId: job.roleId,
    roleName: job.roleName,
    providerId: job.providerId,
    model: job.model,
    goal: job.goal,
    workspaceDir: job.workspaceDir,
    fullAccess: job.fullAccess,
    history: [],
  }

  void executeRun(registry, runId, request, provider, apiKey)
    .then(async () => {
      const snapshot = registry.snapshot(runId)
      const outcome = snapshot?.outcome
      if (outcome?.type === 'success') {
        await mark(job.id, {
          lastStatus: 'done',
          lastResult: outcome.result.summary.slice(0, 1200),
          lastError: undefined,
        })
      } else {
        await mark(job.id, {
          lastStatus: 'failed',
          lastError: outcome?.type === 'failed' ? outcome.message : '运行没有正常结束',
        })
      }
      unsubscribe()
    })
    .catch(async (error: unknown) => {
      await mark(job.id, { lastStatus: 'failed', lastError: error instanceof Error ? error.message : String(error) })
      unsubscribe()
    })

  return { runId }
}

/** 每 30 秒看一次表；命中就起一条，返回刚起的任务 id 便于测试 */
export async function tickSchedules(registry: RunRegistry, now = new Date()): Promise<string[]> {
  const fired: string[] = []
  for (const job of await listSchedules()) {
    if (!dueNow(job, now)) continue
    const started = await runSchedule(job, registry)
    if ('runId' in started) fired.push(job.id)
  }
  return fired
}
