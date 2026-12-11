import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataRoot } from './config.ts'

/**
 * 对话与工作区的持久化。
 *
 * 之前这些都在浏览器 localStorage：清一次缓存全没，换浏览器就换了个世界，
 * 定时任务的结果也回不到对话。这里用 Node 自带的 SQLite 落盘（不用装原生依赖）。
 *
 * 结构刻意简单：
 * - workspaces 只存元信息（名称/目录/权限/顺序），对话单独一张表；
 * - 对话整条存 JSON —— 条目是前端结构，服务端不该跟着它的字段改来改去。
 */

type WorkspaceMeta = {
  id: string
  name: string
  directory: string
  fullAccess?: boolean
  [key: string]: unknown
}

type ConversationRow = { workspace_id: string; data: string }

let db: DatabaseSync | null = null

function open(): DatabaseSync {
  if (db) return db
  mkdirSync(dataRoot, { recursive: true })
  db = new DatabaseSync(join(dataRoot, 'sagent.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_workspace ON conversations(workspace_id);
    /* 产物：按 (会话, slug, 版本) 存，版本只增不改 —— 回退是复制旧版为新版，不是移动指针 */
    CREATE TABLE IF NOT EXISTS artifacts (
      conversation_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      message_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      code TEXT NOT NULL,
      params TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, slug, version)
    );
  `)
  return db
}

/** 产物表要复用同一个连接（WAL 下多连接也没问题，但一个就够） */
export function stateDb(): DatabaseSync {
  return open()
}

/** 读全量：工作区按保存顺序，对话挂在各自下面 */
export function loadState(): { workspaces: (WorkspaceMeta & { conversations: unknown[] })[] } {
  const database = open()
  const spaces = database.prepare('SELECT id, data FROM workspaces ORDER BY position').all() as { id: string; data: string }[]
  const conversations = database.prepare('SELECT workspace_id, data FROM conversations ORDER BY updated_at').all() as ConversationRow[]

  const buckets = new Map<string, unknown[]>()
  for (const row of conversations) {
    try {
      const list = buckets.get(row.workspace_id) ?? []
      list.push(JSON.parse(row.data))
      buckets.set(row.workspace_id, list)
    } catch {
      /* 单条坏数据不能拖垮整个启动 */
    }
  }

  return {
    workspaces: spaces.map((row) => {
      let meta: WorkspaceMeta
      try {
        meta = JSON.parse(row.data) as WorkspaceMeta
      } catch {
        meta = { id: row.id, name: '工作区', directory: '' }
      }
      return { ...meta, conversations: buckets.get(row.id) ?? [] }
    }),
  }
}

/**
 * 保存工作区元信息（含顺序）。
 *
 * 不在列表里的工作区会被连同对话一起删掉 —— 客户端就是这么表达「这个分组没了」的。
 * 放在一个事务里，避免删了一半、留一半孤儿对话。
 */
export function saveWorkspaces(items: WorkspaceMeta[]): void {
  const database = open()
  const now = Date.now()
  database.exec('BEGIN')
  try {
    const upsert = database.prepare(`
      INSERT INTO workspaces (id, data, position, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, position = excluded.position, updated_at = excluded.updated_at
    `)
    items.forEach((item, index) => {
      const { conversations: _ignored, ...meta } = item as WorkspaceMeta & { conversations?: unknown }
      upsert.run(item.id, JSON.stringify(meta), index, now)
    })

    const ids = items.map((item) => item.id)
    if (ids.length) {
      const holes = ids.map(() => '?').join(',')
      database.prepare(`DELETE FROM conversations WHERE workspace_id NOT IN (${holes})`).run(...ids)
      database.prepare(`DELETE FROM workspaces WHERE id NOT IN (${holes})`).run(...ids)
    } else {
      database.exec('DELETE FROM conversations; DELETE FROM workspaces;')
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

export function saveConversation(id: string, workspaceId: string, data: unknown): void {
  open().prepare(`
    INSERT INTO conversations (id, workspace_id, data, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, data = excluded.data, updated_at = excluded.updated_at
  `).run(id, workspaceId, JSON.stringify(data), Date.now())
}

export function deleteConversation(id: string): void {
  open().prepare('DELETE FROM conversations WHERE id = ?').run(id)
}

/** 关库：测试与优雅退出用；Windows 上不关就删不掉文件 */
export function closeState(): void {
  db?.close()
  db = null
}
