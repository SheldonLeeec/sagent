import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './config.ts'

/**
 * 记忆端口：让 agent 跨会话记得「你是谁、我们做到哪」。
 *
 * 三类记忆，职责不同：
 * - profile：用户自己的偏好与背景（跨工作区，同一台机器只有一份）
 * - project：这个工作区里的事实与决定（一个工作区一份）
 * - daily：某一天做了什么、留下什么坑（按天累积，过期可清）
 *
 * 刻意不做的事：不自动改写已有记忆（先只读 + 追加 + 删除），
 * 不写密钥、不写长原文。记忆写错了比没有更糟。
 */

export type MemoryKind = 'profile' | 'project' | 'daily'

export type MemoryEntry = {
  id: string
  kind: MemoryKind
  /** profile 落在 global，其余按工作区隔离 */
  workspaceId: string
  /** daily 用 YYYY-MM-DD；其他类型为空 */
  day?: string
  at: number
  text: string
  /** 哪来的：run id 或 manual */
  source?: string
}

export type MemoryPort = {
  list(kind?: MemoryKind, workspaceId?: string): Promise<MemoryEntry[]>
  append(entry: Omit<MemoryEntry, 'id' | 'at' | 'workspaceId'> & { workspaceId?: string; at?: number }): Promise<MemoryEntry>
  forget(id: string): Promise<boolean>
  clear(kind?: MemoryKind, workspaceId?: string): Promise<number>
  /** 开跑前注入用：画像 + 本项目 + 最近几天日志，超出预算就按优先级裁 */
  digest(workspaceId: string, charBudget: number): Promise<string>
}

const MAX_ENTRIES = 400
const MAX_TEXT = 600

const fileOf = (root: string) => join(root, 'memory.json')

function safeId(input: string): string {
  return (input || 'global').replace(/[^\w.-]/g, '_').slice(0, 64)
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

export function createLocalMemory(root: string): MemoryPort {
  const file = fileOf(root)
  let cache: Promise<MemoryEntry[]> | null = null

  const read = async (): Promise<MemoryEntry[]> => {
    if (cache) return cache
    cache = (async () => {
      try {
        const raw = await readFile(file, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((item): item is MemoryEntry => Boolean(
          item && typeof item === 'object' && typeof (item as MemoryEntry).text === 'string',
        ))
      } catch {
        /* 坏文件当作空：记忆读不出来不该让对话起不来 */
        return []
      }
    })()
    return cache
  }

  const write = async (entries: MemoryEntry[]) => {
    const trimmed = entries.slice(-MAX_ENTRIES)
    await mkdir(root, { recursive: true }).catch(() => {})
    await writeFile(file, JSON.stringify(trimmed, null, 2), 'utf8')
    cache = Promise.resolve(trimmed)
  }

  const list = async (kind?: MemoryKind, workspaceId?: string) => {
    const entries = await read()
    return entries
      .filter((entry) => (kind ? entry.kind === kind : true))
      .filter((entry) => (workspaceId ? entry.kind === 'profile' || entry.workspaceId === workspaceId : true))
      .sort((left, right) => left.at - right.at)
  }

  const append: MemoryPort['append'] = async (input) => {
    const at = input.at ?? Date.now()
    const entry: MemoryEntry = {
      id: `m-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: input.kind,
      workspaceId: safeId(input.kind === 'profile' ? 'global' : (input.workspaceId ?? 'global')),
      day: input.kind === 'daily' ? (input.day ?? dayOf(at)) : undefined,
      at,
      text: input.text.trim().slice(0, MAX_TEXT),
      source: input.source,
    }
    if (!entry.text) return entry
    const entries = await read()
    await write([...entries, entry])
    return entry
  }

  const forget = async (id: string) => {
    const entries = await read()
    const next = entries.filter((entry) => entry.id !== id)
    if (next.length === entries.length) return false
    await write(next)
    return true
  }

  const clear = async (kind?: MemoryKind, workspaceId?: string) => {
    const entries = await read()
    const next = entries.filter((entry) => {
      if (!kind) return entry.workspaceId !== safeId(workspaceId ?? 'global')
      if (entry.kind !== kind) return true
      return workspaceId ? entry.workspaceId !== safeId(workspaceId) : false
    })
    await write(next)
    return entries.length - next.length
  }

  /**
   * 注入用的摘要。顺序就是重要性：画像 > 项目 > 最近日志。
   * 超预算从尾部（最旧、最不重要）开始丢，而不是一刀切截断字符串。
   */
  const digest: MemoryPort['digest'] = async (workspaceId, charBudget) => {
    const entries = await read()
    const profile = entries.filter((entry) => entry.kind === 'profile')
    const project = entries.filter((entry) => entry.kind === 'project' && entry.workspaceId === safeId(workspaceId))

    const recentDays = [...new Set(entries
      .filter((entry) => entry.kind === 'daily' && entry.workspaceId === safeId(workspaceId))
      .map((entry) => entry.day ?? dayOf(entry.at)))]
      .sort()
      .slice(-3)
    const daily = entries.filter((entry) => entry.kind === 'daily' && recentDays.includes(entry.day ?? dayOf(entry.at)))

    const blocks: string[] = []
    const push = (title: string, items: MemoryEntry[]) => {
      if (!items.length) return
      blocks.push(`${title}：`, ...items.map((entry) => `- ${entry.text}`))
    }

    /* 先按优先级拼，再按预算从头保留：宁可丢旧日志，也别丢画像 */
    push('用户偏好（长期）', profile)
    push('这个项目已知的事实与决定', project)
    push(`最近 ${recentDays.length} 天做过的事`, daily)

    const lines = blocks.join('\n').split('\n')
    const kept: string[] = []
    let used = 0
    for (const line of lines) {
      if (used + line.length > charBudget) break
      kept.push(line)
      used += line.length + 1
    }
    if (!kept.length) return ''
    return kept.join('\n')
  }

  return { list, append, forget, clear, digest }
}

/** 服务端默认实例：落 `.data/memory/`，和配置同一个数据根 */
export const localMemory: MemoryPort = createLocalMemory(join(dataRoot, 'memory'))
