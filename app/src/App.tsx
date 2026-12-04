import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  ArrowUp, ChevronRight, Copy, Cpu, Download, FolderOpen, MessageSquarePlus, MoreHorizontal, PanelRight,
  Pencil, RefreshCw, RotateCcw, Settings2, ShieldCheck, Square, Trash2, Users, Wrench, X,
} from 'lucide-react'
import { Canvas } from './Canvas'
import { Settings } from './Settings'
import { MarkdownReply } from './MarkdownReply'
import { Splash } from './Splash'
import type { RunInput, RunSnapshot } from './runs'
import { defaultProvider, defaultRoles, describeRole, download, id, request, restoreRoles } from './model'
import type { Activity, Ask, Entry, FileChange, Message, Provider, Publish, Role } from './model'
import { exampleGraph } from './workflow'
import type { Graph } from './workflow'

const modes = { chat: '对话', meeting: '会议室', flow: '工作流' }
type Mode = keyof typeof modes
type Conversation = {
  id: string; title: string; role: string; host: string; participants: string[]; rounds: number
  entries: Record<Mode, Entry[]>; graph: Graph; engineSession?: string; run?: { id: string; mode: 'meeting' | 'flow' }
  updatedAt?: number
}
type Workspace = { id: string; name: string; directory: string; skills: string[]; fullAccess: boolean; conversations: Conversation[] }
type State = { workspaces: Workspace[]; roles: Role[]; providers: Provider[]; active: string; templates?: import('./workflow').WorkflowTemplate[] }
const storageKey = 'sagent-workspace-v1'

function conversation(title = '新对话'): Conversation {
  return { id: id(), title, role: 'engineer', host: 'host', participants: ['product', 'engineer', 'reviewer'], rounds: 4, entries: { chat: [], meeting: [], flow: [] }, graph: exampleGraph(), updatedAt: Date.now() }
}

/** 侧栏时间戳：今天显示时分，一周内显示相对天数，更早显示日期。 */
function relativeTime(value?: number) {
  if (!value) return ''
  const diff = Date.now() - value
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 172_800_000) return '昨天'
  if (diff < 604_800_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return new Date(value).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

function timeLabel(value?: number) {
  if (!value) return ''
  return new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function initialState(): State {
  const stored = localStorage.getItem(storageKey)
  if (stored) {
    try {
      const state = JSON.parse(stored) as State
      return { ...state, roles: restoreRoles(state.roles || []), workspaces: state.workspaces || [] }
    } catch { /* use a fresh workspace */ }
  }
  const first = conversation()
  return { active: first.id, roles: defaultRoles, providers: [defaultProvider], workspaces: [
    { id: id(), name: '本地工作区', directory: '', skills: [], fullAccess: true, conversations: [first] },
  ] }
}

export default function App() {
  const [state, setState] = useState(initialState)
  const [mode, setMode] = useState<Mode>(() => state.workspaces
    .flatMap((workspace) => workspace.conversations).find((chat) => chat.id === state.active)?.run?.mode || 'chat')
  const [draft, setDraft] = useState('')
  const [status, setStatus] = useState('')
  const [storageError, setStorageError] = useState('')
  const [settings, setSettings] = useState<'account' | 'roles' | 'update' | null>(null)
  const [workspaceMenu, setWorkspaceMenu] = useState<string | null>(null)
  const [chatMenu, setChatMenu] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [recentLevel, setRecentLevel] = useState(0)
  const [workspaceLevel, setWorkspaceLevel] = useState(0)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [confirming, setConfirming] = useState<{ kind: 'chat' | 'workspace'; id: string; workspaceId?: string; name: string } | null>(null)
  const [rolePicker, setRolePicker] = useState(false)
  const [booted, setBooted] = useState(false)
  const [splashDone, setSplashDone] = useState(false)
  const [roleCategory, setRoleCategory] = useState('全部')
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [choosingDirectory, setChoosingDirectory] = useState(false)
  const [workspaceForm, setWorkspaceForm] = useState<{ name: string; directory: string; edit?: string }>()
  const [workspaceSaving, setWorkspaceSaving] = useState(false)
  const [skillList, setSkillList] = useState<string[]>([])
  const [chatRunning, setRunning] = useState(false)
  const [liveActivity, setLiveActivity] = useState<Activity[]>([])
  const [liveChanges, setLiveChanges] = useState<FileChange[]>([])
  const [streamingText, setStreamingText] = useState('')
  const abort = useRef<AbortController>(null)
  const streamRef = useRef<{ entryId: string; text: string } | null>(null)
  const [sessionToken, setSessionToken] = useState<string | undefined>()
  const lastEntry = useRef<HTMLDivElement>(null)
  const workspace = state.workspaces.find((item) => item.conversations.some((chat) => chat.id === state.active)) || state.workspaces[0]
  const active = workspace.conversations.find((chat) => chat.id === state.active) || workspace.conversations[0]
  const selectedRole = state.roles.find((role) => role.id === active.role) || state.roles[0]
  const host = state.roles.find((role) => role.id === active.host) || state.roles[0]
  const seats = state.roles.filter((role) => active.participants.includes(role.id))
  const participants = seats.filter((role) => role.id !== host.id)
  const currentRun = active.run
  const running = chatRunning || Boolean(currentRun)
  const entries = active.entries[mode]
  const result = entries.slice(entries.findLastIndex((entry) => entry.kind === 'user')).findLast((entry) => entry.kind === 'result')

  useEffect(() => {
    if (!chatMenu) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest('.row')) setChatMenu(null)
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [chatMenu])
  useEffect(() => {
    if (!rolePicker) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest('.role-picker')) setRolePicker(false)
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [rolePicker])
  useEffect(() => {
    if (!workspaceMenu) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest('.ws-group')) setWorkspaceMenu(null)
    }
    window.addEventListener('pointerdown', dismiss)
    return () => window.removeEventListener('pointerdown', dismiss)
  }, [workspaceMenu])
  useEffect(() => {
    void window.sagentDesktop?.getSessionToken().then((token) => { if (token) setSessionToken(token) })
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state))
    } catch {
      queueMicrotask(() => setStorageError('本机保存失败，现有记录仍可导出。'))
    }
  }, [state])
  useEffect(() => {
    const controller = new AbortController()
    request<{ directory: string; skills: string[] }>('workspace', { directory: workspace.directory }, controller.signal).then(({ directory, skills }) => {
      setSkillList(skills)
      if (!workspace.directory) setState((current) => ({
        ...current, workspaces: current.workspaces.map((item) => item.id === workspace.id && !item.directory ? { ...item, directory } : item),
      }))
    }).catch((error: Error) => {
      if (!controller.signal.aborted) {
        setSkillList([])
        setStatus(error.message)
      }
    }).finally(() => setBooted(true))
    return () => controller.abort()
  }, [workspace.id, workspace.directory])
  // 服务异常时也放行：开机动画不能把应用锁在启动页。
  useEffect(() => {
    const timer = setTimeout(() => setBooted(true), 6000)
    return () => clearTimeout(timer)
  }, [])
  useEffect(() => {
    if (running) lastEntry.current?.scrollIntoView({ block: 'nearest' })
  }, [entries.length, running])

  useEffect(() => {
    if (!currentRun) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const result = await request<RunSnapshot>('runs/status', { id: currentRun.id }, controller.signal)
        if (controller.signal.aborted) return
        setStatus('')
        setState((current) => ({
          ...current, workspaces: current.workspaces.map((space) => ({
            ...space, conversations: space.conversations.map((chat) => {
              if (chat.id !== active.id || chat.run?.id !== currentRun.id) return chat
              const prior = chat.entries[currentRun.mode]
              const known = new Set(prior.map((entry) => entry.id))
              return {
                ...chat, run: result.status === 'running' ? chat.run : undefined,
                entries: { ...chat.entries, [currentRun.mode]: [...prior, ...result.entries.filter((entry) => !known.has(entry.id))] },
              }
            }),
          })),
        }))
        if (result.status !== 'running') return
      } catch (error) {
        if (controller.signal.aborted) return
        setStatus(error instanceof Error ? error.message : String(error))
      }
      timer = setTimeout(poll, 800)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active.id, currentRun])

  const updateConversation = (chatId: string, update: (chat: Conversation) => Conversation) => setState((current) => ({
    ...current, workspaces: current.workspaces.map((item) => ({
      ...item, conversations: item.conversations.map((chat) => chat.id === chatId ? update(chat) : chat),
    })),
  }))
  const updateWorkspace = (update: Partial<Workspace>) => setState((current) => ({
    ...current, workspaces: current.workspaces.map((item) => item.id === workspace.id ? { ...item, ...update } : item),
  }))
  const addConversation = (workspaceId: string) => {
    const next = conversation()
    setState((current) => ({
      ...current, active: next.id, workspaces: current.workspaces.map((item) =>
        item.id === workspaceId ? { ...item, conversations: [...item.conversations, next] } : item),
    }))
    setDraft('')
    setMode('chat')
  }
  const chooseDirectory = async (editing: boolean) => {
    const desktop = window.sagentDesktop
    if (!desktop || choosingDirectory) return
    setChoosingDirectory(true)
    setStatus('')
    try {
      const directory = await desktop.chooseDirectory(workspaceForm?.directory || workspace.directory)
      if (!directory) return
      const folderName = directory.split(/[\\/]/).filter(Boolean).at(-1) || directory
      setWorkspaceForm((form) => editing && form
        ? { ...form, directory, name: form.name || folderName }
        : { name: folderName, directory })
    } catch {
      setStatus('无法打开文件夹选择器，请重试。')
    } finally {
      setChoosingDirectory(false)
    }
  }
  const openWorkspace = () => {
    setStatus('')
    if (window.sagentDesktop) void chooseDirectory(false)
    else setWorkspaceForm({ name: '', directory: '' })
  }
  const saveWorkspace = async () => {
    if (!workspaceForm || !workspaceForm.name.trim() || !workspaceForm.directory.trim()) return setStatus('请填写名称和本机目录')
    setWorkspaceSaving(true)
    try {
      const { directory } = await request<{ directory: string }>('workspace', { directory: workspaceForm.directory })
      const name = workspaceForm.name.trim()
      const normalizePath = (path: string) => navigator.platform.startsWith('Win') ? path.toLowerCase() : path
      const existing = state.workspaces.find((item) => normalizePath(item.directory) === normalizePath(directory))
      if (existing && existing.id !== workspaceForm.edit && workspaceForm.edit) {
        throw new Error('此文件夹已经是另一个工作区。')
      }
      if (workspaceForm.edit) {
        const edit = workspaceForm.edit
        setState((current) => ({ ...current, workspaces: current.workspaces.map((item) => item.id === edit
          ? { ...item, name, directory, ...(item.directory === directory ? {} : { skills: [], conversations: item.conversations.map((chat) => ({ ...chat, engineSession: undefined })) }) } : item) }))
      } else if (existing) {
        setState((current) => ({ ...current, active: existing.conversations[0].id }))
        setDraft('')
      } else {
        const first = conversation()
        setState((current) => ({
          ...current, active: first.id, workspaces: [...current.workspaces, { id: id(), name, directory, skills: [], fullAccess: true, conversations: [first] }],
        }))
      }
      setWorkspaceForm(undefined)
      setStatus('')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setWorkspaceSaving(false)
    }
  }

  const send = async (raw: string, options?: { echo?: boolean; history?: Message[] }) => {
    const text = raw.trim()
    if (!text || abort.current || currentRun) return
    const startedAt = performance.now()
    const controller = new AbortController()
    abort.current = controller
    setDraft('')
    setStatus('')
    setRunning(true)
    setLiveActivity([])
    setLiveChanges([])
    setStreamingText('')
    const publish: Publish = (entry) => {
      const record = { ...entry, id: id() }
      updateConversation(active.id, (chat) => ({ ...chat, entries: { ...chat.entries, [mode]: [...chat.entries[mode], record] } }))
    }
    const ask: Ask = async (role, messages, execute, scope) => {
      if (execute && !workspace.fullAccess) throw new Error('当前工作区未开启 OpenCode 工具权限')
      const provider = state.providers.find((item) => item.id === role.provider)
      const response = await request<{ text: string; session?: string; tools?: string[]; diff?: FileChange[] }>(execute ? 'execute' : 'complete', {
        provider, model: role.model, messages, directory: workspace.directory,
        skills: workspace.skills.filter((skill) => skillList.includes(skill)),
        session: scope === 'chat' ? active.engineSession : undefined,
        conversationId: scope === 'chat' ? active.id : undefined,
        readOnly: execute && scope !== 'work' && scope !== 'chat',
      }, controller.signal, execute && scope === 'chat' ? (event) => {
        if (event.type === 'activity') setLiveActivity((current) => {
          const prior = current.findIndex((item) => item.id === event.id)
          const item = { id: event.id || id(), title: event.title || '执行工具', detail: event.detail }
          return prior < 0 ? [...current, item] : current.map((activity, index) => index === prior ? item : activity)
        })
        if (event.type === 'text' && event.text) {
          const stream = streamRef.current
          if (stream) {
            stream.text += event.text
            setStreamingText(stream.text)
            updateConversation(active.id, (chat) => ({ ...chat, entries: { ...chat.entries, chat: chat.entries.chat.map((entry) => entry.id === stream.entryId ? { ...entry, text: stream.text } : entry) } }))
          }
        }
        if (event.type === 'diff') setLiveChanges((current) => [...current.filter((change) => change.file !== event.file), {
          file: event.file || '', additions: event.additions || 0, deletions: event.deletions || 0,
        }])
      } : undefined, sessionToken)
      if (response.session && scope === 'chat') updateConversation(active.id, (chat) => ({ ...chat, engineSession: response.session }))
      if (response.diff?.length && scope === 'chat') setLiveChanges(response.diff)
      if (response.tools?.length && scope === 'chat') setLiveActivity((current) => current.length ? current : response.tools!.map((title) => ({ id: id(), title, detail: '' })))
      return response.text
    }
    try {
      if (options?.echo !== false) publish({ title: '你', text, kind: 'user', at: Date.now() })
      updateConversation(active.id, (chat) => ({
        ...chat, updatedAt: Date.now(),
        ...(chat.title === '新对话' ? { title: text.slice(0, 28) } : {}),
      }))
      if (mode === 'chat') {
        setLiveActivity([{ id: 'agent-start', title: '正在启动 Agent' }])
        const history: Message[] = options?.history ?? entries.filter((entry) => entry.kind === 'user' || entry.kind === 'reply').map((entry) => ({
          role: entry.kind === 'user' ? 'user' : 'assistant', content: entry.text,
        }))
        const context = workspace.fullAccess && active.engineSession ? [] : history
        const assistantEntryId = id()
        streamRef.current = { entryId: assistantEntryId, text: '' }
        const replyRecord: Entry = { id: assistantEntryId, title: selectedRole.name, text: '', kind: 'reply', activities: [], at: Date.now(), model: modelLabel }
        updateConversation(active.id, (chat) => ({ ...chat, entries: { ...chat.entries, chat: [...chat.entries.chat, replyRecord] } }))
        const answer = await ask(selectedRole, [
          { role: 'system', content: describeRole(selectedRole) }, ...context, { role: 'user', content: text },
        ], workspace.fullAccess, 'chat')
        const final = streamRef.current?.text || answer
        const activities = [...liveActivity]
        const changes = [...liveChanges]
        updateConversation(active.id, (chat) => ({ ...chat, entries: { ...chat.entries, chat: chat.entries.chat.map((entry) => entry.id === assistantEntryId ? { ...entry, text: final, activities, changes, ms: Math.round(performance.now() - startedAt) } : entry) } }))
        streamRef.current = null
        setLiveActivity([])
        setLiveChanges([])
      } else {
        const runId = id()
        const run: RunInput = {
          mode, topic: text, host, participants: mode === 'meeting' ? participants : seats, roles: state.roles,
          providers: state.providers, rounds: active.rounds, graph: active.graph, directory: workspace.directory,
          skills: workspace.skills.filter((skill) => skillList.includes(skill)), fullAccess: workspace.fullAccess,
        }
        await request<RunSnapshot>('runs/start', { id: runId, run }, controller.signal)
        updateConversation(active.id, (chat) => ({ ...chat, run: { id: runId, mode } }))
      }
    } catch (error) {
      if (mode === 'chat' && streamRef.current) {
        const assistantEntryId = streamRef.current.entryId
        const partial = streamRef.current.text
        updateConversation(active.id, (chat) => ({ ...chat, entries: { ...chat.entries, chat: chat.entries.chat.map((entry) => entry.id === assistantEntryId ? { ...entry, text: partial, activities: [...liveActivity] } : entry) } }))
        streamRef.current = null
      }
      publish({ title: controller.signal.aborted ? '已停止' : '运行中断',
        text: controller.signal.aborted ? '运行已停止，已收到的内容保留在记录中。' : error instanceof Error ? error.message : String(error), kind: 'error' })
    } finally {
      streamRef.current = null
      abort.current = null
      setRunning(false)
      setStreamingText('')
    }
  }
  const submit = () => {
    const text = draft
    setDraft('')
    void send(text)
  }
  const copyEntry = (text: string) => void navigator.clipboard.writeText(text).then(
    () => setStatus(''),
    () => setStatus('复制失败，请手动选择文本'),
  )
  const regenerate = (entryId: string) => {
    const index = entries.findIndex((entry) => entry.id === entryId)
    if (index < 0) return
    const userEntry = entries.slice(0, index).reverse().find((entry) => entry.kind === 'user')
    if (!userEntry) return
    const history = entries.slice(0, index - 1)
      .filter((entry) => entry.kind === 'user' || entry.kind === 'reply')
      .map((entry) => ({ role: entry.kind === 'user' ? 'user' as const : 'assistant' as const, content: entry.text }))
    updateConversation(active.id, (chat) => ({
      ...chat, entries: { ...chat.entries, [mode]: chat.entries[mode].filter((entry) => entry.id !== entryId) },
    }))
    void send(userEntry.text, { echo: false, history })
  }
  const rewindTo = (entryId: string) => {
    const index = entries.findIndex((entry) => entry.id === entryId)
    if (index < 0) return
    const text = entries[index].text
    updateConversation(active.id, (chat) => ({
      ...chat, engineSession: undefined,
      entries: { ...chat.entries, [mode]: chat.entries[mode].slice(0, index) },
    }))
    setDraft(text)
    setStatus('已回退到这条消息之前，内容已放回输入框')
  }
  const saveEdit = () => {
    if (!editing) return
    const text = editing.text.trim()
    if (!text) return
    updateConversation(active.id, (chat) => ({
      ...chat, entries: { ...chat.entries, [mode]: chat.entries[mode].map((entry) => entry.id === editing.id ? { ...entry, text } : entry) },
    }))
    setEditing(null)
  }
  const renameConversation = (chatId: string, title: string) => {
    const name = title.trim()
    if (!name) return setRenaming(null)
    updateConversation(chatId, (chat) => ({ ...chat, title: name }))
    setRenaming(null)
  }
  const deleteConversation = (workspaceId: string, chatId: string) => {
    setState((current) => {
      const workspaces = current.workspaces.map((space) => space.id === workspaceId
        ? { ...space, conversations: space.conversations.filter((chat) => chat.id !== chatId) }
        : space)
      const owner = workspaces.find((space) => space.id === workspaceId)
      const fallback = owner?.conversations[0]?.id ?? workspaces.find((space) => space.conversations.length)?.conversations[0].id
      return { ...current, workspaces, active: current.active === chatId && fallback ? fallback : current.active }
    })
    setConfirming(null)
  }
  const deleteWorkspace = (workspaceId: string) => {
    setState((current) => {
      if (current.workspaces.length < 2) return current
      const workspaces = current.workspaces.filter((space) => space.id !== workspaceId)
      const activeStillThere = workspaces.some((space) => space.conversations.some((chat) => chat.id === current.active))
      return {
        ...current, workspaces,
        active: activeStillThere ? current.active : workspaces[0].conversations[0]?.id ?? current.active,
      }
    })
    setConfirming(null)
  }
  const chooseMode = (next: Mode) => { setMode(next); setDraft('') }
  const placeholders = { chat: '发送消息或描述任务…', meeting: '把要讨论的问题交给主持人…', flow: '描述工作流的目标与交付要求…' }
  const empty = { chat: '开始新对话', meeting: '向主持人提交议题', flow: '提交任务后，节点会按连线交接' }
  const modelLabel = selectedRole.model || state.providers.find((provider) => provider.id === selectedRole.provider)?.model || '未配置模型'
  const roleGroups = [...new Set(state.roles.map((role) => role.category || '自定义'))]
    .map((category) => [category, state.roles.filter((role) => (role.category || '自定义') === category)] as const)
    .filter(([, list]) => list.length > 0)
  const recent = state.workspaces.flatMap((space) => space.conversations.map((chat) => ({ space, chat })))
    .sort((left, right) => (right.chat.updatedAt ?? 0) - (left.chat.updatedAt ?? 0))
  const switchTo = (chatId: string) => {
    // 折叠着的工作区里选中会话时自动展开，否则当前会话会在侧栏里消失。
    const owner = state.workspaces.find((space) => space.conversations.some((chat) => chat.id === chatId))
    if (owner) {
      setCollapsed((current) => {
        if (!current.has(owner.id)) return current
        const next = new Set(current)
        next.delete(owner.id)
        return next
      })
    }
    setState((current) => ({ ...current, active: chatId }))
    setDraft('')
    setStatus('')
  }
  const toggleWorkspace = (workspaceId: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(workspaceId)) next.delete(workspaceId)
    else next.add(workspaceId)
    return next
  })
  return (
    <div className={clsx('shell', inspectorOpen && 'inspector-open')}>
      <aside className="rail">
        <div className="rail-head">
          <span className="ws-mark" aria-hidden="true">S</span>
          <span className="ws-name">Sagent</span>
          <span className="brand-version">本地</span>
        </div>
        <nav className="nav" aria-label="主导航">
          <button className="nav-row" disabled={running} onClick={() => addConversation(workspace.id)}>
            <MessageSquarePlus size={15} />新建会话
          </button>
          <button className="nav-row" disabled={running || choosingDirectory} onClick={openWorkspace}>
            <FolderOpen size={15} />{choosingDirectory ? '正在选择…' : '新建工作区'}
          </button>
          <button className="nav-row" onClick={() => setSettings('roles')}>
            <Users size={15} />角色与 API<span className="badge">{state.roles.length}</span>
          </button>
        </nav>

        <div className="rail-scroll">
          <div className="section">
            <div className="section-head">
              <button className="section-toggle" data-level={recentLevel} onClick={() => setRecentLevel((level) => (level + 1) % 3)}>
                <ChevronRight size={11} className="chev" />最近
              </button>
            </div>
            {(recentLevel === 0 ? recent.slice(0, 12) : recentLevel === 1 ? recent.slice(0, 4) : []).map(({ space, chat }) => (
              <div className="row" key={chat.id}>
                {renaming?.id === chat.id ? (
                  <input className="rename-input" autoFocus value={renaming.value}
                    onChange={(event) => setRenaming({ id: chat.id, value: event.target.value })}
                    onBlur={() => renameConversation(chat.id, renaming.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') renameConversation(chat.id, renaming.value)
                      if (event.key === 'Escape') setRenaming(null)
                    }} />
                ) : (
                  <>
                    <button disabled={running} className={clsx('leaf', chat.id === active.id && 'on')}
                      title={`${space.name} · ${chat.title}`} onClick={() => switchTo(chat.id)}>
                      <span className="leaf-title">{chat.title}</span>
                      <span className="leaf-time">{relativeTime(chat.updatedAt)}</span>
                    </button>
                    <button className="icon-btn row-more" aria-label={`${chat.title} 的更多操作`}
                      aria-expanded={chatMenu === chat.id} onClick={() => setChatMenu(chatMenu === chat.id ? null : chat.id)}>
                      <MoreHorizontal size={14} />
                    </button>
                    {chatMenu === chat.id && (
                      <div className="popover" role="menu">
                        <button role="menuitem" onClick={() => { setRenaming({ id: chat.id, value: chat.title }); setChatMenu(null) }}><Pencil size={14} />重命名</button>
                        <button role="menuitem" onClick={() => { setConfirming({ kind: 'chat', id: chat.id, workspaceId: space.id, name: chat.title }); setChatMenu(null) }}><Trash2 size={14} />删除会话</button>
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
            {recentLevel === 2 && <p className="section-hint">已收起 · 再点「最近」展开</p>}
          </div>

          <div className="section">
            <div className="section-head">
              <button className="section-toggle" data-level={workspaceLevel} onClick={() => setWorkspaceLevel((level) => (level + 1) % 3)}>
                <ChevronRight size={11} className="chev" />工作区
              </button>
            </div>
            {state.workspaces.map((item) => {
              const open = workspaceLevel === 2 ? false : workspaceLevel === 1 ? item.id === workspace.id : !collapsed.has(item.id)
              return (
                <div className={clsx('ws-group', item.id === workspace.id && 'on')} key={item.id}>
                  <div className="ws-head">
                    <button className="ws-toggle" aria-expanded={open} aria-controls={`ws-${item.id}`}
                      title={item.directory || '尚未选择目录'} onClick={() => toggleWorkspace(item.id)}>
                      <ChevronRight size={12} className="chev" />
                      <FolderOpen size={14} />
                      <span>{item.name}</span>
                    </button>
                    <button className="icon-btn ws-add" title="新建会话" aria-label={`在${item.name}新建会话`} disabled={running}
                      onClick={() => addConversation(item.id)}><MessageSquarePlus size={13} /></button>
                    <button className="icon-btn ws-more" aria-label={`${item.name} 的更多操作`} aria-expanded={workspaceMenu === item.id}
                      onClick={() => setWorkspaceMenu(workspaceMenu === item.id ? null : item.id)}><MoreHorizontal size={14} /></button>
                    {workspaceMenu === item.id && (
                      <div className="popover" role="menu">
                        <button role="menuitem" onClick={() => { addConversation(item.id); setWorkspaceMenu(null) }}><MessageSquarePlus size={14} />新建会话</button>
                        <button role="menuitem" onClick={() => { openWorkspace(); setWorkspaceMenu(null) }}><FolderOpen size={14} />新建工作区</button>
                        <button role="menuitem" disabled={!item.directory || !window.sagentDesktop}
                          onClick={() => { void window.sagentDesktop?.openDirectory(item.directory).catch((error: Error) => setStatus(error.message)); setWorkspaceMenu(null) }}>
                          <FolderOpen size={14} />打开文件夹
                        </button>
                        <button role="menuitem" onClick={() => { setWorkspaceForm({ name: item.name, directory: item.directory, edit: item.id }); setWorkspaceMenu(null) }}><Pencil size={14} />重命名工作区</button>
                        <button role="menuitem" disabled={state.workspaces.length < 2}
                          onClick={() => { setConfirming({ kind: 'workspace', id: item.id, name: item.name }); setWorkspaceMenu(null) }}>
                          <Trash2 size={14} />删除工作区
                        </button>
                      </div>
                    )}
                  </div>
                  {open && (
                    <div className="ws-items" id={`ws-${item.id}`}>
                      {item.conversations.map((chat) => (
                        <div className="row" key={chat.id}>
                          {renaming?.id === chat.id ? (
                            <input className="rename-input" autoFocus value={renaming.value}
                              onChange={(event) => setRenaming({ id: chat.id, value: event.target.value })}
                              onBlur={() => renameConversation(chat.id, renaming.value)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') renameConversation(chat.id, renaming.value)
                                if (event.key === 'Escape') setRenaming(null)
                              }} />
                          ) : (
                            <>
                              <button disabled={running} className={clsx('leaf sub', chat.id === active.id && 'on')}
                                title={chat.title} onClick={() => switchTo(chat.id)}>
                                <span className="leaf-title">{chat.title}</span>
                                <span className="leaf-time">{relativeTime(chat.updatedAt)}</span>
                              </button>
                              <button className="icon-btn row-more" aria-label={`${chat.title} 的更多操作`}
                                aria-expanded={chatMenu === chat.id} onClick={() => setChatMenu(chatMenu === chat.id ? null : chat.id)}>
                                <MoreHorizontal size={14} />
                              </button>
                              {chatMenu === chat.id && (
                                <div className="popover" role="menu">
                                  <button role="menuitem" onClick={() => { setRenaming({ id: chat.id, value: chat.title }); setChatMenu(null) }}><Pencil size={14} />重命名</button>
                                  <button role="menuitem" onClick={() => { setConfirming({ kind: 'chat', id: chat.id, workspaceId: item.id, name: chat.title }); setChatMenu(null) }}><Trash2 size={14} />删除会话</button>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      ))}
                      {!item.conversations.length && <p className="ws-empty">没有会话，点上面的 ＋ 新建</p>}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        <div className="rail-foot">
          <button className="nav-row" onClick={() => setSettings('account')}>
            <Settings2 size={15} />设置与更新
          </button>
          <button className="account" onClick={() => setSettings('account')} title="账户与工作区设置">
            <span className="avatar" aria-hidden="true">{selectedRole.name.slice(0, 1)}</span>
            <span className="account-info">
              <strong>{selectedRole.name}</strong>
              <span>{workspace.name}</span>
            </span>
          </button>
        </div>
      </aside>

      <main className="stage">
        <header className="stage-head">
          <div className="stage-heading">
            <div className="stage-location">
              <button className="stage-folder" title={workspace.directory ? `打开 ${workspace.directory}` : '尚未选择目录'}
                disabled={!workspace.directory || !window.sagentDesktop}
                onClick={() => void window.sagentDesktop?.openDirectory(workspace.directory).catch((error: Error) => setStatus(error.message))}>
                <FolderOpen size={12} />{workspace.name}
              </button>
            </div>
            <h1 title={active.title}>{active.title}</h1>
          </div>
          <div className="segmented" aria-label="工作模式">
            {(Object.keys(modes) as Mode[]).map((item) => (
              <button key={item} className={clsx(mode === item && 'on')} aria-pressed={mode === item} disabled={running} onClick={() => chooseMode(item)}>{modes[item]}</button>
            ))}
          </div>
          <button className="inspector-toggle" type="button" aria-expanded={inspectorOpen} aria-controls="conversation-inspector"
            onClick={() => setInspectorOpen((open) => !open)}><PanelRight size={14} />会话设置</button>
        </header>
        <div className="stage-body">
          {mode === 'flow' && <Canvas key={active.id} graph={active.graph} roles={state.roles} locked={running} templates={state.templates || []}
            saveTemplate={(template) => setState((current) => ({ ...current, templates: [...(current.templates || []).filter((item) => item.id !== template.id), template] }))}
            update={(change) => updateConversation(active.id, (chat) => ({ ...chat, graph: change(chat.graph) }))} />}
          {mode === 'meeting' && (
            <section className="meeting-board">
              <div className="board-top"><h2>{result?.title || '会议大屏'}</h2>
                {result && <button onClick={() => download(result.title, result.text)}><Download size={13} />纪要</button>}
              </div>
              {result ? <MarkdownReply text={result.text} /> : <div className="seats">
                {[host, ...participants].map((role, index) => (
                  <div className="seat" key={role.id}><span className={index === 0 ? 'host' : ''}>{role.name.slice(0, 2)}</span>
                    <strong>{role.name}</strong><small>{index === 0 ? '主持' : '与会'}</small></div>
                ))}
              </div>}
            </section>
          )}
          <section className="transcript" aria-label={mode === 'flow' ? '运行记录与交接文档' : '对话记录'}>
            {mode !== 'chat' && <div className="board-top"><h2>{mode === 'meeting' ? '会议过程' : '运行与交接记录'}</h2>
              {!!entries.length && <button onClick={() => download(`${active.title}-${modes[mode]}记录`, entries.map((entry) => `## ${entry.title}\n\n${entry.text}`).join('\n\n'))}><Download size={13} />导出</button>}
            </div>}
            {!entries.length && mode === 'chat' && (
              <div className="welcome">
                <div className="welcome-mark" aria-hidden="true">S</div>
                <h2>{workspace.name}里要做什么？</h2>
                <p>{selectedRole.name}会用 {modelLabel} 直接动手，需要时通过 OpenCode 读写工作区文件。</p>
                <div className="welcome-actions">
                  {['梳理这个目录的结构', '写一份发布说明', '检查最近的代码改动'].map((sample) => (
                    <button key={sample} type="button" className="chip" onClick={() => setDraft(sample)}>{sample}</button>
                  ))}
                </div>
              </div>
            )}
            {!entries.length && mode !== 'chat' && <p className="empty">{empty[mode]}</p>}
            {mode === 'chat' && chatRunning && <article className="entry assistant-entry is-streaming" aria-live="polite">
              <div className="assistant-heading"><span className="agent-avatar">{selectedRole.name.slice(0, 1)}</span><h3>{selectedRole.name}</h3><small>{streamingText ? '正在回复' : '正在思考'}</small></div>
              {liveActivity.length > 0 && <details className="activity-list" open>
                <summary><Wrench size={12} />{liveActivity.at(-1)?.title || '正在处理'} · {liveActivity.length} 项</summary>
                {liveActivity.map((activity) => <div className="activity-row" key={activity.id}><span className="activity-dot"><ChevronRight size={11} /></span><div><strong>{activity.title}</strong>{activity.detail && <pre>{activity.detail}</pre>}</div></div>)}
              </details>}
              {streamingText && <MarkdownReply text={streamingText} />}
            </article>}
            {entries.map((entry) => {
              if (entry.kind === 'user') {
                return (
                  <article key={entry.id} className="entry user">
                    {editing?.id === entry.id ? (
                      <div className="edit-box">
                        <textarea autoFocus rows={3} value={editing.text}
                          onChange={(event) => setEditing({ id: entry.id, text: event.target.value })}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') setEditing(null)
                            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') saveEdit()
                          }} />
                        <div className="edit-actions">
                          <button type="button" onClick={() => setEditing(null)}>取消</button>
                          <button type="button" className="primary-button" onClick={saveEdit}>保存</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="entry-text">{entry.text}</p>
                        <div className="msg-actions">
                          <time>{timeLabel(entry.at)}</time>
                          <button title="复制" aria-label="复制" onClick={() => copyEntry(entry.text)}><Copy size={13} /></button>
                          <button title="编辑" aria-label="编辑" onClick={() => setEditing({ id: entry.id, text: entry.text })}><Pencil size={13} /></button>
                          <button title="回退到这里" aria-label="回退到这里" onClick={() => rewindTo(entry.id)}><RotateCcw size={13} /></button>
                        </div>
                      </>
                    )}
                  </article>
                )
              }
              if (entry.kind === 'reply') {
                return (
                  <article key={entry.id} className="entry reply">
                    <div className="assistant-heading">
                      <span className="agent-avatar">{entry.title.slice(0, 1)}</span>
                      <h3>{entry.title}</h3>
                      {typeof entry.ms === 'number' && <small className="meta">已处理 {(entry.ms / 1000).toFixed(1)}s</small>}
                    </div>
                    {(entry.activities?.length || (entry.changes?.length ?? 0) > 0) && <details className="activity-list" open={chatRunning && entry.id === entries.findLast((item) => item.kind === 'reply')?.id}>
                      <summary><Wrench size={12} />{entry.activities?.length ? `${entry.activities.length} 项执行记录` : '文件改动'}</summary>
                      {entry.activities?.map((activity) => <div className="activity-row" key={activity.id}><span className="activity-dot"><ChevronRight size={11} /></span><div><strong>{activity.title}</strong>{activity.detail && <pre>{activity.detail}</pre>}</div></div>)}
                    </details>}
                    {entry.text ? <MarkdownReply text={entry.text} /> : null}
                    <div className="msg-actions">
                      <button title="复制" onClick={() => copyEntry(entry.text)}><Copy size={13} />复制</button>
                      <button title="重新生成" disabled={running} onClick={() => regenerate(entry.id)}><RefreshCw size={13} />重新生成</button>
                      {entry.model && <span className="meta model">{entry.model}</span>}
                      <time>{timeLabel(entry.at)}</time>
                    </div>
                  </article>
                )
              }
              return (
                <article key={entry.id} className={clsx('entry', entry.kind)}>
                  <div className="board-top"><h3>{entry.round && <small>第 {entry.round} 轮 · </small>}{entry.title}</h3>
                    {(entry.kind === 'result' || entry.kind === 'handoff') && <button onClick={() => download(entry.title, entry.text)}><Download size={13} />下载</button>}
                  </div>
                  {entry.kind === 'error' ? <p className="entry-text">{entry.text}</p> : entry.text ? <MarkdownReply text={entry.text} /> : null}
                </article>
              )
            })}
            <div ref={lastEntry} />
          </section>
        </div>
        {(status || storageError) && <p className="status" role="status">{storageError || status}</p>}
        <form className="composer" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          {mode === 'chat' && running && (liveChanges.length > 0 || (!liveActivity.length && !streamingText)) && <div className="run-summary" aria-live="polite">
            {liveChanges.length ? <><strong>{liveChanges.length} 个文件已更改</strong><span className="added">+{liveChanges.reduce((sum, change) => sum + change.additions, 0)}</span><span className="removed">−{liveChanges.reduce((sum, change) => sum + change.deletions, 0)}</span></>
              : <><span className="agent-indicator" />{streamingText ? '正在生成回复…' : '正在启动 Agent…'}</>}
          </div>}
          <div className="composer-card">
            <textarea aria-label="输入消息" placeholder={placeholders[mode]} rows={2} value={draft} disabled={running}
              onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void submit() }
              }} />
            <div className="composer-bar">
              <button type="button" className="icon-btn" title="新建会话" aria-label="新建会话" disabled={running}
                onClick={() => addConversation(workspace.id)}><MessageSquarePlus size={15} /></button>
              <button type="button" className="chip" title={workspace.directory ? `打开 ${workspace.directory}` : '尚未选择目录'}
                disabled={!workspace.directory || !window.sagentDesktop}
                onClick={() => void window.sagentDesktop?.openDirectory(workspace.directory).catch((error: Error) => setStatus(error.message))}>
                <FolderOpen size={12} />{workspace.name}
              </button>
              <button type="button" className={clsx('chip', workspace.fullAccess && 'on')}
                title="OpenCode 是否可在工作区读写文件" aria-pressed={workspace.fullAccess} disabled={running}
                onClick={() => updateWorkspace({ fullAccess: !workspace.fullAccess })}>
                <ShieldCheck size={12} />完全访问
              </button>
              <span className="spacer" />
              <div className="role-picker">
                <button type="button" className="chip" aria-expanded={rolePicker} title="更换回答角色"
                  onClick={() => setRolePicker((open) => !open)}>
                  <Cpu size={12} />{selectedRole.name} · {modelLabel}
                </button>
                {rolePicker && (
                  <div className="popover role-popover" role="menu">
                    {roleGroups.map(([category, list]) => (
                      <div className="popover-group" key={category}>
                        <span className="popover-label">{category}</span>
                        {list.map((role) => (
                          <button key={role.id} role="menuitem" className={clsx(role.id === selectedRole.id && 'on')}
                            onClick={() => {
                              updateConversation(active.id, (chat) => ({ ...chat, role: role.id, engineSession: undefined }))
                              setRolePicker(false)
                            }}>
                            <span>{role.name}</span>
                            <small>{role.model || state.providers.find((provider) => provider.id === role.provider)?.model}</small>
                          </button>
                        ))}
                      </div>
                    ))}
                    <button className="popover-more" onClick={() => { setRolePicker(false); setSettings('roles') }}>管理角色与 API</button>
                  </div>
                )}
              </div>
              {running
                ? <button type="button" className="send-btn stop" title="停止" aria-label="停止" onClick={() => {
                  if (!currentRun) abort.current?.abort()
                  else void request('runs/cancel', { id: currentRun.id }).catch((error: Error) => setStatus(error.message))
                }}><Square size={12} fill="currentColor" /></button>
                : <button className="send-btn" title={mode === 'meeting' ? '开始会议' : mode === 'flow' ? '运行工作流' : '发送'}
                  aria-label={mode === 'meeting' ? '开始会议' : mode === 'flow' ? '运行工作流' : '发送'} disabled={!draft.trim()}><ArrowUp size={16} /></button>}
            </div>
          </div>
          <p className="composer-foot">Ctrl + Enter 发送 · 记录与凭据保存在本机</p>
        </form>
      </main>

      <aside className="inspector" id="conversation-inspector" aria-label="会话设置" hidden={!inspectorOpen}>
        <div className="inspector-head"><h2>会话设置</h2><button type="button" onClick={() => setInspectorOpen(false)}>关闭</button></div>
        <fieldset disabled={running}>
          {mode === 'chat' ? <section className="panel">
            <label>角色分类<select value={selectedRole.category || '全部'} onChange={(event) => setRoleCategory(event.target.value)}>
              <option>全部</option>{[...new Set(state.roles.map((role) => role.category || '自定义'))].map((category) => <option key={category}>{category}</option>)}
            </select></label>
            <label>对话角色<select value={selectedRole.id} onChange={(event) => {
              const role = event.target.value
              updateConversation(active.id, (chat) => ({ ...chat, role, engineSession: undefined }))
            }}>{state.roles.filter((role) => roleCategory === '全部' || role.category === roleCategory).map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
          </section> : <section className="panel">
            {mode === 'meeting' && <label>主持人<select value={host.id} onChange={(event) => {
              const nextHost = event.target.value
              updateConversation(active.id, (chat) => ({ ...chat, host: nextHost }))
            }}>{state.roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>}
            <label>会议轮次上限<select value={active.rounds} onChange={(event) => {
              const rounds = Number(event.target.value)
              updateConversation(active.id, (chat) => ({ ...chat, rounds }))
            }}>{Array.from({ length: 8 }, (_, index) => <option key={index} value={index + 1}>{index + 1}</option>)}</select></label>
            <h3>{mode === 'meeting' ? '与会者' : '会议节点与会者'}</h3>
            {state.roles.filter((role) => mode === 'flow' || role.id !== host.id).map((role) => (
              <label className="check role-check" key={role.id}>
                <input type="checkbox" checked={active.participants.includes(role.id)} onChange={(event) => {
                  const checked = event.target.checked
                  updateConversation(active.id, (chat) => ({
                    ...chat, participants: checked ? [...chat.participants, role.id] : chat.participants.filter((item) => item !== role.id),
                  }))
                }} />
                <span>{role.name}<small>{role.model || state.providers.find((provider) => provider.id === role.provider)?.model}</small></span>
              </label>
            ))}
          </section>}
          <section className="panel">
            <h3>工作区</h3>
            <div className="path" title={workspace.directory}>{workspace.directory || '正在读取目录'}</div>
            <button className="ghost-btn" onClick={() => setWorkspaceForm({ name: workspace.name, directory: workspace.directory, edit: workspace.id })}>编辑工作区</button>
            <label className="check permission"><input type="checkbox" checked={workspace.fullAccess} onChange={(event) => updateWorkspace({ fullAccess: event.target.checked })} />OpenCode 完全权限</label>
          </section>
          <section className="panel">
            <h3>工作区技能</h3>
            {!skillList.length && <p className="muted">此目录没有可用技能</p>}
            {skillList.map((skill) => (
              <label key={skill} className="check"><input type="checkbox" checked={workspace.skills.includes(skill)} onChange={(event) => {
                updateWorkspace({ skills: event.target.checked ? [...workspace.skills, skill] : workspace.skills.filter((item) => item !== skill) })
              }} />{skill}</label>
            ))}
          </section>
        </fieldset>
      </aside>

      {settings && <Settings roles={state.roles} providers={state.providers}
        saveRoles={(roles: Role[]) => setState((current) => ({ ...current, roles }))}
        saveProviders={(providers: Provider[]) => setState((current) => ({ ...current, providers }))}
        close={() => setSettings(null)} workspace={workspace} activeRole={selectedRole} initial={settings}
        onEditWorkspace={() => {
          setSettings(null)
          setWorkspaceForm({ name: workspace.name, directory: workspace.directory, edit: workspace.id })
        }} />}
      {workspaceForm && <div className="modal-wrap"><form className="modal small" role="dialog" aria-modal="true" aria-label="工作区设置"
        onSubmit={(event) => { event.preventDefault(); void saveWorkspace() }}>
        <header><h2>{workspaceForm.edit ? '编辑工作区' : '新建工作区'}</h2><button type="button" onClick={() => { setWorkspaceForm(undefined); setStatus('') }}>关闭</button></header>
        <label>名称<input value={workspaceForm.name} onChange={(event) => setWorkspaceForm({ ...workspaceForm, name: event.target.value })} required /></label>
        <div className="directory-picker">
          <label>本机目录<input title={workspaceForm.directory} value={workspaceForm.directory}
            onChange={(event) => setWorkspaceForm({ ...workspaceForm, directory: event.target.value })} required /></label>
          {window.sagentDesktop && <button type="button" disabled={choosingDirectory || workspaceSaving}
            onClick={() => void chooseDirectory(true)}>浏览文件夹</button>}
        </div>
        {status && <p role="status">{status}</p>}
        <button className="send-btn" disabled={workspaceSaving}>{workspaceSaving ? '保存中…' : '保存工作区'}</button>
      </form></div>}
      {confirming && <div className="modal-wrap"><div className="modal small" role="dialog" aria-modal="true" aria-label="确认删除">
        <header><h2>{confirming.kind === 'chat' ? '删除会话' : '删除工作区'}</h2>
          <button className="icon-btn" aria-label="关闭" onClick={() => setConfirming(null)}><X size={16} /></button></header>
        <p className="hint">确定删除「{confirming.name}」吗？{confirming.kind === 'workspace' ? '其中的会话也会一起删除。' : '该会话的记录会一并移除。'}此操作不可撤销。</p>
        <div className="inline-actions">
          <button type="button" onClick={() => setConfirming(null)}>取消</button>
          <button type="button" className="danger-button"
            onClick={() => confirming.kind === 'chat' ? deleteConversation(confirming.workspaceId || '', confirming.id) : deleteWorkspace(confirming.id)}>删除</button>
        </div>
      </div></div>}
      {!splashDone && <Splash ready={booted} onDone={() => setSplashDone(true)} />}
    </div>
  )
}




