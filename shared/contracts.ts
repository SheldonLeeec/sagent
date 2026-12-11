/**
 * 编排契约：与 docs/ORCHESTRATION.md 第 3/4/5/10 节一一对应。
 *
 * 放在 shared/ 是因为客户端与服务端共用同一份定义 —— 类型漂移比 bug 更难查。
 * 这一层不依赖 React，也不认识界面类型。
 */

export type TaskStatus = 'done' | 'partial' | 'failed' | 'blocked' | 'rejected' | 'cancelled'

export type ArtifactRef = {
  id: string
  kind: 'file' | 'diff' | 'doc' | 'dataset' | 'url'
  uri: string
  hash: string
  additions?: number
  deletions?: number
}

export type Evidence = {
  /** tool：节点自己调过某个工具（读过哪个文件、grep 过什么），是「看过事实」的凭据 */
  kind: 'test' | 'build' | 'lint' | 'screenshot' | 'diff-review' | 'citation' | 'tool'
  command?: string
  result: 'pass' | 'fail' | 'skipped'
  detail?: string
}

export type CriterionResult = { id: string; met: boolean; note?: string }

/** 验收条件：优先可执行（命令退出码 / 文件变化），其次才是人读的 rubric。 */
export type Criterion =
  | { id: string; kind: 'command'; command: string; expect: 'exit-0' | 'match'; pattern?: string }
  | { id: string; kind: 'artifact'; uri: string; expect: 'exists' | 'changed' }
  | { id: string; kind: 'rubric'; text: string; reviewer: 'self' | 'peer' | 'human' }

/** 每一层都带预算，由调度器强制，不交给模型自觉。 */
export type Budget = {
  maxDepth: number
  maxChildren: number
  maxTotalDispatches: number
  /** 单次 run 的工具循环上限 */
  maxSteps?: number
  maxWallClockMs: number
  maxTokens?: number
}

/** 这次任务来自哪个会话/工作区，用于回传事件与落盘 */
export type TaskOrigin = {
  threadId: string
  workspaceId: string
  conversationId: string
  /** 工作区真实路径，服务端据此做路径监狱 */
  workspaceDir?: string
  /** 是否允许写入与执行（对应界面的「完全访问」） */
  fullAccess?: boolean
  /**
   * 这一轮走哪条路：deep 先给计划、改完自检、交付前自查；fast 只做事不铺垫。
   *
   * 缺省当 deep —— 这是产品的默认方向；想快就在输入区切成「快速」。
   */
  depth?: 'fast' | 'deep'
  /** 角色花名册：服务端靠它判断「这次讨论缺不缺人」，只传名字与分类 */
  roster?: RoleSeat[]
}

/** 花名册的一行：够模型判断分工，不传职责细节省上下文 */
export type RoleSeat = {
  id: string
  name: string
  /** 分类名，如「架构」「工程」「质量」 */
  group: string
}

/**
 * 「要不要开个会 / 跑个工作流」的提议。
 *
 * 只是提议，不执行：真正开始要用户点确认。
 * 为什么不让模型直接开：开会要花几分钟和几万 token，
 * 判断错了代价太大；而提议被拒只花三秒。
 */
export type SessionProposal = {
  kind: 'meeting' | 'workflow'
  /** 为什么觉得需要，一句话，给用户判断用 */
  reason: string
  /** 会议议题 / 工作流目标 */
  topic: string
  /** 建议参与的角色 id */
  roleIds: string[]
  /** 判断下来缺的角色分类 */
  gaps: { group: string; why: string }[]
  /** 预估，如「3 人 × 2 轮，约 2 分钟」 */
  estimate?: string
}

/**
 * 「这套步骤值得做成技能」的提议。
 *
 * 只是提议，不写文件：造技能要落盘、要跑自测，写错了会被反复检索、反复执行。
 * 真正入库由 create_skill 完成，且只在用户同意之后。
 *
 * 为什么没有 name 字段：名字该在动手那一刻按实现来定，
 * 检测阶段硬编一个「auto-run-command」既不准也会诱导模型照抄。
 */
export type SkillProposal = {
  /** 命中的是哪条规则，界面与日志据此区分，不用解析文案 */
  trigger: 'repeat' | 'banned' | 'user-intent' | 'batch'
  /** 一句话：这个技能该做什么 */
  topic: string
  /** 为什么现在提：重复了哪几步、原话是什么 */
  reason: string
  /** 建议的触发描述，模型可以在 create_skill 时改写 */
  when: string
}

export type TaskSpec = {
  id: string
  parentId: string | null
  title: string
  goal: string
  doneCriteria: Criterion[]
  constraints: string[]
  inputs: ArtifactRef[]
  budget: Budget
  assignee: {
    roleId: string
    provider: string
    model: string
    /** 角色名与职责：没有它们，模型只知道一个 id，说不清「我以谁的身份说话」 */
    roleName?: string
    roleBrief?: string
  }
  /** 派发来源，可选：纯离线任务（如单测）不需要 */
  origin?: TaskOrigin
  /** 这一条消息附带的图片（/api/uploads 的 id） */
  images?: string[]
  /** 对话上下文，按时间顺序 */
  history?: { role: 'user' | 'assistant'; text: string; images?: string[] }[]
}

export type FileChange = { path: string; additions?: number; deletions?: number }

/** 返回包：缺字段视为无效返回，由派发者打回。 */
export type TaskResult = {
  taskId: string
  status: TaskStatus
  summary: string
  artifacts: ArtifactRef[]
  evidence: Evidence[]
  criteria: CriterionResult[]
  risks: string[]
  spend: { tokens: number; ms: number; cost?: number }
  nextHint?: string
}

export type Question = {
  id: string
  taskId: string
  text: string
  options: { id: string; label: string; detail?: string }[]
  allowOther?: boolean
}

/** 失败原因。放在契约层，因为终态要用；协议层的 error 帧直接复用它。 */
export type ErrorCode =
  | 'auth' | 'rate_limit' | 'context_overflow'
  | 'tool_denied' | 'timeout' | 'upstream' | 'cancelled' | 'internal'

/**
 * 一次运行的终态。**每个 run 只发一个**，且必须是 `run.finished` 里的这一个。
 *
 * 四种终态与 docs/ORCHESTRATION.md 2.1 一一对应：
 * - success：正常交付
 * - interrupt：等人回答，不是失败，恢复走新 run
 * - cancelled：用户主动停止
 * - failed：不可恢复的错误
 *
 * 参考 AG-UI 的 RunFinished.outcome 与 LangGraph 的 interrupt/resume。
 */
export type RunOutcome =
  | { type: 'success'; result: TaskResult }
  | { type: 'interrupt'; interrupts: Question[] }
  | { type: 'cancelled'; reason?: string }
  | { type: 'failed'; code: ErrorCode; message: string }

/**
 * 推给界面的最小事件集。界面不认识模型 chunk，只认这几种。
 *
 * tool.call 与 tool.result 必须成对：前者是意图，后者是观察。
 * 拆开之后界面才能在工具执行期间显示「正在跑」，失败时也留得住调用参数。
 */
export type RunEvent =
  | {
    type: 'task.started'
    taskId: string
    depth: number
    title: string
    /** 派发归属：这个任务是谁派的。画布上的节点都由根任务派发 */
    parentId?: string
    /** 执行依赖：本轮要等谁的产出（可以多条，和 parentId 不是一回事） */
    dependsOn?: string[]
  }
  | {
    type: 'tool.call'
    taskId: string
    /** 调用 id，tool.result 用它指回来 */
    callId: string
    tool: string
    /** 展示文案；缺省时界面用 `tool：target` 兜底 */
    text?: string
    target?: string
    command?: string
    files?: FileChange[]
    detail?: string
  }
  | {
    type: 'tool.result'
    taskId: string
    callId: string
    ok: boolean
    summary: string
    detail?: string
    durationMs?: number
  }
  | { type: 'task.note'; taskId: string; text: string }
  | { type: 'text.delta'; taskId: string; text: string; round?: number }
  /**
   * 整段替换已流出的正文。
   *
   * 用途单一：收尾时发现正文里引用了不存在的图片地址（模型偶尔会编），
   * 流式已把原文送到前端，只能发一次修正把它换掉。
   */
  | { type: 'text.replace'; taskId: string; text: string; dropped: number; round?: number }
  /**
   * 这一轮的话被判定不能用。
   *
   * 真实性守卫（说了没证据的完成声明）和交付前自查拦下时，会让模型重写；
   * 被拦下的那一稿是模型自己都否掉的中间稿，留在正文里就是「先说错、再更正」。
   * 前端收到后把它降级到折叠区，不参与交付。
   */
  | { type: 'text.retract'; taskId: string; round?: number }
  /** 模型提议开会/开工。只是提议，用户点确认才真的开始 */
  | { type: 'session.proposed'; taskId: string; proposal: SessionProposal }
  /**
   * 检测到「这段步骤值得固化成技能」。
   *
   * 与 session.proposed 分开：那个是「换个方式做这一轮」，这个是「把做法留下来给以后」。
   * 界面只提示、不直接建 —— 建了就要长期维护，得用户点头。
   */
  | { type: 'skill.proposed'; taskId: string; proposal: SkillProposal }
  /**
   * 用户说了「记住：…」，已经写进长期记忆。
   *
   * 要发出来是因为这件事不可见：记忆改了，提示词变了，下一轮模型的行为就不一样。
   * 不告诉用户，他既不知道记住了什么，也没机会发现记错了。
   */
  | { type: 'memory.remembered'; taskId: string; kind: 'profile' | 'project'; text: string; superseded?: string }
  /**
   * 提炼出的偏好候选，等用户点「记住」。
   *
   * 与 remembered 成对：一个已经写入，一个还没。候选不该自动入库 ——
   * 模型总结出来的「偏好」很容易是一次性的要求，写进去就洗不掉了。
   */
  | { type: 'memory.proposed'; taskId: string; items: { text: string }[] }
  | {
    type: 'task.returned'
    taskId: string
    result: TaskResult
    /** 交回给谁（派发者）。验收由派发者做，不是交出去就算完 */
    to?: string
    /** 派发者的验收结论。退回重做的任务不会带 accepted */
    verdict?: { accepted: boolean; reason: string }
  }
  | { type: 'task.blocked'; taskId: string; question: Question }
  | { type: 'task.skipped'; taskId: string; reason: string }
  | { type: 'workflow.resulted'; taskId: string; workflowId: string; workspaceId: string; conversationId: string; outcome: RunOutcome }
  /**
   * 危险命令等用户点确认。
   *
   * 这是「真沙箱」之前唯一诚实的一层：不能假装容器隔离，
   * 但也不能让一条 rm -rf 直接跑掉。超时按拒绝处理。
   */
  | { type: 'approval.requested'; taskId: string; approvalId: string; command: string; level: string; reason: string }
  /** 上下文被压缩：丢了哪些、摘要是什么。压缩本身也要留痕，否则用户以为模型失忆。 */
  | { type: 'context.compacted'; taskId: string; dropped: number; summary: string }
  /** 唯一的终态出口。取消与失败也走这里，不再另设 run.failed。 */
  | { type: 'run.finished'; outcome: RunOutcome }

export type Emit = (event: RunEvent) => void

/**
 * 适配器接口：mock 与 http 实现同一份，界面不感知差别。
 *
 * 约定：**适配器只返回终态，不自己 emit `run.finished`**。
 * 终态由 runStore 统一发出，保证「一个 run 只有一个终态」这条不变量。
 */
export interface AgentAdapter {
  readonly id: string
  run(spec: TaskSpec, emit: Emit, signal: AbortSignal): Promise<RunOutcome>
}

export const defaultBudget: Budget = {
  maxDepth: 4,
  maxChildren: 8,
  maxTotalDispatches: 64,
  maxWallClockMs: 30 * 60 * 1000,
}
