import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { holdMeeting } from '../src/meeting.ts'
import { runFlow } from '../src/workflow.ts'
import type { Ask, Entry, Message, Provider, Publish } from '../src/model.ts'
import type { RunInput, RunSnapshot } from '../src/runs.ts'

export type ModelCall = {
  provider: Provider; model: string; messages: Message[]; directory: string
  skills: string[]; readOnly?: boolean; session?: string
}

type Response = { text: string; tools?: string[] }
type Dispatch = (input: ModelCall, tools: boolean, signal: AbortSignal) => Promise<Response>
type RunRow = { id: string; input: string; status: RunSnapshot['status']; owner: number | null }

export function createRunService(directory: string, dispatch: Dispatch) {
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'records.sqlite'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, input TEXT NOT NULL, status TEXT NOT NULL, owner INTEGER);
    CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY, run TEXT NOT NULL, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS calls (run TEXT NOT NULL, key TEXT NOT NULL, result TEXT, PRIMARY KEY(run,key));
  `)
  const checkpointer = SqliteSaver.fromConnString(join(directory, 'checkpoints.sqlite'))
  const active = new Map<string, AbortController>()
  const runRow = (id: string) => db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined

  function snapshot(id: string): RunSnapshot {
    const row = runRow(id)
    if (!row) throw new Error('找不到运行记录')
    const entries = db.prepare('SELECT payload FROM entries WHERE run = ? ORDER BY seq').all(id)
    return { id, status: row.status, entries: entries.map((entry) => JSON.parse(String(entry.payload)) as Entry) }
  }

  function log(run: string, entry: Omit<Entry, 'id'>, key: string) {
    const id = `${run}-${key}`
    db.prepare('INSERT OR IGNORE INTO entries(run,id,payload) VALUES (?,?,?)').run(run, id, JSON.stringify({ ...entry, id }))
  }

  function launch(row: RunRow) {
    if (active.has(row.id) || row.status !== 'running') return
    if (row.owner && row.owner !== process.pid) {
      try { process.kill(row.owner, 0); return } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return
      }
    }
    const claim = db.prepare('UPDATE runs SET owner = ? WHERE id = ? AND status = ? AND owner IS ?')
      .run(process.pid, row.id, 'running', row.owner)
    if (!claim.changes) return
    const controller = new AbortController()
    active.set(row.id, controller)
    const input = JSON.parse(row.input) as RunInput
    const state = Annotation.Root({ complete: Annotation<boolean>() })
    const graph = new StateGraph(state).addNode('collaborate', async () => {
      const occurrences = new Map<string, number>()
      const stableKey = (value: unknown) => {
        const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex')
        const index = (occurrences.get(hash) || 0) + 1
        occurrences.set(hash, index)
        return `${hash}-${index}`
      }
      const emit: Publish = (entry) => log(row.id, entry, stableKey(entry))
      const ask: Ask = async (role, messages, tools = false, scope) => {
        controller.signal.throwIfAborted()
        if (tools && (!input.fullAccess || input.mode === 'meeting')) throw new Error('当前运行没有工具权限')
        const provider = input.providers.find((item) => item.id === role.provider)
        if (!provider) throw new Error(`角色「${role.name}」未配置 API`)
        const key = stableKey({ role: role.id, messages, tools, scope })
        const saved = db.prepare('SELECT result FROM calls WHERE run=? AND key=?').get(row.id, key)
        if (saved && saved.result === null) {
          throw new Error('上次工具操作的结果未知。请核对工作区产物后再启动新的运行。')
        }
        let response: Response
        if (saved) response = JSON.parse(String(saved.result)) as Response
        else {
          if (tools) db.prepare('INSERT INTO calls(run,key,result) VALUES (?,?,NULL)').run(row.id, key)
          response = await dispatch({
            provider, model: role.model, messages, directory: input.directory, skills: input.skills,
            readOnly: tools && scope !== 'work',
          }, tools, controller.signal)
          db.prepare('INSERT OR REPLACE INTO calls(run,key,result) VALUES (?,?,?)').run(row.id, key, JSON.stringify(response))
        }
        if (response.tools?.length) emit({ kind: 'handoff', title: `${role.name} · 工具记录`, text: response.tools.join('\n') })
        return response.text
      }

      const legacyIdentity = !input.meetingIdentityVersion
      if (input.mode === 'meeting') await holdMeeting({ ...input, ask, emit, legacyIdentity })
      else await runFlow({ ...input, goal: input.topic, ask, emit, legacyIdentity })
      return { complete: true }
    }).addEdge(START, 'collaborate').addEdge('collaborate', END).compile({ checkpointer })
    const config = { configurable: { thread_id: row.id }, durability: 'sync' as const }
    void (async () => {
      let status: RunSnapshot['status'] = 'completed'
      try {
        const existing = await graph.getState(config)
        if (!existing.values.complete) await graph.invoke(existing.next.length ? null : { complete: false }, config)
        if (controller.signal.aborted) status = 'cancelled'
      } catch (error) {
        status = controller.signal.aborted ? 'cancelled' : 'failed'
        log(row.id, { kind: 'error', title: status === 'cancelled' ? '已停止' : '运行中断',
          text: status === 'cancelled' ? '已保留收到的记录。' : error instanceof Error ? error.message : String(error) }, 'terminal')
      } finally {
        db.prepare('UPDATE runs SET status = ?, owner = NULL WHERE id = ? AND owner = ?').run(status, row.id, process.pid)
        active.delete(row.id)
      }
    })()
  }

  return {
    start(id: string, input: RunInput) {
      if (!/^[\w-]{1,80}$/.test(id) || !['meeting', 'flow'].includes(input.mode)
          || typeof input.topic !== 'string' || !input.topic.trim() || !Number.isInteger(input.rounds) || input.rounds < 1 || input.rounds > 8) {
        throw new Error('运行配置无效')
      }
      db.prepare('INSERT OR IGNORE INTO runs(id,input,status) VALUES (?,?,?)').run(id, JSON.stringify({ ...input, meetingIdentityVersion: 1 }), 'running')
      const row = runRow(id)
      if (row) launch(row)
      return snapshot(id)
    },
    snapshot(id: string) {
      const row = runRow(id)
      if (row) launch(row)
      return snapshot(id)
    },
    cancel(id: string) {
      const row = runRow(id)
      const live = active.get(id)
      if (live) {
        db.prepare("UPDATE runs SET status='cancelled' WHERE id=? AND status='running'").run(id)
        log(id, { kind: 'error', title: '已停止', text: '已保留收到的记录。' }, 'terminal')
        live.abort()
      }
      else if (row?.status === 'running') {
        // A second local server can read the record but cannot cancel a child it does not own.
        throw new Error('请从启动该运行的服务停止执行')
      }
      return snapshot(id)
    },
    recover() {
      for (const row of db.prepare("SELECT * FROM runs WHERE status='running'").all() as RunRow[]) launch(row)
    },
  }
}


