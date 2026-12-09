import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './config.ts'
import type { MemoryEntryView, MemoryKind } from '../shared/protocol.ts'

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

/** 形状与对外视图一致：同一份类型，服务端与界面不各写一遍 */
export type MemoryEntry = MemoryEntryView
export type { MemoryKind }

export type MemoryPort = {
  list(kind?: MemoryKind, workspaceId?: string): Promise<MemoryEntry[]>
  append(entry: Omit<MemoryEntry, 'id' | 'at' | 'workspaceId'> & { workspaceId?: string; at?: number }): Promise<MemoryEntry>
  /** 改一条的正文：设置页手动编辑用。找不到返回 null，不静默创建 */
  update(id: string, text: string): Promise<MemoryEntry | null>
  /** 标成失效：保留原文与来历，只是不再注入。找不到返回 null */
  invalidate(id: string, at?: number): Promise<MemoryEntry | null>
  /** 撤销失效：误判时的回头路 */
  restore(id: string): Promise<MemoryEntry | null>
  forget(id: string): Promise<boolean>
  clear(kind?: MemoryKind, workspaceId?: string): Promise<number>
  /**
   * 开跑前注入用：画像 + 本项目 + 最近几天日志，超出预算就按优先级裁。
   * query 是这一轮的目标：项目事实多的时候按它挑相关的，而不是把全部塞进去。
   */
  digest(workspaceId: string, charBudget: number, query?: string): Promise<string>
}

const MAX_ENTRIES = 400
const MAX_TEXT = 600
/** 项目事实最多注入几条：再多就会把画像和日志挤出去 */
const MAX_PROJECT = 10

const fileOf = (root: string) => join(root, 'memory.json')

/**
 * 认出「记住：…」。
 *
 * 为什么用规则而不是让模型自己判断：这条路径要的是确定性 ——
 * 用户说了「记住」，就必须记住，不能因为这一轮模型忙别的就漏掉。
 * 反过来，模型觉得「这值得记」时走 B2 的候选通道，要用户点一下才入库。
 */
export function extractRemember(goal: string): string | null {
  const match = /(?:^|[\s，。；;])(?:请|帮我)?(?<!不要)(?<!别)(?<!不用)(?:记住|记一下|记下)[：:，,]\s*([^\n。！？!?]{2,200})/.exec(goal)
  if (!match) return null
  const text = match[1].trim().replace(/^[「『"']+|[」』"']+$/g, '').trim()
  return text.length >= 2 ? text.slice(0, MAX_TEXT) : null
}

function safeId(input: string): string {
  return (input || 'global').replace(/[^\w.-]/g, '_').slice(0, 64)
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

/**
 * 从一句话里取检索词：英文按词、中文按二元组。
 *
 * 为什么不引分词或向量：这一步只需要「这段记忆和这一轮的目标有没有交集」，
 * 二元组对中文已经够用（「部署方案」能命中「部署」），而多一个依赖就多一份安装与启动成本。
 */
export function termsOf(text: string): string[] {
  const out = new Set<string>()
  for (const word of text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{1,}/g) ?? []) out.add(word)
  const cjk = text.replace(/[^\u4e00-\u9fa5]/g, '')
  for (let i = 0; i < cjk.length - 1; i += 1) out.add(cjk.slice(i, i + 2))
  return [...out]
}

/** 命中了几个词。只数命中，不做 TF-IDF：记忆条目短，词频没有意义 */
function scoreOf(text: string, terms: string[]): number {
  const lower = text.toLowerCase()
  let score = 0
  for (const term of terms) if (lower.includes(term)) score += 1
  return score
}

/**
 * 项目事实多的时候按 query 挑，而不是全塞。
 *
 * 先取相关的（按命中数、再按新旧），不够再用最新的补齐 ——
 * 只按相关排会把「刚定下但这一轮没提」的事实漏掉，只按新旧排又回到原来的问题。
 */
function selectRelevant(items: MemoryEntry[], query: string, limit: number): MemoryEntry[] {
  if (items.length <= limit) return items
  const terms = termsOf(query)
  const scored = items.map((entry) => ({ entry, score: terms.length ? scoreOf(entry.text, terms) : 0 }))
  scored.sort((left, right) => right.score - left.score || right.entry.at - left.entry.at)
  const picked = scored.filter((item) => item.score > 0).slice(0, limit)
  if (picked.length < limit) {
    picked.push(...scored.filter((item) => item.score === 0).slice(0, limit - picked.length))
  }
  return picked.map((item) => item.entry)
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
      /* 成立时间与写入时间分开存：将来要记「从下个月起…」时，at 不变、validFrom 往后挪 */
      validFrom: input.validFrom ?? at,
      text: input.text.trim().slice(0, MAX_TEXT),
      source: input.source,
    }
    if (!entry.text) return entry
    const entries = await read()
    await write([...entries, entry])
    return entry
  }

  const patch = async (id: string, change: (entry: MemoryEntry) => MemoryEntry): Promise<MemoryEntry | null> => {
    const entries = await read()
    const target = entries.find((entry) => entry.id === id)
    if (!target) return null
    const next = entries.map((entry) => entry.id === id ? change(entry) : entry)
    await write(next)
    return change(target)
  }

  const update: MemoryPort['update'] = async (id, text) => {
    const clean = text.trim().slice(0, MAX_TEXT)
    if (!clean) return null
    /* 就地改正文，不动 kind / workspaceId / at：改的是措辞，不是归属 */
    return patch(id, (entry) => ({ ...entry, text: clean }))
  }

  const invalidate: MemoryPort['invalidate'] = async (id, at) =>
    patch(id, (entry) => ({ ...entry, validTo: at ?? Date.now() }))

  const restore: MemoryPort['restore'] = async (id) =>
    patch(id, (entry) => {
      const { validTo: _dropped, ...rest } = entry
      return rest
    })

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
   * 超预算从尾部开始丢，而不是一刀切截断字符串。
   *
   * 画像与项目按「新 → 旧」排：预算只够几条时，要留的是最近改过的那几条。
   * 用户上个月说「用 pnpm」，昨天改口说「改用 npm」，被丢掉的应该是上个月那条。
   * 日志相反，保持时间正序 —— 它是流水账，倒着读没有意义。
   */
  const digest: MemoryPort['digest'] = async (workspaceId, charBudget, query = '') => {
    const entries = await read()
    const now = Date.now()
    /* 失效的事实不注入：旧结论还在文件里（能回看、能恢复），但不能拿来回答「现在用哪个」 */
    const valid = (entry: MemoryEntry) => entry.validTo === undefined || entry.validTo > now
    const newestFirst = (items: MemoryEntry[]) => [...items].sort((left, right) => right.at - left.at)
    const profile = newestFirst(entries.filter((entry) => entry.kind === 'profile' && valid(entry)))
    const projectAll = newestFirst(entries.filter((entry) => entry.kind === 'project' && entry.workspaceId === safeId(workspaceId) && valid(entry)))
    const project = selectRelevant(projectAll, query, MAX_PROJECT)

    const recentDays = [...new Set(entries
      .filter((entry) => entry.kind === 'daily' && entry.workspaceId === safeId(workspaceId) && valid(entry))
      .map((entry) => entry.day ?? dayOf(entry.at)))]
      .sort()
      .slice(-3)
    const daily = entries.filter((entry) => entry.kind === 'daily' && valid(entry) && recentDays.includes(entry.day ?? dayOf(entry.at)))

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
    /* 一条正文都没留下（预算只够标题）时，给第一条的截断版：
       只回一个「用户偏好（长期）：」等于告诉模型「有偏好但我不说」，不如给半句 */
    if (!kept.some((line) => line.startsWith('- '))) {
      const first = lines.find((line) => line.startsWith('- '))
      if (first) return first.slice(0, Math.max(1, charBudget - 1))
    }
    return kept.join('\n')
  }

  return { list, append, update, invalidate, restore, forget, clear, digest }
}

/** 服务端默认实例：落 `.data/memory/`，和配置同一个数据根 */
export const localMemory: MemoryPort = createLocalMemory(join(dataRoot, 'memory'))
