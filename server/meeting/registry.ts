import type {
  MeetingEvent,
  MeetingKind,
  MeetingLine,
  MeetingRequest,
  MeetingSnapshot,
  MeetingStatus,
  SseFrame,
} from '../../shared/protocol.ts'
import type { Question } from '../../shared/contracts.ts'
import { parseOpenItems } from './openItems.ts'
import { loadMeetingRecords, saveMeetingRecord } from '../meetingStore.ts'
import type { MeetingRecord } from '../meetingStore.ts'

/**
 * 会议注册表：事件缓冲、订阅、快照、落盘与恢复。
 *
 * 只管「会议现在是什么状态」和「谁在听」，不知道模型怎么调、话术怎么写。
 * 这样换存储（内存 → Redis）或换传输（SSE → WebSocket）都不用动状态机。
 */

const MAX_EVENTS = 3000

/* ───────────────────────── 注册表 ───────────────────────── */

export type StoredMeetingEvent = { seq: number; frame: SseFrame }
type Subscriber = (frame: SseFrame) => void

export type Meeting = {
  id: string
  request: MeetingRequest
  status: MeetingStatus
  /** 主持人判定的会议类型；还没判断时为 null */
  kind: MeetingKind | null
  startedAt: number
  endedAt?: number
  lastSeq: number
  events: StoredMeetingEvent[]
  subscribers: Set<Subscriber>
  controller: AbortController
  round: number
  turns: number
  lines: MeetingLine[]
  question: Question | null
  result: string | null
  /** 纪要落盘位置：会议一收尾就写，不等用户点导出 */
  minutesPath?: string
  speaking: string | null
  error?: string
  transcript: { roleId: string; name: string; text: string }[]
  /** 等待用户回答时的挂起点；恢复时由 answer 唤醒 */
  pending: { question: Question; resolve: (answer: string) => void } | null
}

export function createMeetingRegistry() {
  const meetings = new Map<string, Meeting>()
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const serialize = (id: string): MeetingRecord | null => {
    const meeting = meetings.get(id)
    if (!meeting) return null
    return {
      version: 1,
      request: meeting.request,
      status: meeting.status,
      kind: meeting.kind,
      round: meeting.round,
      turns: meeting.turns,
      lines: meeting.lines,
      transcript: meeting.transcript,
      question: meeting.question,
      result: meeting.result,
      minutesPath: meeting.minutesPath,
      error: meeting.error,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
    }
  }

  /**
   * 只在「结构性变化」时落盘（发言、提问、回答、结论），不跟 seat.delta。
   * 每个 token 都写一次文件，磁盘会被打爆。
   */
  const scheduleSave = (id: string) => {
    const existing = saveTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      saveTimers.delete(id)
      const record = serialize(id)
      if (record) void saveMeetingRecord(record).catch(() => { /* 落盘失败不影响会议进行 */ })
    }, 400)
    /* 不让落盘定时器把进程吊住 */
    timer.unref?.()
    saveTimers.set(id, timer)
  }

  const create = (request: MeetingRequest): Meeting => {
    const meeting: Meeting = {
      id: request.meetingId,
      request,
      status: 'pending',
      kind: null,
      startedAt: Date.now(),
      lastSeq: 0,
      events: [],
      subscribers: new Set(),
      controller: new AbortController(),
      round: 0,
      turns: 0,
      lines: [],
      question: null,
      result: null,
      speaking: null,
      transcript: [],
      pending: null,
    }
    meetings.set(meeting.id, meeting)
    return meeting
  }

  const get = (id: string) => meetings.get(id)

  /** 广播一条会议事件。终态之后一律丢弃。 */
  const emit = (id: string, event: MeetingEvent) => {
    const meeting = meetings.get(id)
    if (!meeting) return
    if (meeting.status === 'concluded' || meeting.status === 'cancelled' || meeting.status === 'failed') return

    meeting.lastSeq += 1
    const frame: SseFrame = {
      kind: 'meeting',
      event: { seq: meeting.lastSeq, ts: Date.now(), meetingId: id, round: meeting.round, ...event },
    }
    meeting.events.push({ seq: meeting.lastSeq, frame })
    if (meeting.events.length > MAX_EVENTS) meeting.events.splice(0, meeting.events.length - MAX_EVENTS)
    meeting.subscribers.forEach((send) => send(frame))
  }

  const pushLine = (id: string, line: Omit<MeetingLine, 'id'>) => {
    const meeting = meetings.get(id)
    if (!meeting) return
    meeting.lines.push({ ...line, id: `${line.roleId}-${meeting.lines.length}` })
    scheduleSave(id)
  }

  const finish = (id: string, status: MeetingStatus, payload?: { result?: string; error?: string; minutesPath?: string }) => {
    const meeting = meetings.get(id)
    if (!meeting) return
    if (meeting.status === 'concluded' || meeting.status === 'cancelled' || meeting.status === 'failed') return
    meeting.status = status
    meeting.endedAt = Date.now()
    if (payload?.result !== undefined) meeting.result = payload.result
    if (payload?.error !== undefined) meeting.error = payload.error
    if (payload?.minutesPath !== undefined) meeting.minutesPath = payload.minutesPath
    meeting.speaking = null
    meeting.subscribers.clear()
    scheduleSave(id)
  }

  const subscribe = (id: string, from: number, send: Subscriber): (() => void) => {
    const meeting = meetings.get(id)
    if (!meeting) return () => {}
    for (const item of meeting.events) {
      if (item.seq > from) send(item.frame)
    }
    if (meeting.status === 'concluded' || meeting.status === 'cancelled' || meeting.status === 'failed') {
      return () => {}
    }
    meeting.subscribers.add(send)
    return () => meeting.subscribers.delete(send)
  }

  const snapshot = (id: string): MeetingSnapshot | undefined => {
    const meeting = meetings.get(id)
    if (!meeting) return undefined
    return {
      meetingId: meeting.id,
      topic: meeting.request.topic,
      origin: meeting.request.origin,
      seats: meeting.request.seats,
      status: meeting.status,
      kind: meeting.kind,
      round: meeting.round,
      turns: meeting.turns,
      speaking: meeting.speaking,
      lines: meeting.lines,
      question: meeting.question,
      result: meeting.result,
      openItems: meeting.result ? parseOpenItems(meeting.result) : undefined,
      minutesPath: meeting.minutesPath,
      lastSeq: meeting.lastSeq,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
      error: meeting.error,
    }
  }

  const cancel = (id: string) => {
    const meeting = meetings.get(id)
    if (!meeting) return
    meeting.controller.abort()
    meeting.pending?.resolve('')
    meeting.pending = null
    meeting.result = meeting.result ?? '会议已由你提前结束，已发言的部分保留在记录里。'
    /* 先广播再收尾：finish 会把 status 置成终态，之后 emit 一律被丢弃 */
    emit(id, { type: 'meeting.concluded', summary: meeting.result })
    finish(id, 'cancelled', { result: meeting.result })
  }

  /** 回答主持人的提问：唤醒挂起的循环。interruptId 一次性消费，重复提交无效。 */
  const answer = (id: string, answerText: string): boolean => {
    const meeting = meetings.get(id)
    if (!meeting || !meeting.pending) return false
    const pending = meeting.pending
    meeting.pending = null
    meeting.question = null
    meeting.status = 'running'
    pending.resolve(answerText)
    return true
  }

  const prune = () => {
    const finished = [...meetings.values()]
      .filter((meeting) => meeting.status !== 'running' && meeting.status !== 'waiting_input' && meeting.status !== 'pending')
    finished
      .sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0))
      .slice(0, Math.max(0, finished.length - 20))
      .forEach((meeting) => meetings.delete(meeting.id))
  }

  /** 列表只给定位信息，不返回全文 —— 界面靠快照拉详情 */
  const list = () => [...meetings.values()].map((meeting) => ({
    meetingId: meeting.id,
    topic: meeting.request.topic,
    status: meeting.status,
    turns: meeting.turns,
    lastSeq: meeting.lastSeq,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt,
  }))

  /** 从落盘记录恢复。running 的会议已经断了，标成 failed 而不是假装还在跑。 */
  const restore = (record: MeetingRecord): Meeting => {
    const interrupted = record.status === 'running' || record.status === 'pending'
    const meeting: Meeting = {
      id: record.request.meetingId,
      request: record.request,
      status: interrupted ? 'failed' : record.status,
      kind: record.kind ?? null,
      startedAt: record.startedAt,
      endedAt: record.endedAt ?? Date.now(),
      lastSeq: 0,
      events: [],
      subscribers: new Set(),
      controller: new AbortController(),
      round: record.round,
      turns: record.turns,
      lines: record.lines,
      question: record.status === 'waiting_input' ? record.question : null,
      result: record.result,
      speaking: null,
      error: interrupted ? '服务重启，会议中断。已发言的部分保留。' : record.error,
      transcript: record.transcript,
      pending: null,
    }
    meetings.set(meeting.id, meeting)
    return meeting
  }

  const restoreAll = async (): Promise<number> => {
    const records = await loadMeetingRecords()
    records.forEach(restore)
    return records.length
  }

  /**
   * 恢复等待中的会议：服务重启后 pending 是空的，answer 唤不醒任何人。
   * 这里把回答直接写进转写，由调用方重新拉起 driveMeeting。
   */
  const recordAnswer = (id: string, answerText: string): boolean => {
    const meeting = meetings.get(id)
    if (!meeting || meeting.status !== 'waiting_input') return false
    meeting.question = null
    meeting.status = 'running'
    meeting.transcript.push({ roleId: 'you', name: '你', text: answerText })
    pushLine(id, { roleId: 'you', name: '你', round: meeting.round, kind: 'answer', text: answerText })
    return true
  }

  return {
    create, get, emit, pushLine, finish, subscribe, snapshot, cancel, answer,
    prune, list, restoreAll, recordAnswer,
  }
}

export type MeetingRegistry = ReturnType<typeof createMeetingRegistry>

