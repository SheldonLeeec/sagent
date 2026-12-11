import type { MemoryEntryView, MemoryKind, ProviderTestResult, ProviderView, SkillView } from '../shared/protocol'
import type { Provider } from './data'

/**
 * 客户端访问本地服务的唯一入口。
 *
 * 现在打 `/api/...`（Vite 代理到 127.0.0.1:8787），以后上线上服务只改这个文件的
 * baseURL —— 组件和状态层都不认识地址。
 */

const BASE = ''

/** 服务端视图 → 界面用的 Provider。地址字段沿用 `url`，避免全站改名。 */
export const toProvider = (view: ProviderView): Provider => ({
  id: view.id,
  name: view.name,
  url: view.baseUrl,
  keyEnv: `${view.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`,
  models: view.models,
  defaultModel: view.defaultModel,
  keyConfigured: view.keyConfigured,
  keySource: view.keySource,
  keyHint: view.keyHint,
})

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })

  const text = await response.text()
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!response.ok) {
    const message = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`
    throw new Error(message)
  }
  return body as T
}

export type ScheduleView = {
  id: string
  goal: string
  time: string
  workspaceId?: string
  workspaceDir: string
  roleId: string
  roleName: string
  providerId: string
  model: string
  fullAccess: boolean
  enabled: boolean
  createdAt: number
  lastRunAt?: number
  lastStatus?: 'running' | 'done' | 'failed'
  lastResult?: string
  lastError?: string
}

export type WorkflowPlan = {
  goal: string
  blocks: import('../shared/protocol').WorkflowRequest['blocks']
  edges: import('../shared/protocol').WorkflowRequest['edges']
  startId: string
  rounds: number
  roleGaps?: import('../shared/protocol').WorkflowRoleGap[]
}

export type BrowseEntry = { name: string; path: string }
export type BrowseResult = {
  path: string
  parent: string | null
  dirs: BrowseEntry[]
  drives: BrowseEntry[]
}

export const api = {
  listProviders: () => request<{ providers: ProviderView[] }>('/api/providers'),

  saveProvider: (id: string, patch: { name?: string; baseUrl?: string; models?: string[]; defaultModel?: string }) =>
    request<{ provider: ProviderView }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  saveSecret: (id: string, key: string) =>
    request<{ keyConfigured: boolean; keySource: 'env' | 'config' | null; keyHint?: string }>(
      `/api/providers/${encodeURIComponent(id)}/secret`,
      { method: 'PUT', body: JSON.stringify({ key }) },
    ),

  clearSecret: (id: string) =>
    request<{ ok: true }>(`/api/providers/${encodeURIComponent(id)}/secret`, { method: 'DELETE' }),

  deleteProvider: (id: string) =>
    request<{ ok: true }>(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  testProvider: (id: string) =>
    request<ProviderTestResult>(`/api/providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  health: () => request<{ ok: boolean; version: string; protocol: number }>('/api/health'),

  listSchedules: () => request<{ items: ScheduleView[] }>('/api/schedules'),

  createSchedule: (input: {
    goal: string
    time: string
    workspaceId?: string
    workspaceDir: string
    roleId: string
    roleName: string
    providerId: string
    model: string
    fullAccess: boolean
  }) => request<{ item: ScheduleView }>('/api/schedules', { method: 'POST', body: JSON.stringify(input) }),

  updateSchedule: (id: string, patch: { enabled?: boolean; goal?: string; time?: string }) =>
    request<{ item: ScheduleView }>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteSchedule: (id: string) =>
    request<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  runSchedule: (id: string) =>
    request<{ runId: string }>(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' }),

  /** 危险命令的确认回执；返回 false 表示已过期 */
  resolveApproval: (id: string, allow: boolean) =>
    request<{ ok: boolean }>(`/api/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ allow }),
    }),

  /** 上传一张用户图片（dataUrl），返回可显示的 id */
  uploadImage: (dataUrl: string) => request<{ id: string; width?: number; height?: number }>('/api/uploads', {
    method: 'POST',
    body: JSON.stringify({ dataUrl }),
  }),

  /** 按目标拆画布：返回节点/连边，UI 负责摆位置 */
  planWorkflow: (input: { goal: string; roles: { id: string; name: string; brief?: string }[]; providerId?: string; model?: string }) =>
    request<{ plan: WorkflowPlan }>('/api/workflows/plan', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  draftWorkflowRoles: (input: { topic: string; kind: 'meeting' | 'workflow'; gaps: { group: string; why: string }[]; providerId?: string; model?: string }) =>
    request<{ roles: { name: string; prompt: string; scope: string }[] }>('/api/workflows/roles', {
      method: 'POST', body: JSON.stringify(input),
    }),

  /** 列目录：path 留空就是磁盘列表 */
  browse: (path?: string) => request<BrowseResult>(
    `/api/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`,
  ),

  /** 打开本机原生文件夹选择框；取消时 path 为 null */
  pickDirectory: (initial?: string) => request<{ path: string | null }>('/api/pick-directory', {
    method: 'POST',
    body: JSON.stringify({ initial }),
  }),

  /** 把会议结论排成一条能跑的流水线；服务端排不出来时抛错 */
  planMeeting: (meetingId: string) => request<{ plan: MeetingFlowDraft }>(
    `/api/meetings/${encodeURIComponent(meetingId)}/plan`,
    { method: 'POST', body: '{}' },
  ).then((response) => response.plan),

  /* 记忆：不传 workspaceId 就是这台机器上的全部 */
  listMemory: (workspaceId?: string, kind?: MemoryKind) => {
    const query = new URLSearchParams()
    if (workspaceId) query.set('workspaceId', workspaceId)
    if (kind) query.set('kind', kind)
    const suffix = query.toString() ? `?${query}` : ''
    return request<{ entries: MemoryEntryView[] }>(`/api/memory${suffix}`)
  },

  forgetMemory: (id: string) =>
    request<{ ok: true }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /* 手动记一条：kind=profile 跨工作区，project/daily 要带 workspaceId。
     服务端会去重，并在「改成…」这类改口时把旧说法标为失效（superseded 回传） */
  addMemory: (input: { kind: MemoryKind; text: string; workspaceId?: string }) =>
    request<{ entry: MemoryEntryView; superseded?: MemoryEntryView }>('/api/memory', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  updateMemory: (id: string, text: string) =>
    request<{ entry: MemoryEntryView }>(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ text }),
    }),

  invalidateMemory: (id: string) =>
    request<{ entry: MemoryEntryView }>(`/api/memory/${encodeURIComponent(id)}/invalidate`, { method: 'POST', body: '{}' }),

  restoreMemory: (id: string) =>
    request<{ entry: MemoryEntryView }>(`/api/memory/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' }),

  clearMemory: (workspaceId?: string, kind?: MemoryKind) => {
    const query = new URLSearchParams()
    if (workspaceId) query.set('workspaceId', workspaceId)
    if (kind) query.set('kind', kind)
    const suffix = query.toString() ? `?${query}` : ''
    return request<{ ok: true; removed: number }>(`/api/memory${suffix}`, { method: 'DELETE' })
  },

  /* 技能住在工作区里，所以传的是目录不是 id */
  listSkills: (dir: string) =>
    request<{ skills: SkillView[]; broken: { dir: string; error: string }[] }>(`/api/skills?dir=${encodeURIComponent(dir)}`),

  toggleSkill: (dir: string, name: string, status: 'active' | 'disabled' | 'archived') =>
    request<{ ok: true }>('/api/skills/toggle', { method: 'POST', body: JSON.stringify({ dir, name, status }) }),

  deleteSkill: (dir: string, name: string) =>
    request<{ ok: true }>(`/api/skills/${encodeURIComponent(name)}?dir=${encodeURIComponent(dir)}`, { method: 'DELETE' }),
}

/** 会议结论排成的画布草案（服务端已用 validateFlow 校验过结构） */
export type MeetingFlowDraft = WorkflowPlan

/** 产物（落库后的形态）。对话里只存 slug + 版本，代码单独取 */
export type ArtifactView = {
  conversationId: string
  slug: string
  version: number
  messageId: string
  title: string
  kind: string
  code: string
  params: Record<string, unknown> | null
  createdAt: number
}

export type ArtifactVersionSave = { slug: string; version: number; changed: boolean }

export const artifactApi = {
  list: (conversationId: string) =>
    request<{ artifacts: ArtifactView[] }>(`/api/artifacts?conversationId=${encodeURIComponent(conversationId)}`),

  versions: (conversationId: string, slug: string) =>
    request<{ versions: ArtifactView[] }>(
      `/api/artifacts/versions?conversationId=${encodeURIComponent(conversationId)}&slug=${encodeURIComponent(slug)}`,
    ),

  /** 把一段回答里的 :::artifact 抠出来落库；幂等，内容没变不新增版本 */
  capture: (conversationId: string, messageId: string, text: string) =>
    request<{ saved: ArtifactVersionSave[]; count: number }>('/api/artifacts/capture', {
      method: 'POST',
      body: JSON.stringify({ conversationId, messageId, text }),
    }),

  revert: (conversationId: string, slug: string, version: number) =>
    request<{ artifact: ArtifactView }>('/api/artifacts/revert', {
      method: 'POST',
      body: JSON.stringify({ conversationId, slug, version }),
    }),

  /** 一句自然语言改一版；服务端调模型，返回新版本 */
  revise: (conversationId: string, slug: string, instruction: string) =>
    request<{ artifact: ArtifactView }>('/api/artifacts/revise', {
      method: 'POST',
      body: JSON.stringify({ conversationId, slug, instruction }),
    }),
}
