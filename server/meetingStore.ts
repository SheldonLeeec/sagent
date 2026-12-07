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
