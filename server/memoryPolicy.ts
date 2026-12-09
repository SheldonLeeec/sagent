import type { MemoryEntry, MemoryKind, MemoryPort } from './memory.ts'

/**
 * 记忆的写入策略：去重、改口、覆盖。
 *
 * 存储层只负责「怎么存」，这里负责「新旧两条是不是一回事」。
 * 分开写是因为这套判断是启发式的，以后要换算法（换成模型判断也行），
 * 不该把存储层一起动。
 */

/** 出现这些词才认为用户在「改口」，而不是在补充另一件事 */
const CORRECTION = /改用|改成|改为|换成|换用|不再|现在用|已经是|统一用|修正/

export function looksLikeCorrection(text: string): boolean {
  return CORRECTION.test(text)
}

/** 中文没有空格，按二元组比：比按字比准，比引分词便宜 */
function bigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, '')
  const out = new Set<string>()
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2))
  return out
}

/** Jaccard：0 完全不像，1 完全一样 */
export function similarity(left: string, right: string): number {
  const a = bigrams(left)
  const b = bigrams(right)
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const item of a) if (b.has(item)) hit += 1
  return hit / (a.size + b.size - hit)
}

/**
 * 覆盖阈值。
 *
 * 0.4 是拿真实说法试出来的：「项目用 pnpm 管理依赖」和「项目改用 npm 管理依赖」约 0.5，该覆盖；
 * 「数据库是 Postgres」和「数据库连接池大小 20」约 0.1，不该覆盖。
 * 调低了会把并列的两条事实互相顶掉，调高了改口就漏 —— 宁可漏，因为漏了还能手动改，
 * 顶掉了用户得自己去设置里找回来。
 */
const SUPERSEDE_AT = 0.4

/**
 * 记一条事实：先去重，再判断是不是改口。
 *
 * 只在「用户自己说了改口」时覆盖，不在「模型觉得像」时覆盖：
 * 两条并存的事实（「用 pnpm」和「不要用 npm」）长得很像但都对，
 * 自动顶掉一条比漏掉一次覆盖难查得多。
 */
export async function rememberFact(
  memory: MemoryPort,
  input: { kind: MemoryKind; text: string; workspaceId?: string; source?: string },
): Promise<{ entry: MemoryEntry; superseded?: MemoryEntry }> {
  const existing = await memory.list(input.kind, input.workspaceId).catch(() => [])
  const text = input.text.trim()

  /* 同一句话已经有有效记录：不重复存，也不覆盖任何东西 */
  const duplicate = existing.find((entry) => entry.text === text && !entry.validTo)
  if (duplicate) return { entry: duplicate }

  const entry = await memory.append(input)
  if (input.kind === 'daily' || !looksLikeCorrection(text)) return { entry }

  const candidates = existing.filter((item) => !item.validTo && item.id !== entry.id)
  let best: { entry: MemoryEntry; score: number } | null = null
  for (const item of candidates) {
    const score = similarity(text, item.text)
    if (score >= SUPERSEDE_AT && (!best || score > best.score)) best = { entry: item, score }
  }
  if (!best) return { entry }

  await memory.invalidate(best.entry.id).catch(() => null)
  return { entry, superseded: best.entry }
}
