import type { Budget, Question, RunEvent, TaskResult } from './contracts.ts'

/**
 * 线协议：客户端与服务端共用的唯一真相。
 *
 * 设计参照 docs/PRIOR-ART.md 第 10 节：
 * - 事件带信封（seq / ts / runId / 血缘），断线能补放
 * - 中断是正常终态，恢复用新 run 带 resume
 * - 工具调用与结果分开，状态增量同步走 state 通道
 *
 * 本地与线上的区别只有一个 baseURL，协议本身不变。
 */

export const PROTOCOL_VERSION = 1

export type ChatTurn = { role: 'user' | 'assistant'; text: string }

export type AttachmentRef = { id: string; name: string; kind: 'image' | 'file' }

/**
 * provider 的元数据留在客户端（用户可改），服务端只拿它去解析密钥：
 * 先查设置页存的，再查 keyEnv 指向的环境变量。
 */
export type ProviderConfig = {
  id: string
  baseUrl: string
  model: string
  keyEnv?: string
}

export type RunRequest = {
  protocol: number
  runId: string
  /** 会话 / 工作流实例，跨多次 run 连续 */
  threadId: string
  /** 血缘：重新生成、分支、子任务 */
  parentRunId?: string
  workspaceId: string
  conversationId: string
  roleId: string
  provider: ProviderConfig
  goal: string
  history: ChatTurn[]
  /** 回答上一次的 interrupt */
  resume?: { interruptId: string; answer: string }[]
  attachments?: AttachmentRef[]
  budget?: Partial<Budget>
}

/** 所有事件共用的信封 */
export type Envelope = {
  /** 单调递增，断线重连与去重都靠它 */
  seq: number
  ts: number
  runId: string
  parentRunId?: string
  /** 哪个子 agent 产生的；缺省表示属于父 */
  subagentRunId?: string
  /** 本事件由哪条事件触发，tool.result 指回 tool.call */
  cause?: string
}

export type JsonPatch = { op: 'add' | 'remove' | 'replace'; path: string; value?: unknown }[]

export type MeetingEvent =
  | { type: 'meeting.started'; topic: string; seats: string[] }
  | { type: 'meeting.round'; round: number }
  | { type: 'seat.spoke'; roleId: string; text: string }
  | { type: 'meeting.concluded'; summary: string }

export type ErrorCode =
  | 'auth' | 'rate_limit' | 'context_overflow'
  | 'tool_denied' | 'timeout' | 'upstream' | 'cancelled'

export type SseFrame =
  | { kind: 'run'; event: Envelope & RunEvent }
  | { kind: 'meeting'; event: Envelope & MeetingEvent }
  | { kind: 'state'; event: Envelope & { type: 'snapshot' | 'delta'; patch?: JsonPatch } }
  | { kind: 'error'; event: Envelope & { code: ErrorCode; message: string; retryable: boolean } }

/** 服务端对一个 run 的对外快照 */
export type RunSnapshot = {
  runId: string
  threadId: string
  status: 'running' | 'waiting_input' | 'done' | 'failed' | 'cancelled'
  startedAt: number
  endedAt?: number
  lastSeq: number
  outcome?: { type: 'success'; result: TaskResult } | { type: 'interrupt'; interrupts: Question[] }
}

/** 密钥状态：只回「有没有」，永不回值 */
export type SecretsStatus = {
  /** 已存进本地服务配置的 provider id */
  stored: string[]
  /** 环境变量里已存在的名字，如 DEEPSEEK_API_KEY */
  env: string[]
}
