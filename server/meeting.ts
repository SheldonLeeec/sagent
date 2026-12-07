import type { ErrorCode, Question } from '../shared/contracts.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  HostDecision,
  MeetingEvent,
  MeetingLine,
  MeetingRequest,
  MeetingSnapshot,
  MeetingStatus,
  SseFrame,
} from '../shared/protocol.ts'
import type { ModelClient } from './model.ts'
import { ModelError } from './model.ts'
import type { ProviderRecord } from './config.ts'
import { scrub } from './config.ts'
import { loadMeetingRecords, saveMeetingRecord } from './meetingStore.ts'
import type { MeetingRecord } from './meetingStore.ts'

/**
 * 会议室：多个角色围绕一个议题轮流发言，主持人判断何时收敛。
 *
 * 三条设计决定（对应 ROADMAP 阶段二）：
 * 1. **一个会议一条 SSE 流**，不是每次发言一条。seq 在会议内单调递增，
 *    刷新、断线、多端同看共用一套补放机制。
 * 2. **每个发言是一次独立的模型调用**，只带「议题 + 此前发言 + 自己的任务」，
 *    不带工具 —— 第一版要的是观点质量，不是让会议变成工具调用秀。
 * 3. **主持人只做判断，不发表观点**。它的输出是结构化的 HostDecision，
 *    对应 Magentic-One 的 progress ledger 五问。判断过程要露给用户看，
 *    否则「为什么是他发言」永远是个谜。
 */

const HOST_ID = 'host'
const HOST_NAME = '主持人'
/* 6 次发言大约 60–90 秒：再长用户会失去耐心，再短讨论不透 */
const DEFAULT_MAX_TURNS = 6
const DEFAULT_WALL_CLOCK = 10 * 60 * 1000
const MAX_TRANSCRIPT_CHARS = 16_000
const MAX_EVENTS = 3000

/* ───────────────────────── 纯逻辑：可离线断言 ───────────────────────── */

export type Seat = { id: string; name: string; brief?: string }

/**
 * 解析主持人的 JSON。模型经常把 JSON 包在 ```json 里，或在前后加一句解释，
 * 所以不能直接 JSON.parse。解析失败时返回一个安全的默认决定 ——
 * 宁可让会议继续一轮，也不要因为格式问题整场崩掉。
 */
export function parseDecision(raw: string, seats: Seat[], fallbackNext: string | null): HostDecision {
  const text = raw.replace(/```(?:json)?/gi, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : ''

  let parsed: Record<string, unknown> = {}
  if (body) {
    try {
      const candidate: unknown = JSON.parse(body)
      if (candidate && typeof candidate === 'object') parsed = candidate as Record<string, unknown>
    } catch {
      /* 走默认 */
    }
  }

  const ids = new Set(seats.map((seat) => seat.id))
  const converged = parsed.converged === true
  const rawNext = typeof parsed.next === 'string' ? parsed.next : null
  /* 已收敛就忽略 next：模型常会既说收敛又点一个人，留着会让界面显示「下一个是评审员」 */
  const next = converged ? null : (rawNext && ids.has(rawNext) ? rawNext : fallbackNext)

  const askRaw = parsed.ask
  let ask: HostDecision['ask'] = null
  if (askRaw && typeof askRaw === 'object') {
    const record = askRaw as Record<string, unknown>
    const text = typeof record.text === 'string' ? record.text.trim() : ''
    const options = Array.isArray(record.options)
      ? record.options.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : []
    if (text) ask = { text, options }
  }

  return {
    converged,
    next,
    instruction: typeof parsed.instruction === 'string' ? parsed.instruction.trim() : '',
    reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
    missing: Array.isArray(parsed.missing)
      ? parsed.missing.filter((item): item is string => typeof item === 'string')
      : [],
    ask,
  }
}

function transcriptText(transcript: { name: string; text: string }[]): string {
  if (!transcript.length) return '（还没有人发言）'
  return transcript.map((line, index) => `[${index + 1}] ${line.name}：${line.text}`).join('\n\n')
}

export function buildSeatSystem(seat: Seat, topic: string, brief?: string): string {
  return [
    `你是「${seat.name}」，正在参加一场多人圆桌会议。`,
    seat.brief ? `你的职责：${seat.brief}` : '',
    '',
    brief ? `项目背景（供你判断用，不要在发言里复述）：${brief}` : '',
    brief ? '' : '',
    `会议议题：${topic}`,
    '',
    '发言规则：',
    '- 直接给判断和理由，不要客套，不要复述别人说过的话',
    '- 只谈你职责范围内的事，把别的领域留给别人',
    '- 有具体依据就说依据；没有就说「我不确定」，不要编',
    '- 250 字以内，需要分点时用短列表',
  ].filter(Boolean).join('\n')
}

export function buildHostSystem(topic: string, seats: Seat[], brief?: string): string {
  const roster = seats.map((seat) => `- ${seat.id}：${seat.name}${seat.brief ? `（${seat.brief}）` : ''}`).join('\n')
  return [
    '你是会议主持人。你不发表自己的观点，只做判断和调度。',
    '',
    `会议议题：${topic}`,
    brief ? `项目背景（供你判断用，不要在输出里复述）：${brief}` : '',
    brief ? '' : '',
    '与席：',
    roster,
    '',
    '每轮按这五个问题自问：',
    '1. 议题解决了吗？',
    '2. 最近的发言在原地打转吗（只是换个说法重复）？',
    '3. 最近一条有实质新信息吗？',
    '4. 下一个该谁说？给他什么具体指令？',
    '5. 还缺什么？',
    '',
    '只输出一个 JSON 对象，不要任何解释文字、不要代码围栏：',
    '{"converged":false,"next":"角色id","instruction":"给下一个人的具体指令",',
    ' "reason":"为什么这么安排（一句话）","missing":["还缺的信息"],',
    ' "ask":null}',
    '',
    '规则：',
    `- next 必须是以下 id 之一：${seats.map((seat) => seat.id).join(', ')}`,
    '- 连续两条发言都没有新增论据，就判定收敛（converged=true，next=null）',
    '- 只有当「缺的信息只有用户本人知道」时，才把 ask 填成 {"text":"问题","options":["选项A","选项B"]}；',
    '  能从讨论中推出来的，不要问用户',
    '- 已经说过的事不要让人再说一遍',
  ].join('\n')
}

export function buildConcludePrompt(topic: string): string {
  return [
    `议题：${topic}`,
    '',
    '基于上面的讨论，写出会议结论。要求：',
    '- 3–5 条可执行条目，每条一句话，按执行顺序排列',
    '- 有分歧就写清分歧点和各自理由，不要假装一致',
    '- 不要复述讨论过程，不要客套',
    '- 直接给结论正文，不要加「结论：」这样的前缀',
  ].join('\n')
}

/**
 * 读一段项目背景喂给会议。
 *
 * 没有它，模型只能凭议题的字面意思猜 —— 实测「给 Sagent 加会议室功能」
 * 会被理解成「会议室预订系统」，整个讨论跑偏。README 的首段是成本最低的
 * 项目自述，比文件树有用得多。
 */
export async function readProjectBrief(dir: string): Promise<string> {
  try {
    const raw = await readFile(join(dir, 'README.md'), 'utf8')
    const plain = raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/^#+\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
    return plain.slice(0, 800)
  } catch {
    return ''
  }
}

/* ───────────────────────── 注册表 ───────────────────────── */

export type StoredMeetingEvent = { seq: number; frame: SseFrame }
type Subscriber = (frame: SseFrame) => void

export type Meeting = {
  id: string
  request: MeetingRequest
  status: MeetingStatus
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
      round: meeting.round,
      turns: meeting.turns,
      lines: meeting.lines,
      transcript: meeting.transcript,
      question: meeting.question,
      result: meeting.result,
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

  const finish = (id: string, status: MeetingStatus, payload?: { result?: string; error?: string }) => {
    const meeting = meetings.get(id)
    if (!meeting) return
    if (meeting.status === 'concluded' || meeting.status === 'cancelled' || meeting.status === 'failed') return
    meeting.status = status
    meeting.endedAt = Date.now()
    if (payload?.result !== undefined) meeting.result = payload.result
    if (payload?.error !== undefined) meeting.error = payload.error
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
      seats: meeting.request.seats,
      status: meeting.status,
      round: meeting.round,
      turns: meeting.turns,
      speaking: meeting.speaking,
      lines: meeting.lines,
      question: meeting.question,
      result: meeting.result,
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

/* ───────────────────────── 状态机 ───────────────────────── */

type DriveContext = {
  registry: MeetingRegistry
  meetingId: string
  provider: ProviderRecord
  apiKey: string
  client: ModelClient
}

async function collect(
  ctx: DriveContext,
  messages: { role: 'system' | 'user'; content: string }[],
  signal: AbortSignal,
  onDelta?: (text: string) => void,
): Promise<{ text: string; tokens: number; ms: number }> {
  const startedAt = Date.now()
  let text = ''
  let tokens = 0
  for await (const chunk of ctx.client.stream({
    baseUrl: ctx.provider.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.registry.get(ctx.meetingId)!.request.model,
    messages,
    temperature: 0.6,
    signal,
  })) {
    if (chunk.type === 'text') {
      text += chunk.text
      onDelta?.(chunk.text)
    } else if (chunk.type === 'usage') {
      tokens += chunk.inputTokens + chunk.outputTokens
    }
  }
  return { text: text.trim(), tokens, ms: Date.now() - startedAt }
}

/**
 * 驱动一场会议。串行推进：主持人派活 → 座位发言 → 主持人判断 → 循环。
 *
 * 三条硬约束：
 * 1. 发言次数上限（maxTurns），到顶强制收敛，不会无限开；
 * 2. 墙钟上限，超时按失败收尾并保留已发言内容；
 * 3. 取消立即生效，已发言的部分不丢。
 */
export async function driveMeeting(ctx: DriveContext): Promise<void> {
  const { registry, meetingId } = ctx
  const meeting = registry.get(meetingId)
  if (!meeting) return

  const { request } = meeting
  const seats: Seat[] = request.seats.map((seat) => ({ id: seat.id, name: seat.name, brief: seat.brief }))
  const seatById = new Map(seats.map((seat) => [seat.id, seat]))
  const maxTurns = Math.max(2, request.maxTurns ?? DEFAULT_MAX_TURNS)
  const wallClock = Math.max(30_000, request.budget?.maxWallClockMs ?? DEFAULT_WALL_CLOCK)
  const startedAt = Date.now()
  const signal = meeting.controller.signal

  const speakRound = () => { meeting.round += 1; return meeting.round }
  const brief = await readProjectBrief(request.workspaceDir).catch(() => '')

  try {
    meeting.status = 'running'
    /* 恢复的会议已经开过场了，不要重放「议题」那一行 */
    const resumed = meeting.transcript.length > 0 || meeting.turns > 0
    if (!resumed) {
      registry.emit(meetingId, { type: 'meeting.started', topic: request.topic, seats: seats.map((seat) => seat.id) })
      registry.pushLine(meetingId, { roleId: HOST_ID, name: HOST_NAME, round: 0, kind: 'talk', text: `议题：${request.topic}` })
    }

    let decision = await askHost(ctx, seats, brief, signal)

    /* 主持人开场也算一次判断：如果它一上来就说「不用讨论」，直接收敛 */
    while (true) {
      if (signal.aborted) return
      if (Date.now() - startedAt > wallClock) {
        /* 先广播终态再收尾：finish 会把 status 置成终态，之后 emit 一律被丢弃 */
        registry.emit(meetingId, { type: 'meeting.failed', code: 'timeout', message: '超出会议时长上限，已中止' })
        registry.finish(meetingId, 'failed', { error: `超出会议时长上限（${Math.round(wallClock / 60000)} 分钟）` })
        return
      }

      if (decision.converged || meeting.turns >= maxTurns) {
        if (meeting.turns >= maxTurns && !decision.converged) {
          /* 到顶就停，不再多问一次主持人 —— 那一次调用必然是「继续」，纯浪费 */
          registry.emit(meetingId, {
            type: 'host.decided',
            decision: { ...decision, converged: true, next: null, reason: `达到 ${maxTurns} 次发言上限，进入收敛` },
          })
        }
        break
      }

      if (decision.ask) {
        const question: Question = {
          id: `${meetingId}-q${meeting.lastSeq + 1}`,
          taskId: meetingId,
          text: decision.ask.text,
          options: decision.ask.options.map((label, index) => ({ id: `opt-${index}`, label })),
          allowOther: true,
        }
        meeting.question = question
        meeting.status = 'waiting_input'
        registry.emit(meetingId, { type: 'meeting.question', question })
        registry.pushLine(meetingId, { roleId: HOST_ID, name: HOST_NAME, round: meeting.round, kind: 'ask', text: question.text })

        const answer = await new Promise<string>((resolve) => { meeting.pending = { question, resolve } })
        if (signal.aborted) return

        registry.pushLine(meetingId, { roleId: 'you', name: '你', round: meeting.round, kind: 'answer', text: answer })
        meeting.transcript.push({ roleId: 'you', name: '你', text: answer })
        decision = await askHost(ctx, seats, brief, signal)
        registry.emit(meetingId, { type: 'host.decided', decision })
        continue
      }

      const seat = decision.next ? seatById.get(decision.next) : null
      if (!seat) {
        /* 主持人给了不存在的角色：退回第一个没发过言的座位，避免空转 */
        const spoken = new Set(meeting.transcript.map((line) => line.roleId))
        const fallback = seats.find((item) => !spoken.has(item.id)) ?? seats[0]
        if (!fallback) break
        decision = { ...decision, next: fallback.id, instruction: decision.instruction || '请就议题给出你的判断' }
      }

      const speaker = seatById.get(decision.next!)!
      const round = speakRound()
      meeting.speaking = speaker.id
      registry.emit(meetingId, { type: 'seat.thinking', roleId: speaker.id, instruction: decision.instruction, round })

      const spoken = await collect(
        ctx,
        [
          { role: 'system', content: buildSeatSystem(speaker, request.topic, brief) },
          { role: 'user', content: seatPrompt(request.topic, decision.instruction, meeting.transcript) },
        ],
        signal,
        (delta) => registry.emit(meetingId, { type: 'seat.delta', roleId: speaker.id, text: delta }),
      )

      const said = spoken.text || '（没有说出内容）'
      meeting.speaking = null
      meeting.turns += 1
      meeting.transcript.push({ roleId: speaker.id, name: speaker.name, text: said })
      registry.pushLine(meetingId, { roleId: speaker.id, name: speaker.name, round, kind: 'talk', text: said })
      registry.emit(meetingId, {
        type: 'seat.spoke',
        roleId: speaker.id,
        name: speaker.name,
        text: said,
        round,
        spend: { tokens: spoken.tokens, ms: spoken.ms },
      })

      /* 转写太长会挤爆上下文：只保留最近的部分，早期内容靠结论承载 */
      if (meeting.transcript.reduce((sum, line) => sum + line.text.length, 0) > MAX_TRANSCRIPT_CHARS) {
        meeting.transcript.splice(0, Math.ceil(meeting.transcript.length / 2))
      }

      if (meeting.turns >= maxTurns) {
        registry.emit(meetingId, {
          type: 'host.decided',
          decision: { converged: true, next: null, instruction: '', reason: `达到 ${maxTurns} 次发言上限，进入收敛`, missing: [], ask: null },
        })
        break
      }

      decision = await askHost(ctx, seats, brief, signal)
      registry.emit(meetingId, { type: 'host.decided', decision })
    }

    /* 收敛：让主持人把讨论压成可执行的结论 */
    const conclusion = await collect(
      ctx,
      [
        {
          role: 'system',
          content: buildSeatSystem({ id: HOST_ID, name: HOST_NAME, brief: '收敛议题、产出结论' }, request.topic, brief),
        },
        { role: 'user', content: `${transcriptText(meeting.transcript)}\n\n${buildConcludePrompt(request.topic)}` },
      ],
      signal,
    )

    meeting.result = conclusion.text || '（讨论结束，但没有形成明确结论）'
    registry.pushLine(meetingId, { roleId: HOST_ID, name: HOST_NAME, round: meeting.round, kind: 'result', text: meeting.result })
    registry.emit(meetingId, { type: 'meeting.concluded', summary: meeting.result })
    registry.finish(meetingId, 'concluded', { result: meeting.result })
  } catch (error) {
    if (signal.aborted) {
      registry.finish(meetingId, 'cancelled')
      return
    }
    const code: ErrorCode = error instanceof ModelError ? error.code : 'internal'
    const message = scrub(error instanceof Error ? error.message : String(error))
    registry.emit(meetingId, { type: 'meeting.failed', code, message })
    registry.finish(meetingId, 'failed', { error: message })
  }
}

function seatPrompt(topic: string, instruction: string, transcript: { name: string; text: string }[]): string {
  return [
    `议题：${topic}`,
    '',
    instruction ? `主持人给你的任务：${instruction}` : '主持人没有给具体任务，请就议题给出你的判断。',
    '',
    '此前发言：',
    transcriptText(transcript),
    '',
    '现在轮到你发言。',
  ].join('\n')
}

/** 让主持人做一次判断。它的输出不流式展示（是一段 JSON），只在解析后广播。 */
async function askHost(ctx: DriveContext, seats: Seat[], brief: string, signal: AbortSignal): Promise<HostDecision> {
  const meeting = ctx.registry.get(ctx.meetingId)!
  const spoken = new Set(meeting.transcript.map((line) => line.roleId))
  const fallback = seats.find((seat) => !spoken.has(seat.id))?.id ?? seats[0]?.id ?? null

  /* 主持人判断要几秒且不流式，先告诉界面「在思考」，否则看起来像卡住 */
  ctx.registry.emit(ctx.meetingId, { type: 'host.thinking' })

  const raw = await collect(
    ctx,
    [
      { role: 'system', content: buildHostSystem(meeting.request.topic, seats, brief) },
      { role: 'user', content: `${transcriptText(meeting.transcript)}\n\n现在给出你的判断（只输出 JSON）。` },
    ],
    signal,
  )

  return parseDecision(raw.text, seats, fallback)
}
