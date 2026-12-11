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

export type ChatTurn = { role: 'user' | 'assistant'; text: string; images?: string[] }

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
  /** 角色名与职责（界面上的原文），服务端放进 prompt，避免只认 id */
  roleName?: string
  roleBrief?: string
  /** 服务端按 id 解析 baseUrl 与密钥，并校验 model 属于该 provider */
  providerId: string
  model: string
  goal: string
  /** 工作区真实路径；服务端据此做路径监狱，工具只能在此之下活动 */
  workspaceDir: string
  /** 是否允许写入与执行，对应界面的「完全访问」 */
  fullAccess: boolean
  /**
   * 深度模式：deep 先给计划、改完自检、交付前自查；fast 只做事不铺垫。
   *
   * 缺省当 deep：客户端不传就是「要它想清楚」，简单问答靠 needsPlan 自动跳过计划。
   */
  depth?: 'fast' | 'deep'
  /** 角色花名册：模型据此判断「这次讨论缺不缺人」 */
  roster?: { id: string; name: string; group: string }[]
  history: ChatTurn[]
  /** 这一条消息附带的图片（/api/uploads 返回的 id）；模型看不到图，服务端会转成描述 */
  images?: string[]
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

/* ────────────────────────── 会议室 ────────────────────────── */

/* ────────────────────────── 工作流 ────────────────────────── */

export type WorkflowSeat = { id: string; name: string; brief?: string }
export type WorkflowRoleGap = { id: string; group: string; why: string }
export type WorkflowReview = { roleId: string; criterion: string }
export type WorkflowCheck =
  | { kind: 'changed'; path: string }
  | { kind: 'command'; command: string }
export type WorkflowArtifact = import('./contracts.ts').ArtifactRef & { content: string; taskId: string; path?: string }
export type WorkflowDecision = 'approve' | 'reject' | 'cancel' | 'timeout'
export type WorkflowGate = { id: string; taskId: string; text: string; expiresAt?: number; revision?: boolean }

export const WORKFLOW_TOKEN_BUDGET = 400_000

/**
 * 一次工作流执行。画布是图，执行是按波次线性推进：
 * 同一波次的节点并行，汇聚节点等齐上游，回环边把结果交回上游开下一轮。
 */
export type WorkflowRequest = {
  protocol: number
  runId: string
  workspaceId: string
  workflowId: string
  /** 用户给整个工作流的目标，每个节点都看得到 */
  goal: string
  blocks: {
    id: string; kind: string; roleId?: string; label: string; parentId?: string
    reviews?: WorkflowReview[]
    checks?: WorkflowCheck[]
    approvalPrompt?: string
    approvalTimeoutMs?: number
    instruction?: string
    readOnly?: boolean
    model?: string
    maxOutputTokens?: number
  }[]
  edges: import('./flow.ts').FlowEdgeLike[]
  startId: string | null
  /** 回环最多跑几轮 */
  rounds: number
  /** 角色表：服务端据此拼职责，不依赖客户端的角色数据 */
  roles: WorkflowSeat[]
  providerId: string
  model: string
  workspaceDir: string
  fullAccess: boolean
  budget?: Partial<Budget>
  maxConcurrency?: number
  maxNodeTokens?: number
  startFingerprint?: string
  source?: { conversationId: string; entryId?: string; roleName?: string; roleBrief?: string }
  revision?: number
}

export type WorkflowRevision = {
  reason: string
  blocks: WorkflowRequest['blocks']
  edges: WorkflowRequest['edges']
  reopen: string[]
}

/** 单个节点跑完的产出，界面按节点显示 */
export type NodeOutcome = {
  nodeId: string
  round: number
  status: 'done' | 'failed' | 'skipped'
  summary: string
  tokens: number
  ms: number
}

export type MeetingStatus = 'pending' | 'running' | 'waiting_input' | 'concluded' | 'cancelled' | 'failed'

/**
 * 会议类型。议题不一定是项目讨论 —— 也可能是辩论、产品选型、日常决定，
 * 主持人开场先归类，之后每个座位的发言要求和结论结构都跟着变。
 */
export type MeetingKind = 'review' | 'debate' | 'decision' | 'brainstorm' | 'planning'

/** 会议里的一条记录。talk 是发言，ask/answer 是提问与回答，result 是结论 */
export type MeetingLine = {
  id: string
  roleId: string
  name: string
  round: number
  kind: 'talk' | 'ask' | 'answer' | 'result'
  text: string
  /** 提炼后的要点（Markdown）。主区域只显示它，全文留给右侧栏 */
  digest?: string
  /** 这一轮查证过什么；空数组表示没查，界面标「未查证」 */
  evidence?: { tool: string; ok: boolean }[]
  /** 开场独立判断：没看过别人的发言。要落进快照，否则刷新后这个信息就丢了 */
  independent?: boolean
}

/**
 * 主持人每一轮的决定。对应 Magentic-One 的 progress ledger 五问：
 * 完成了吗 / 在原地打转吗 / 有实质进展吗 / 下一个该谁 / 给他什么指令。
 */
export type HostDecision = {
  converged: boolean
  /** 下一个发言者；收敛时为 null */
  next: string | null
  /** 给下一个发言者的具体指令 */
  instruction: string
  /** 为什么这么安排（展示给用户，让调度可核对） */
  reason: string
  /** 还缺什么（收敛时用于生成结论的骨架） */
  missing: string[]
  /** 需要人拍板时非空 */
  ask: { text: string; options: string[] } | null
  /** 会议类型。第一次判断时给出，之后可以省略 */
  kind?: MeetingKind
  /** 给下一个人的立场提示，辩论类必填（支持方 / 反对方 / 中立） */
  stance?: string
}

export type MeetingEvent =
  | { type: 'meeting.started'; topic: string; seats: string[] }
  /** 主持人判定会议类型。界面据此切换徽标与发言要求 */
  | { type: 'meeting.kind'; kind: MeetingKind }
  | { type: 'meeting.round'; round: number }
  /** 主持人派活：谁、说什么。界面据此显示「思考中」 */
  | { type: 'seat.thinking'; roleId: string; instruction: string; round: number; independent?: boolean }
  | { type: 'seat.delta'; roleId: string; text: string }
  /**
   * 一次发言的产出。spend 让用户看到这场会花了多少，而不是月底看账单才知道。
   * independent 表示这是开场独立判断（没看过别人的发言）。
   */
  | { type: 'seat.spoke'; roleId: string; name: string; text: string; round: number; independent?: boolean; digest?: string; spend?: { tokens: number; ms: number }; evidence?: { tool: string; ok: boolean }[] }
  /** 主持人开始判断（界面显示「主持人在思考」） */
  | { type: 'host.thinking' }
  /** 主持人的判断。暴露出来，用户能看到「为什么让他发言」 */
  | { type: 'host.decided'; decision: HostDecision }
  | { type: 'meeting.question'; question: Question }
  /** minutesPath 是纪要落盘位置（工作区 docs/ 或内部目录），对话侧据此直接读文件 */
  | { type: 'meeting.concluded'; summary: string; minutesPath?: string; openItems?: { text: string; owner?: string; due?: string }[] }
  | { type: 'meeting.failed'; code: ErrorCode; message: string }

export type MeetingRequest = {
  protocol: number
  meetingId: string
  workspaceId: string
  topic: string
  /** 与席角色。名称与简介由客户端带来，服务端不依赖客户端的角色表 */
  seats: { id: string; name: string; brief?: string }[]
  providerId: string
  model: string
  workspaceDir: string
  /**
   * 这场会是从哪条对话的哪条提议开的。结论要回到那条对话里 ——
   * 否则用户开完会回到对话，模型看不见任何内容（实测就是这么断的）。
   */
  origin?: { conversationId: string; entryId?: string }
  /** 完全访问时才把纪要写进工作区 docs/；只读工作区写到内部目录 */
  fullAccess?: boolean
  /** 用户原话：主持人据此判断「这个结论有没有砍掉用户明确要的东西」 */
  userAsk?: string
  /** 发言总次数上限，默认 8。到顶强制收敛，不无限开下去 */
  maxTurns?: number
  budget?: { maxWallClockMs?: number; maxTokens?: number }
}

export type MeetingSnapshot = {
  meetingId: string
  topic: string
  /** 从哪条对话开的会；刷新后结论仍要回到那条对话 */
  origin?: { conversationId: string; entryId?: string }
  /** 结论里的未决项：带负责人和截止，散会后有人认领 */
  openItems?: { text: string; owner?: string; due?: string }[]
  seats: { id: string; name: string; brief?: string }[]
  status: MeetingStatus
  /** 主持人判定的会议类型；还没判断时为 null */
  kind: MeetingKind | null
  round: number
  turns: number
  speaking: string | null
  lines: MeetingLine[]
  question: Question | null
  result: string | null
  /** 纪要文件位置，界面用来显示「已保存到……」 */
  minutesPath?: string
  lastSeq: number
  startedAt: number
  endedAt?: number
  error?: string
}

/**
 * 会议事件的信封。会议跨多次发言（每次发言是一次模型调用），
 * 所以 seq 的作用域是**整个会议**，不是单次发言 —— 客户端只订阅一条流。
 */
export type MeetingEnvelope = {
  seq: number
  ts: number
  meetingId: string
  /** 当前轮次，方便界面直接按轮分组，不用自己数 */
  round: number
}

export type SseFrame =
  | { kind: 'run'; event: Envelope & RunEvent }
  | { kind: 'meeting'; event: MeetingEnvelope & MeetingEvent }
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

/* ───────────────────────── 记忆 ───────────────────────── */

export type MemoryKind = 'profile' | 'project' | 'daily'

/** 只回事实，不回内部路径。用户能看见 agent 记住了什么，才能删得掉 */
export type MemoryEntryView = {
  id: string
  kind: MemoryKind
  workspaceId: string
  day?: string
  at: number
  text: string
  source?: string
  /** 从什么时候开始成立；默认等于 at，显式写出来是为了「这条是新说法」有据可查 */
  validFrom?: number
  /** 到什么时候不再成立（被新结论取代）。有值 = 已失效，注入时跳过，但不删除 */
  validTo?: number
}

/* ───────────────────────── 技能 ───────────────────────── */

/** 一次技能调用：设置页靠它回答「它为什么被停用」 */
export type SkillCallView = { at: number; ok: boolean; ms: number; error?: string }

/**
 * 设置页看到的一条技能。
 *
 * 只给「人能判断要不要留」的字段：名字、触发条件、用了多少次、失败多少次、最近几条。
 * 不回文件路径与源码 —— 要看源码就 read_file，那是对话里的事。
 */
export type SkillView = {
  name: string
  when: string
  calls: number
  failures: number
  /** active 正常；disabled 连续失败被停；archived 长期没被用到，降级但代码还在 */
  status: 'active' | 'disabled' | 'archived'
  /** 连续多少轮运行没被调用过 */
  idleRuns: number
  createdAt: number
  lastUsedAt: number
  lastError?: string
  /** 最近几次调用，按时间正序 */
  recent: SkillCallView[]
}
