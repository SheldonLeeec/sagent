import type { SkillProposal } from '../shared/contracts'

export type Mode = 'chat' | 'meeting' | 'flow'

export type TraceFile = { path: string; additions?: number; deletions?: number }

/** 一次回复的过程条目：progress 是灰字（工具动作），note 是白字（关键节点）。 */
export type TraceItem = {
  id: string
  kind: 'progress' | 'note'
  text: string
  detail?: string
  command?: string
  files?: TraceFile[]
  duration?: number
}

/**
 * 一条回复里的有序片段。
 *
 * 为什么不是「一个字符串 + 一个工具数组」：模型和工具是交替说话的
 * （先说一句、调个工具、再说一句、给结论），拆成两个数组就再也拼不回真实顺序。
 * parts 按事件发生的先后排列，谁先发生谁在前 —— 数据层保序，渲染层再决定谁常显谁折叠。
 *
 * - text：模型这一轮说的话（过程）
 * - tool：一次工具调用，id 即 callId，详情仍去 trace 里查（耗时 / 命令 / 改动文件）
 * - note：关键节点（task.note / 压缩上下文 / 记住偏好）
 * - answer：收尾结论，跑完后常显
 */
export type Part =
  | { kind: 'text'; id: string; text: string; round?: number; retracted?: boolean; superseded?: boolean }
  | { kind: 'tool'; id: string }
  | { kind: 'note'; id: string; text: string }
  | { kind: 'answer'; id: string; text: string }

export type Entry = {
  id: string
  kind: 'user' | 'reply' | 'agenda' | 'decision' | 'result' | 'handoff' | 'error' | 'meeting'
  title: string
  text: string
  at?: string
  ms?: number
  model?: string
  round?: number
  activities?: { id: string; title: string; detail?: string }[]
  trace?: TraceItem[]
  /**
   * 按事件顺序排列的片段。老会话没有这个字段，渲染层要能退回 trace。
   * 运行中它就是「过程」，跑完后最后一段被定为 answer，前面的都折叠。
   */
  parts?: Part[]
  /** 用户消息附带的图片 id（来自 /api/uploads） */
  images?: string[]
  /** 会议结论回流到对话：卡片的身份与纪要位置 */
  meeting?: { id: string; topic: string; minutesPath?: string; turns?: number }
  workflow?: { id: string }
  /** 危险命令等确认：id 用于回执，resolved 表示已处理 */
  approval?: { id: string; command: string; reason: string; level?: string; resolved?: boolean; allowed?: boolean }
  /** 模型提议开会/开工。用户没点之前一直挂着，点了之后置为已处理 */
  proposal?: { kind: 'meeting' | 'workflow'; reason: string; topic: string; roleIds: string[]; gaps: { group: string; why: string }[]; estimate?: string; dismissed?: boolean }
  /**
   * 检测到「这套步骤值得做成技能」。
   *
   * 与 proposal 分开：那个会切模式（开会 / 跑工作流），这个只是往对话里补一句
   * 「要不要留下」，点确认后仍走同一轮对话，由模型去写代码。
   */
  skillProposal?: SkillProposal & { dismissed?: boolean }
  /**
   * 提炼出的偏好候选：等用户点「记住」才入库。
   *
   * 和 skillProposal 一样是「建议」，区别是这里的后果更轻（一条记忆 vs 一段代码），
   * 所以逐条确认，不要求整体接受。
   */
  memoryProposal?: { items: { text: string; state?: 'accepted' | 'dismissed' | 'failed' }[] }
  running?: boolean
  stopped?: boolean
  failed?: boolean
  startedAt?: number
  elapsed?: number
}

export type Conversation = {
  id: string
  title: string
  updatedAt: string
  role: string
  pinned?: boolean
  entries: Entry[]
}

export type Workspace = {
  id: string
  name: string
  directory: string
  fullAccess: boolean
  pinned?: boolean
  conversations: Conversation[]
}

export type Provider = {
  id: string
  name: string
  url: string
  keyEnv: string
  models: string[]
  defaultModel: string
  /** 以下三项由服务端返回，只读；不落 localStorage */
  keyConfigured?: boolean
  keySource?: 'env' | 'config' | null
  keyHint?: string
}

export type Role = {
  id: string
  name: string
  category: string
  description: string
  model: string
  avatar?: string
  provider?: string
  groupId?: string
  useCases?: string
}

export const roles: Role[] = [
  { id: 'host', name: '主持人', category: '协作', groupId: 'g-collab', description: '负责收敛议题、分配发言、产出结论与待办。', model: 'deepseek-chat', avatar: '🧭' },
  { id: 'architect', name: '架构师', category: '研发', groupId: 'g-arch', description: '判断方案在工程上是否落地，给出模块边界与取舍。', model: 'deepseek-chat', avatar: '🏛' },
  { id: 'implementer', name: '实现工程师', category: '研发', groupId: 'g-build', description: '直接动手改代码，边写边解释为什么这么改。', model: 'deepseek-chat', avatar: '🛠' },
  { id: 'reviewer', name: '评审员', category: '研发', groupId: 'g-quality', description: '只看风险与遗漏，不给鼓励性废话。', model: 'deepseek-chat', avatar: '🔍' },
  { id: 'analyst', name: '调研员', category: '研究', groupId: 'g-research', description: '查资料、比方案、给证据链，不臆测。', model: 'deepseek-chat', avatar: '📊' },
  { id: 'writer', name: '文案', category: '写作', groupId: 'g-writing', description: '把结论写成能直接发出去的文档。', model: 'deepseek-chat', avatar: '✍️' },
]

const reply = (text: string, extra: Partial<Entry> = {}): Entry => ({
  id: Math.random().toString(36).slice(2),
  kind: 'reply',
  title: '实现工程师',
  text,
  at: '17:42',
  ms: 12400,
  model: 'deepseek-chat',
  ...extra,
})

export const workspaces: Workspace[] = [
  {
    id: 'ws-main',
    name: 'sagent',
    directory: 'D:\\Apps\\sagent',
    fullAccess: true,
    conversations: [
      {
        id: 'c1',
        title: '梳理项目结构并给出重构建议',
        updatedAt: '刚刚',
        role: 'implementer',
        entries: [
          { id: 'u1', kind: 'user', title: '你', text: '看一下这个目录，给我一个重构建议，重点说清楚为什么要这么拆。', at: '17:40' },
          reply('我扫了一遍，主要问题是三处耦合：渲染层直接读数据、模式分支散落在同一份 JSX 里、状态更新没有边界。\n\n### 建议的拆分\n\n- **渲染层**：只接收 props，不碰全局状态。\n- **模式注册**：对话 / 会议室 / 工作流各自一个模块，公共部分下沉。\n- **数据层**：单一入口读写，界面不直接改状态。\n\n先拆这三处，其余问题会被一并带出来。', {
            trace: [
              { id: 't1', kind: 'progress', text: '读取目录结构', detail: 'src/ · 38 个文件 · 约 4200 行', duration: 1200 },
              { id: 't2', kind: 'progress', text: '查看文件、运行校验：App.tsx', command: 'rg -n "useState\\(|setMode" src/App.tsx', duration: 2400 },
              { id: 't3', kind: 'note', text: '渲染层直接读数据、模式分支混在一份 JSX 里、状态更新没有边界，这三处互相牵连。' },
              { id: 't4', kind: 'progress', text: '整理重构建议', files: [{ path: 'docs/refactor.md', additions: 42, deletions: 0 }], duration: 3100 },
            ],
          }),
        ],
      },
      { id: 'c2', title: '发布说明草稿', updatedAt: '昨天', role: 'writer', entries: [] },
      { id: 'c3', title: '检查最近的代码改动', updatedAt: '3 天前', role: 'reviewer', entries: [] },
      { id: 'c4', title: '会议室接入方案', updatedAt: '11/28', role: 'architect', entries: [] },
    ],
  },
  {
    id: 'ws-astro',
    name: 'astrophoto',
    directory: 'D:\\Astro\\pipeline',
    fullAccess: false,
    conversations: [
      { id: 'c5', title: '调试赤道仪连接', updatedAt: '昨天', role: 'implementer', entries: [] },
    ],
  },
  {
    id: 'ws-lab',
    name: 'lab-notes',
    directory: 'D:\\Lab\\notes',
    fullAccess: true,
    conversations: [],
  },
]

export const meetingSeats = [
  { id: 'host', name: '主持人', mark: '主' },
  { id: 'architect', name: '架构师', mark: '架' },
  { id: 'implementer', name: '实现工程师', mark: '实' },
  { id: 'reviewer', name: '评审员', mark: '审' },
]

export const meetingEntries: Entry[] = [
  { id: 'm1', kind: 'agenda', title: '议程', round: 1, text: '1. 现状：三种模式共用一套渲染，分支判断散落\n2. 目标：渲染层可替换，模式各自独立\n3. 交付：拆分方案 + 迁移顺序' },
  { id: 'm2', kind: 'decision', title: '架构师', round: 1, text: '建议按「数据 → 模式 → 渲染」的顺序拆，先定契约，再动界面。界面在契约稳定前不要改，否则会拆两次。' },
  { id: 'm3', kind: 'decision', title: '评审员', round: 2, text: '风险在迁移期：两套渲染并存时最容易出现状态不同步。建议按模式切，一次只切一个。' },
  { id: 'm4', kind: 'result', title: '结论', text: '1. 先定义 Entry / Conversation 契约\n2. 对话模式先迁，会议室与工作流保持原样\n3. 每迁一个模式跑一次冒烟，不通过就回退' },
]

export const flowNodes = [
  { id: 'n1', title: '接收任务', detail: '读取工作区与角色配置', x: 40, y: 60, kind: 'start' },
  { id: 'n2', title: '拆解需求', detail: '调研员 · 产出任务清单', x: 270, y: 60, kind: 'agent' },
  { id: 'n3', title: '实现', detail: '实现工程师 · 改代码', x: 500, y: 60, kind: 'agent' },
  { id: 'n4', title: '评审', detail: '评审员 · 只报风险', x: 500, y: 210, kind: 'agent' },
  { id: 'n5', title: '交付', detail: '生成说明并汇总改动', x: 730, y: 135, kind: 'end' },
]

export const flowEdges = [
  { from: 'n1', to: 'n2' },
  { from: 'n2', to: 'n3' },
  { from: 'n3', to: 'n4' },
  { from: 'n4', to: 'n5' },
]

export const workspaceById = (id: string) => workspaces.find((workspace) => workspace.id === id) ?? workspaces[0]


export const providers: Provider[] = [
  {
    id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY', models: ['deepseek-chat', 'deepseek-reasoner'], defaultModel: 'deepseek-chat',
  },
  {
    id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY', models: ['gpt-4o', 'gpt-4o-mini'], defaultModel: 'gpt-4o',
  },
]


export type RoleGroup = { id: string; name: string; parentId: string | null }

export const seedGroups: RoleGroup[] = [
  { id: 'g-dev', name: '研发', parentId: null },
  { id: 'g-arch', name: '架构', parentId: 'g-dev' },
  { id: 'g-build', name: '工程', parentId: 'g-dev' },
  { id: 'g-quality', name: '质量', parentId: 'g-dev' },
  { id: 'g-collab', name: '协作', parentId: null },
  { id: 'g-research', name: '研究', parentId: null },
  { id: 'g-writing', name: '写作', parentId: null },
]

export const groupOfRole: Record<string, string> = {
  host: 'g-collab', architect: 'g-arch', implementer: 'g-build',
  reviewer: 'g-quality', analyst: 'g-research', writer: 'g-writing',
}
