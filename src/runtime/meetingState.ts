import type { MeetingEvent, MeetingKind, MeetingSnapshot } from '../../shared/protocol'

/**
 * 会议界面状态与投影。
 *
 * 和对话一样：界面不认识模型，只认事件。所有状态变化都从 `applyMeetingEvent`
 * 走一遍，组件只负责画。这样刷新恢复、断线补放、多端同看用的是同一套逻辑。
 */

export type MeetingLine = {
  id: string
  roleId: string
  name: string
  round: number
  text: string
  kind: 'talk' | 'ask' | 'answer' | 'result'
  /** 提炼后的要点。主区域只显示它，全文留在右侧栏 */
  digest?: string
  /** 开场独立判断：没看过别人的发言。界面标出来，用户才知道哪几条是各自想的 */
  independent?: boolean
  /** 这一轮查证过什么；空表示没查，界面标「未查证」 */
  evidence?: { tool: string; ok: boolean }[]
}

export type MeetingState = {
  /** 服务端会议 id；为 null 表示还没开过 */
  meetingId: string | null
  topic: string
  /** 从哪条对话开的会；结论要回到那里 */
  origin?: { conversationId: string; entryId?: string }
  seats: string[]
  /** 主持人判定的会议类型；未判定时为 null */
  kind: MeetingKind | null
  round: number
  speaking: string | null
  running: boolean
  /** 主持人正在判断下一步（不流式，几秒钟，必须给个反馈） */
  hostThinking: boolean
  log: MeetingLine[]
  asking: null | { question: string; options: string[] }
  result: string | null
  /** 结论里的未决项：有负责人和截止，散会后有人认领 */
  openItems?: { text: string; owner?: string; due?: string }[]
  /** 纪要落盘位置：会议一收尾服务端就写好了 */
  minutesPath?: string
  /** 当前发言的实时文本；发言结束时并入 log 并清空 */
  streaming: null | { roleId: string; text: string }
  error: string | null
}

export const initialMeeting: MeetingState = {
  meetingId: null,
  topic: '',
  seats: ['host', 'architect', 'implementer', 'reviewer'],
  kind: null,
  round: 0,
  speaking: null,
  running: false,
  hostThinking: false,
  log: [],
  asking: null,
  result: null,
  streaming: null,
  error: null,
}

export function applyMeetingEvent(state: MeetingState, event: MeetingEvent): MeetingState {
  switch (event.type) {
    case 'meeting.started':
      return { ...state, running: true, hostThinking: false, topic: event.topic }

    case 'meeting.kind':
      return { ...state, kind: event.kind }

    case 'host.thinking':
      /* 主持人的判断不流式，只给一个「在思考」的提示 */
      return { ...state, hostThinking: true }

    case 'seat.thinking':
      return {
        ...state,
        hostThinking: false,
        running: true,
        speaking: event.roleId,
        round: event.round,
        streaming: { roleId: event.roleId, text: '' },
      }

    case 'seat.delta': {
      if (!state.streaming) return state
      return { ...state, streaming: { ...state.streaming, text: state.streaming.text + event.text } }
    }

    case 'seat.spoke': {
      const line: MeetingLine = {
        id: `${event.roleId}-${event.round}`,
        roleId: event.roleId,
        name: event.name,
        round: event.round,
        kind: 'talk',
        text: event.text,
        digest: event.digest,
        independent: event.independent,
        evidence: event.evidence,
      }
      return {
        ...state,
        speaking: null,
        streaming: null,
        round: event.round,
        log: [...state.log, line],
      }
    }

    case 'host.decided':
      return { ...state, hostThinking: false }

    case 'meeting.question':
      return {
        ...state,
        asking: {
          question: event.question.text,
          options: event.question.options.map((option) => option.label),
        },
        running: false,
        hostThinking: false,
        speaking: null,
        streaming: null,
        log: [...state.log, {
          id: event.question.id,
          roleId: 'host',
          name: '主持人',
          round: state.round,
          kind: 'ask',
          text: event.question.text,
        }],
      }

    case 'meeting.concluded':
      return {
        ...state,
        running: false,
        hostThinking: false,
        speaking: null,
        streaming: null,
        asking: null,
        result: event.summary,
        openItems: event.openItems,
        minutesPath: event.minutesPath,
        log: [...state.log, {
          id: `result-${state.log.length}`,
          roleId: 'host',
          name: '主持人',
          round: state.round,
          kind: 'result',
          text: '以上是本次结论，已写入会议记录。',
        }],
      }

    case 'meeting.failed':
      return {
        ...state,
        running: false,
        hostThinking: false,
        speaking: null,
        streaming: null,
        error: event.message,
      }

    default:
      return state
  }
}

/** 从服务端快照恢复：刷新页面、切走视图再回来都走这条路 */
export function fromMeetingSnapshot(snapshot: MeetingSnapshot): MeetingState {
  return {
    meetingId: snapshot.meetingId,
    topic: snapshot.topic,
    origin: snapshot.origin,
    /* 服务端的 seats 不含主持人，界面这边补上 */
    seats: ['host', ...snapshot.seats.map((seat) => seat.id)],
    kind: snapshot.kind,
    round: snapshot.round,
    speaking: snapshot.speaking,
    running: snapshot.status === 'running' || snapshot.status === 'waiting_input' || snapshot.status === 'pending',
    hostThinking: false,
    log: snapshot.lines,
    asking: snapshot.question
      ? { question: snapshot.question.text, options: snapshot.question.options.map((option) => option.label) }
      : null,
    result: snapshot.result,
    openItems: snapshot.openItems,
    minutesPath: snapshot.minutesPath,
    streaming: null,
    error: snapshot.error ?? null,
  }
}
