import type { Budget, ErrorCode, Question, RunEvent, TaskResult } from './contracts.ts'

export type { ErrorCode }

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
 * 服务端持有的 provider 视图（`GET /api/providers` 的返回形状）。
 * 客户端只读；地址与密钥都由服务端解析，运行请求里只传 id。
 */
export type ProviderConfig = {
  id: string
  name: string
  baseUrl: string
  models: string[]
  defaultModel: string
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
  /** 服务端按 id 解析 baseUrl 与密钥，并校验 model 属于该 provider */
  providerId: string
  model: string
  goal: string
  /** 工作区真实路径；服务端据此做路径监狱，工具只能在此之下活动 */
  workspaceDir: string
  /** 是否允许写入与执行，对应界面的「完全访问」 */
  fullAccess: boolean
  history: ChatTurn[]
  /** 恢复：指向被中断的那个 run；必须与 resume 同时出现或同时缺席 */
  resumeOf?: string
  /** 回答上一次的 interrupt，interruptId 一次性消费 */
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

/** `GET /api/providers` 的单项：配置 + 密钥状态。永不回密钥值。 */
export type ProviderView = ProviderConfig & {
  keyConfigured: boolean
  keySource: 'env' | 'config' | null
  /** 只给后四位，帮用户确认填的是哪一把 */
  keyHint?: string
}

/**
 * 测试连接的结果。**HTTP 状态永远是 200**，用 `ok` 区分业务结果 ——
 * 否则「密钥无效」和「我们自己的服务出错」都变成 401，前端分不清。
 */
export type ProviderTestResult = {
  ok: boolean
  latencyMs: number
  message: string
  code?: 'auth' | 'egress' | 'upstream' | 'timeout'
}
