import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot } from './config.ts'
import type { Question } from '../shared/contracts.ts'
import type { MeetingKind, MeetingLine, MeetingRequest, MeetingStatus } from '../shared/protocol.ts'

/**
 * 会议记录的落盘与恢复。
 *
 * 只存**可重建的部分**：请求、转写、发言记录、结论。
 * 订阅者、AbortController 这些运行期对象不存 —— 恢复出来的是数据，不是进程。
 *
 * 进程重启后，原本 running 的会议会变成 failed（模型调用已经断了，假装还在跑只会骗人），
 * waiting_input 的保持等待：问题还在，用户回答后可以接着开。
 */

export type MeetingRecord = {
  version: 1
  request: MeetingRequest
  status: MeetingStatus
  /** 会议类型，恢复后界面还要用它选徽标与发言要求 */
  kind?: MeetingKind | null
  round: number
  turns: number
  lines: MeetingLine[]
  transcript: { roleId: string; name: string; text: string }[]
  question: Question | null
  result: string | null
  /** 纪要落盘位置；没有就是没写成（只读目录、磁盘问题） */
  minutesPath?: string
  error?: string
  startedAt: number
  endedAt?: number
}

const dirOf = () => join(dataRoot, 'meetings')
const fileOf = (id: string) => join(dirOf(), `${encodeURIComponent(id)}.json`)

export async function saveMeetingRecord(record: MeetingRecord): Promise<void> {
  await mkdir(dirOf(), { recursive: true, mode: 0o700 })
  await writeFile(fileOf(record.request.meetingId), JSON.stringify(record), { mode: 0o600 })
}

export async function loadMeetingRecords(): Promise<MeetingRecord[]> {
  let names: string[] = []
  try {
    names = await readdir(dirOf())
  } catch {
    return []
  }

  const records: MeetingRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = await readFile(join(dirOf(), name), 'utf8')
      const parsed = JSON.parse(raw) as MeetingRecord
      if (parsed?.version === 1 && parsed.request?.meetingId) records.push(parsed)
    } catch {
      /* 坏文件跳过，不要让一条记录拖垮整个启动 */
    }
  }
  return records.sort((left, right) => left.startedAt - right.startedAt)
}

/** 对话侧要用的会议摘要：只要结论和位置，不要把整份转写搬进上下文 */
export type MeetingBrief = {
  meetingId: string
  topic: string
  result: string
  minutesPath?: string
  endedAt: number
  turns: number
}

/**
 * 某条对话开过的会，按时间倒序。
 *
 * 这是「开完会回到对话」缺的那根线：之前聊天的上下文里没有任何会议内容，
 * 模型只能说「我看不到」。现在按 conversationId 找得到，就能直接引用结论。
 */
/** 纯函数：从记录里挑出这条对话的会议摘要（排序、去噪都在这里，方便离线断言） */
export function pickMeetingBriefs(records: MeetingRecord[], conversationId: string, limit = 2): MeetingBrief[] {
  if (!conversationId) return []
  return records
    .filter((record) =>
      record.status === 'concluded'
      && Boolean(record.result)
      && record.request.origin?.conversationId === conversationId)
    .sort((left, right) => (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt))
    .slice(0, Math.max(0, limit))
    .map((record) => ({
      meetingId: record.request.meetingId,
      topic: record.request.topic,
      result: record.result ?? '',
      minutesPath: record.minutesPath,
      endedAt: record.endedAt ?? record.startedAt,
      turns: record.turns,
    }))
}

export async function listMeetingBriefs(conversationId: string, limit = 2): Promise<MeetingBrief[]> {
  if (!conversationId) return []
  return pickMeetingBriefs(await loadMeetingRecords(), conversationId, limit)
}
