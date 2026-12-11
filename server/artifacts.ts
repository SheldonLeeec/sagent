/**
 * 产物的落库与版本。
 *
 * 三条设计决定，都是为了「改坏了能退回去」：
 * 1. **版本只增不改**。回退不是移动指针，是把旧版本的 code 复制成新版本 —— 历史是只读的，
 *    否则「我退回到哪一版」这件事会变得说不清。
 * 2. **同 slug 同内容不新增版本**。前端每次渲染都会同步一遍，幂等才不会把版本号刷成天文数字。
 * 3. 对话里只存引用（slug + 版本），产物内容单独存。一条对话几十个产物时，
 *    整条 JSON 不至于被代码撑爆。
 */

import { stateDb } from './state.ts'

export type ArtifactInput = {
  slug: string
  title: string
  kind: string
  code: string
  params?: Record<string, unknown>
  messageId?: string
}

export type ArtifactRow = {
  conversationId: string
  slug: string
  version: number
  messageId: string
  title: string
  kind: string
  code: string
  params: Record<string, unknown> | null
  createdAt: number
}

type RawRow = {
  conversation_id: string
  slug: string
  version: number
  message_id: string
  title: string
  kind: string
  code: string
  params: string | null
  created_at: number
}

const toRow = (raw: RawRow): ArtifactRow => ({
  conversationId: raw.conversation_id,
  slug: raw.slug,
  version: raw.version,
  messageId: raw.message_id,
  title: raw.title,
  kind: raw.kind,
  code: raw.code,
  params: raw.params ? safeParse(raw.params) : null,
  createdAt: raw.created_at,
})

function safeParse(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

/**
 * 从一段回答里抠出 `:::artifact` 块。
 *
 * 这里刻意不复用前端的解析器（`src/artifactSpec.ts`）：服务端编译只覆盖 `server/`，
 * 引 `src/` 会把前端代码拖进产物包。所以这里只做「找到边界」，字段校验仍归前端 ——
 * 落库要的是原文，不是校验结果。
 */
/** 与前端 artifactSpec 保持同一套规则：同一个 id 在两边必须落到同一个 slug */
export function slugOf(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'artifact'
}

export function extractArtifacts(text: string): ArtifactInput[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const items: ArtifactInput[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const open = /^:::artifact\s+(.*)$/.exec(lines[i].trim())
    if (!open) continue

    const body: string[] = []
    let closed = false
    let cursor = i + 1
    for (; cursor < lines.length; cursor += 1) {
      if (/^:::\s*$/.test(lines[cursor].trim())) { closed = true; break }
      body.push(lines[cursor])
    }
    /* 没闭合的块不落库：它多半是流式截断，存进去就是一个永远坏的版本 */
    if (!closed) continue

    let meta: Record<string, unknown> = {}
    try {
      const value: unknown = JSON.parse(open[1])
      if (value && typeof value === 'object' && !Array.isArray(value)) meta = value as Record<string, unknown>
    } catch {
      i = cursor
      continue
    }

    const code = body.join('\n').trim()
    const rawSlug = typeof meta.id === 'string' && meta.id.trim() ? meta.id.trim() : ''
    if (!rawSlug || !code) { i = cursor; continue }
    const slug = /^[A-Za-z0-9_\u4e00-\u9fff-]{1,40}$/.test(rawSlug) ? rawSlug : slugOf(rawSlug)

    items.push({
      slug,
      title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : slug,
      kind: typeof meta.kind === 'string' && meta.kind.trim() ? meta.kind.trim() : 'html',
      code,
      params: meta.params && typeof meta.params === 'object' && !Array.isArray(meta.params)
        ? meta.params as Record<string, unknown>
        : undefined,
    })
    i = cursor
  }

  return items
}

function latestVersion(conversationId: string, slug: string): ArtifactRow | null {
  const row = stateDb()
    .prepare('SELECT * FROM artifacts WHERE conversation_id = ? AND slug = ? ORDER BY version DESC LIMIT 1')
    .get(conversationId, slug) as RawRow | undefined
  return row ? toRow(row) : null
}

function insert(row: Omit<ArtifactRow, 'createdAt'> & { createdAt?: number }): ArtifactRow {
  const createdAt = row.createdAt ?? Date.now()
  stateDb()
    .prepare(`INSERT INTO artifacts (conversation_id, slug, version, message_id, title, kind, code, params, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      row.conversationId, row.slug, row.version, row.messageId, row.title, row.kind,
      row.code, row.params ? JSON.stringify(row.params) : null, createdAt,
    )
  return { ...row, createdAt }
}

/**
 * 同步一条回答里的产物。
 *
 * 幂等：内容和标题都没变就什么都不做 —— 前端重复调用不会刷版本号。
 * 返回每一项的最终版本与是否新增，界面上用来标「v3」。
 */
export function saveArtifacts(
  conversationId: string,
  messageId: string,
  items: ArtifactInput[],
): { slug: string; version: number; changed: boolean }[] {
  const out: { slug: string; version: number; changed: boolean }[] = []
  for (const item of items) {
    const latest = latestVersion(conversationId, item.slug)
    if (latest && latest.code === item.code && latest.title === item.title) {
      out.push({ slug: item.slug, version: latest.version, changed: false })
      continue
    }
    const row = insert({
      conversationId,
      slug: item.slug,
      version: (latest?.version ?? 0) + 1,
      messageId,
      title: item.title,
      kind: item.kind,
      code: item.code,
      params: item.params ?? null,
    })
    out.push({ slug: row.slug, version: row.version, changed: true })
  }
  return out
}

/** 一个会话里每个 slug 的最新版 */
export function listArtifacts(conversationId: string): ArtifactRow[] {
  const rows = stateDb()
    .prepare(`SELECT a.* FROM artifacts a
              JOIN (SELECT slug, MAX(version) AS v FROM artifacts WHERE conversation_id = ? GROUP BY slug) m
                ON a.slug = m.slug AND a.version = m.v
              WHERE a.conversation_id = ?
              ORDER BY a.slug`)
    .all(conversationId, conversationId) as RawRow[]
  return rows.map(toRow)
}

export function listVersions(conversationId: string, slug: string): ArtifactRow[] {
  const rows = stateDb()
    .prepare('SELECT * FROM artifacts WHERE conversation_id = ? AND slug = ? ORDER BY version DESC')
    .all(conversationId, slug) as RawRow[]
  return rows.map(toRow)
}

/**
 * 回退：把旧版本的 code 复制成一个新版本。
 *
 * 不删任何东西 —— 用户可能退回去看一眼又不满意，删了他就回不来了。
 */
export function revertArtifact(conversationId: string, slug: string, version: number): ArtifactRow | null {
  const row = stateDb()
    .prepare('SELECT * FROM artifacts WHERE conversation_id = ? AND slug = ? AND version = ?')
    .get(conversationId, slug, version) as RawRow | undefined
  if (!row) return null
  const source = toRow(row)
  const latest = latestVersion(conversationId, slug)
  return insert({
    conversationId,
    slug,
    version: (latest?.version ?? 0) + 1,
    messageId: source.messageId,
    title: source.title,
    kind: source.kind,
    code: source.code,
    params: source.params,
  })
}

/** C2 用：模型改完之后追加一版 */
export function appendArtifact(
  conversationId: string,
  slug: string,
  patch: { title?: string; code: string; kind?: string },
): ArtifactRow | null {
  const latest = latestVersion(conversationId, slug)
  if (!latest) return null
  return insert({
    conversationId,
    slug,
    version: latest.version + 1,
    messageId: latest.messageId,
    title: patch.title ?? latest.title,
    kind: patch.kind ?? latest.kind,
    code: patch.code,
    params: latest.params,
  })
}
