/**
 * 编排契约：与 docs/ORCHESTRATION.md 第 3/4/5/10 节一一对应。
 *
 * 这一层不依赖 React，也不认识界面类型。界面只消费 RunEvent，
 * 模型只产出 TaskResult —— 两边都被这份文件钉住，换模型不动界面。
 */

export type TaskStatus = 'done' | 'partial' | 'failed' | 'blocked' | 'rejected'

export type ArtifactRef = {
  id: string
  kind: 'file' | 'diff' | 'doc' | 'dataset' | 'url'
  uri: string
  hash: string
  additions?: number
  deletions?: number
}

export type Evidence = {
  kind: 'test' | 'build' | 'lint' | 'screenshot' | 'diff-review' | 'citation'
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
  maxWallClockMs: number
  maxTokens?: number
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
  assignee: { roleId: string; provider: string; model: string }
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

/**
 * 推给界面的最小事件集。界面不认识模型 chunk，只认这几种。
 * task.started / task.returned 是给调用栈用的；text.delta 是真实流式输出用。
 */
export type RunEvent =
  | { type: 'task.started'; taskId: string; depth: number; title: string }
  | {
    type: 'tool.call'
    taskId: string
    tool: string
    /** 展示文案；缺省时界面用 `tool：target` 兜底 */
    text?: string
    target?: string
    command?: string
    files?: FileChange[]
    detail?: string
    durationMs?: number
  }
  | { type: 'task.note'; taskId: string; text: string }
  | { type: 'text.delta'; taskId: string; text: string }
  | { type: 'task.returned'; taskId: string; result: TaskResult }
  | { type: 'task.blocked'; taskId: string; question: Question }
  | { type: 'run.finished'; root: TaskResult }
  | { type: 'run.failed'; taskId: string; message: string }

export type Emit = (event: RunEvent) => void

/** 适配器接口：mock 与 http 实现同一份，界面不感知差别。 */
export interface AgentAdapter {
  readonly id: string
  run(spec: TaskSpec, emit: Emit, signal: AbortSignal): Promise<TaskResult>
}

export const defaultBudget: Budget = {
  maxDepth: 4,
  maxChildren: 8,
  maxTotalDispatches: 64,
  maxWallClockMs: 30 * 60 * 1000,
}
