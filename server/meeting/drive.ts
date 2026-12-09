import type { ErrorCode, Question } from '../../shared/contracts.ts'
import type { HostDecision } from '../../shared/protocol.ts'
import type { ModelClient } from '../model.ts'
import { ModelError } from '../model.ts'
import type { ProviderRecord } from '../config.ts'
import { scrub } from '../config.ts'
import type { MeetingRegistry } from './registry.ts'
import {
  buildConcludePrompt,
  buildHostSystem,
  buildSeatSystem,
  CONCLUDE_TEMPERATURE,
  extractDigest,
  HOST_TEMPERATURE,
  parseDecision,
  readProjectBrief,
  SEAT_TEMPERATURE,
  seatPrompt,
  transcriptText,
} from './prompts.ts'
import type { Seat } from './prompts.ts'
import { writeMinutes } from './minutes.ts'
import { collectWithTools } from './seatTools.ts'
import { parseOpenItems } from './openItems.ts'

/**
 * 会议状态机：主持人判断 → 派活 → 座位发言 → 再判断。
 *
 * 只依赖注册表接口与模型客户端，不直接读写文件、不碰 HTTP。
 * 三条硬约束都在这里执行：发言上限、墙钟、token 预算。
 */

const HOST_ID = 'host'
const HOST_NAME = '主持人'
/* 6 次发言大约 60–90 秒：再长用户会失去耐心，再短讨论不透 */
const DEFAULT_MAX_TURNS = 6
const DEFAULT_WALL_CLOCK = 10 * 60 * 1000
const MAX_TRANSCRIPT_CHARS = 16_000

/* ───────────────────────── 状态机 ───────────────────────── */

export type DriveContext = {
  registry: MeetingRegistry
  meetingId: string
  provider: ProviderRecord
  apiKey: string
  client: ModelClient
}

/**
 * 一次模型调用。
 *
 * 温度按用途分开：主持人是判断题，要稳定（CrewAI 实测 0.0–0.3 通过率 76%，
 * 0.6–0.9 只有 60%）；座位发言要一点发散，但也不能太飘。
 */
async function collect(
  ctx: DriveContext,
  messages: { role: 'system' | 'user'; content: string }[],
  signal: AbortSignal,
  options: { temperature?: number; onDelta?: (text: string) => void } = {},
): Promise<{ text: string; tokens: number; ms: number }> {
  const startedAt = Date.now()
  let text = ''
  let tokens = 0
  for await (const chunk of ctx.client.stream({
    baseUrl: ctx.provider.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.registry.get(ctx.meetingId)!.request.model,
    messages,
    temperature: options.temperature ?? 0.6,
    signal,
  })) {
    if (chunk.type === 'text') {
      text += chunk.text
      options.onDelta?.(chunk.text)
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

  /* 预算按整场累计：主持判断、发言、结论都算，重试与恢复共用这一份 */
  const tokenBudget = Math.max(10_000, request.budget?.maxTokens ?? 400_000)
  let spentTokens = 0

  const openWith = (seat: Seat) => {
    const done = new Set(meeting.transcript.filter((line) => line.roleId !== 'you').map((line) => line.roleId))
    return !done.has(seat.id)
  }

  try {
    meeting.status = 'running'
    /* 恢复的会议已经开过场了，不要重放「议题」那一行 */
    const resumed = meeting.transcript.length > 0 || meeting.turns > 0
    if (!resumed) {
      registry.emit(meetingId, { type: 'meeting.started', topic: request.topic, seats: seats.map((seat) => seat.id) })
      registry.pushLine(meetingId, { roleId: HOST_ID, name: HOST_NAME, round: 0, kind: 'talk', text: `议题：${request.topic}` })
    }

    const opening = await askHost(ctx, seats, brief, signal)
    spentTokens += opening.tokens
    let decision = opening.decision

    /* 主持人第一次判断会给出会议类型：辩论和评审的发言要求、结论结构完全不同 */
    let kind = decision.kind
    if (kind) {
      meeting.kind = kind
      registry.emit(meetingId, { type: 'meeting.kind', kind })
    }

    /* 主持人开场也算一次判断：如果它一上来就说「不用讨论」，直接收敛 */
    while (true) {
      if (signal.aborted) return
      if (Date.now() - startedAt > wallClock) {
        /* 先广播终态再收尾：finish 会把 status 置成终态，之后 emit 一律被丢弃 */
        registry.emit(meetingId, { type: 'meeting.failed', code: 'timeout', message: '超出会议时长上限，已中止' })
        registry.finish(meetingId, 'failed', { error: `超出会议时长上限（${Math.round(wallClock / 60000)} 分钟）` })
        return
      }

      /* 预算用满即止：maxTokens 是上限，不是「可以超一点」 */
      if (spentTokens >= tokenBudget) {
        registry.emit(meetingId, {
          type: 'host.decided',
          decision: { ...decision, converged: true, next: null, reason: `token 预算用尽（${spentTokens}），进入收敛` },
        })
        break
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
        const next = await askHost(ctx, seats, brief, signal, request.userAsk)
        spentTokens += next.tokens
        decision = next.decision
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

      /* 还没发过言的人走「独立判断」：看不到别人，避免一上来就被带跑 */
      const independent = openWith(speaker)
      registry.emit(meetingId, {
        type: 'seat.thinking',
        roleId: speaker.id,
        instruction: decision.instruction,
        round,
        independent,
      })

      /* 座位可以用只读工具查证：读工作区、抓网页。查过什么会记进 evidence，
         界面据此标「已查证 / 未查证」—— 不再让凭记忆的判断看起来像核实过。 */
      const spoken = await collectWithTools({
        client: ctx.client,
        provider: ctx.provider,
        apiKey: ctx.apiKey,
        model: request.model,
        messages: [
          { role: 'system', content: buildSeatSystem(speaker, request.topic, brief, kind) },
          {
            role: 'user',
            content: seatPrompt(request.topic, decision.instruction, independent ? [] : meeting.transcript, independent),
          },
        ],
        workspaceDir: request.workspaceDir,
        meetingId,
        signal,
        temperature: SEAT_TEMPERATURE,
        onDelta: (delta) => registry.emit(meetingId, { type: 'seat.delta', roleId: speaker.id, text: delta }),
      })
      spentTokens += spoken.tokens

      const said = spoken.text || '（没有说出内容）'
      meeting.speaking = null
      meeting.turns += 1
      meeting.transcript.push({ roleId: speaker.id, name: speaker.name, text: said })
      registry.pushLine(meetingId, {
        roleId: speaker.id, name: speaker.name, round, kind: 'talk', text: said, independent,
        digest: extractDigest(said),
        evidence: spoken.evidence.map((item) => ({ tool: item.tool, ok: item.ok })),
      })
      registry.emit(meetingId, {
        type: 'seat.spoke',
        roleId: speaker.id,
        name: speaker.name,
        text: said,
        round,
        independent,
        digest: extractDigest(said),
        spend: { tokens: spoken.tokens, ms: spoken.ms },
        evidence: spoken.evidence.map((item) => ({ tool: item.tool, ok: item.ok })),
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

      const next = await askHost(ctx, seats, brief, signal, request.userAsk)
      spentTokens += next.tokens
      decision = next.decision
      if (!kind && decision.kind) {
        kind = decision.kind
        meeting.kind = kind
        registry.emit(meetingId, { type: 'meeting.kind', kind })
      }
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
        { role: 'user', content: `${transcriptText(meeting.transcript)}\n\n${buildConcludePrompt(request.topic, kind, request.userAsk)}` },
      ],
      signal,
      { temperature: CONCLUDE_TEMPERATURE },
    )
    spentTokens += conclusion.tokens

    meeting.result = conclusion.text || '（讨论结束，但没有形成明确结论）'
    registry.pushLine(meetingId, { roleId: HOST_ID, name: HOST_NAME, round: meeting.round, kind: 'result', text: meeting.result })

    /* 纪要当场落盘：用户以前要手动点「导出」，文件进 Downloads，对话侧完全看不见。
       写失败不影响收尾 —— 丢的是文件，不是讨论本身。 */
    const minutesPath = await writeMinutes({
      meetingId,
      topic: request.topic,
      kind: kind ?? null,
      round: meeting.round,
      seats: [{ id: HOST_ID, name: HOST_NAME }, ...seats],
      lines: meeting.lines,
      result: meeting.result,
      workspaceDir: request.workspaceDir,
      fullAccess: request.fullAccess,
      endedAt: Date.now(),
    }).catch(() => undefined)

    registry.emit(meetingId, { type: 'meeting.concluded', summary: meeting.result, minutesPath, openItems: parseOpenItems(meeting.result) })
    registry.finish(meetingId, 'concluded', { result: meeting.result, minutesPath })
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

async function askHost(
  ctx: DriveContext,
  seats: Seat[],
  brief: string,
  signal: AbortSignal,
  userAsk?: string,
): Promise<{ decision: HostDecision; tokens: number }> {
  const meeting = ctx.registry.get(ctx.meetingId)!
  const spoken = new Set(meeting.transcript.filter((line) => line.roleId !== 'you').map((line) => line.roleId))
  /* 第一轮没人发过言时，优先信息型角色：先摆事实再谈方案，能少返工一轮 */
  const isInfo = (seat: Seat) => /调研|研究|分析|架构/.test(seat.name)
  const fallback = spoken.size === 0
    ? (seats.find(isInfo) ?? seats[0])?.id ?? null
    : (seats.find((seat) => !spoken.has(seat.id))?.id ?? seats[0]?.id ?? null)

  /* 主持人判断要几秒且不流式，先告诉界面「在思考」，否则看起来像卡住 */
  ctx.registry.emit(ctx.meetingId, { type: 'host.thinking' })

  const raw = await collect(
    ctx,
    [
      { role: 'system', content: buildHostSystem(meeting.request.topic, seats, brief, userAsk) },
      { role: 'user', content: `${transcriptText(meeting.transcript)}\n\n现在给出你的判断（只输出 JSON）。` },
    ],
    signal,
    { temperature: HOST_TEMPERATURE },
  )

  let decision = parseDecision(raw.text, seats, fallback)

  const lastSpoken = [...meeting.transcript].reverse().find((line) => line.roleId !== 'you')?.roleId
  if (!decision.converged && decision.next && decision.next === lastSpoken) {
    const alternatives = seats.filter((seat) => seat.id !== lastSpoken)
    const fresh = alternatives.find((seat) => !spoken.has(seat.id)) ?? alternatives[0]
    if (fresh) {
      decision = {
        ...decision,
        next: fresh.id,
        reason: `${decision.reason ? `${decision.reason}；` : ''}同一人不能连续发言，改派 ${fresh.name}`,
      }
    }
  }

  return { decision, tokens: raw.tokens }
}
