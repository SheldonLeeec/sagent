import { useEffect, useRef, useState } from 'react'
import { Folder, Panel } from './icons'
import { Rail } from './Rail'
import { ChatView } from './ChatView'
import { RolePalette } from './RolePalette'
import { MeetingLog, MeetingView } from './MeetingView'
import { initialMeeting, applyMeetingEvent, fromMeetingSnapshot } from './runtime/meetingState'
import { createMeetingClient } from './runtime/meeting'
import { FlowView, initialFlow } from './FlowView'
import type { FlowBlock, FlowState } from './FlowView'
import { Composer } from './Composer'
import { SettingsView } from './SettingsView'
import type { SettingsSection } from './SettingsView'
import { SignInDialog, loadAccounts, loadActiveAccount, saveAccounts, saveActiveAccount, seedAccounts } from './Accounts'
import type { Account } from './Accounts'
import { WorkspaceDialog } from './WorkspaceDialog'
import { loadJson, saveJson } from './storage'
import { providers as seedProviders, roles as seedRoles, seedGroups, workspaces } from './data'
import type { Conversation, Entry, Mode, Workspace } from './data'
import type { MeetingState } from './MeetingView'
import type { Provider, Role, RoleGroup } from './data'
import { createRunStore } from './runtime/runStore'
import { createMockAdapter } from './runtime/adapters/mock'
import { createHttpAdapter } from './runtime/adapters/http'
import { createHttpTransport } from './runtime/transport'
import { applyEvent } from './runtime/project'
import { chatSpec } from './runtime/spec'
import { api, toProvider } from './api'
import { PROTOCOL_VERSION } from '../shared/protocol'
import { createLocalStore } from './runtime/store'
import type { Store } from './runtime/store'

/** 会话/工作区 id 用时间戳 + 递增，避免刷新后 seq 归零撞号。 */
let localSeq = 0
const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${localSeq++}`

const modes: { id: Mode; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'meeting', label: '会议室' },
  { id: 'flow', label: '工作流' },
]

const savedFlow = loadJson<Partial<FlowState>>('sagent-flow', {})

/* 存储端口：现在只有本地实现，换 HttpStore 时这里改一行 */
const store: Store = createLocalStore(window.localStorage)
const boot = store.loadSync?.() ?? {}

/* 所有在跑的 run 都由 runtime 管：App 只把事件折进界面，不再自己记定时器 */
const transport = createHttpTransport()
/* 想看演示回放就 `VITE_ADAPTER=mock npm run dev`，默认走真模型 */
const runs = createRunStore(import.meta.env.VITE_ADAPTER === 'mock' ? createMockAdapter() : createHttpAdapter(transport))
/* 会议是长连接：整个页面只用一个客户端，避免每次渲染都重建 */
const meetingClient = createMeetingClient()

/** 上次关窗/刷新时正在跑的回复：定时器已经没了，恢复成「已停止」，否则会永久占着输入区。 */
function reviveWorkspaces(list: Workspace[]): Workspace[] {
  return list.map((workspace) => ({
    ...workspace,
    conversations: workspace.conversations.map((chat) => ({
      ...chat,
      entries: chat.entries.map((entry) => entry.running
        ? { ...entry, running: false, stopped: true, text: entry.text || '上次运行被中断，没有留下结论。' }
        : entry),
    })),
  }))
}

export function App() {
  const [mode, setMode] = useState<Mode>('chat')
  const [wsId, setWsId] = useState('ws-main')
  const [convId, setConvId] = useState('c1')
  const [roleId, setRoleId] = useState('implementer')
  const [draft, setDraft] = useState('')
  const [settings, setSettings] = useState(false)
  const [spaces, setSpaces] = useState<Workspace[]>(() => reviveWorkspaces(boot.workspaces ?? workspaces))
  /* 窄窗口里侧栏是抽屉，默认收起；宽屏才默认展开，免得一进来就盖住画布 */
  const [inspector, setInspector] = useState(() => window.innerWidth > 1180)
  const [meeting, setMeeting] = useState<MeetingState>(initialMeeting)
  const [flow, setFlow] = useState<FlowState>(() => ({ ...initialFlow, ...savedFlow, running: false, activeIds: [], doneIds: [], log: [], progress: '' }))
  const [roleList, setRoleList] = useState<Role[]>(() => boot.roles ?? seedRoles)
  /* provider 归服务端：先拿种子占位，启动后立刻从 /api/providers 覆盖 */
  const [providerList, setProviderList] = useState<Provider[]>(seedProviders)
  const [providerError, setProviderError] = useState<string | null>(null)
  const [roleGroups, setRoleGroups] = useState<RoleGroup[]>(() => boot.groups ?? seedGroups)
  const [theme, setTheme] = useState(() => localStorage.getItem('sagent-theme') ?? 'slate')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('account')
  const [accounts, setAccounts] = useState<Account[]>(loadAccounts)
  const [accountId, setAccountId] = useState<string | null>(() => loadActiveAccount(loadAccounts()))
  const [accountDialog, setAccountDialog] = useState(false)
  const [wsDialog, setWsDialog] = useState(false)
  const [confirm, setConfirm] = useState<{ title: string; body: string; label: string; run: () => void } | null>(null)
  const [composerFocus, setComposerFocus] = useState(0)
  const [roleUsage, setRoleUsage] = useState<Record<string, number>>(() => boot.roleUsage ?? {
    implementer: 24, architect: 18, reviewer: 12, analyst: 9, writer: 6, host: 4,
  })

  const account = accounts.find((item) => item.id === accountId) ?? null

  /** provider 与密钥都在服务端；界面只拿「配置 + 有没有密钥」，永远拿不到密钥值 */
  const refreshProviders = async () => {
    try {
      const { providers } = await api.listProviders()
      setProviderList(providers.map(toProvider))
      setProviderError(null)
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : String(error))
    }
  }

  useEffect(() => {
    void refreshProviders()
  }, [])

  useEffect(() => saveAccounts(accounts), [accounts])
  useEffect(() => saveActiveAccount(accountId), [accountId])
  useEffect(() => { void store.saveWorkspaces(spaces) }, [spaces])
  useEffect(() => { void store.saveRoles(roleList) }, [roleList])
  useEffect(() => { void store.saveGroups(roleGroups) }, [roleGroups])
  useEffect(() => { void store.saveRoleUsage(roleUsage) }, [roleUsage])
  useEffect(() => {
    const { blocks, edges, startId, zoom, panX, panY } = flow
    saveJson('sagent-flow', { blocks, edges, startId, zoom, panX, panY })
  }, [flow])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('sagent-theme', theme)
  }, [theme])

  const openSettings = (section: SettingsSection = 'account') => {
    setSettingsSection(section)
    setSettings(true)
  }

  const role = roleList.find((item) => item.id === roleId) ?? roleList[0]
  const flowHistory = useRef<FlowState[]>([])
  const meetingAbort = useRef<AbortController | null>(null)
  useEffect(() => () => runs.stopAll(), [])
  useEffect(() => () => meetingAbort.current?.abort(), [])

  /**
   * 刷新恢复：本地只记会议 id，状态一律从服务端拉。
   * 两份真相迟早会不一致 —— 服务端还在跑，本地却以为是停的。
   */
  useEffect(() => {
    const id = loadJson<string | null>('sagent-meeting-id', null)
    if (!id) return
    void meetingClient.snapshot(id)
      .then((snapshot) => {
        if (!snapshot) return
        setMeeting(fromMeetingSnapshot(snapshot))
        if (snapshot.status === 'running' || snapshot.status === 'waiting_input') {
          void followMeeting(id, snapshot.lastSeq)
        }
      })
      .catch(() => { /* 服务没起来就当没有历史会议 */ })
  }, [])

  useEffect(() => {
    if (meeting.meetingId) saveJson('sagent-meeting-id', meeting.meetingId)
  }, [meeting.meetingId])

  const workspace = spaces.find((item) => item.id === wsId) ?? spaces[0]
  const providerReady = providerList.some((item) => item.keyConfigured)
  const blank: Conversation = { id: 'blank', title: '新对话', updatedAt: '', role: roleId, entries: [] }
  const conversation = workspace.conversations.find((item) => item.id === convId) ?? workspace.conversations[0] ?? blank
  const running = Boolean(conversation.entries.find((entry) => entry.kind === 'reply' && entry.running))

  /* 会话自带角色：切换会话时跟着切，改角色时写回会话 */
  const resolveRoleId = (value?: string) => roleList.find((item) => item.id === value || item.name === value)?.id ?? 'implementer'

  const switchTo = (workspaceId: string, conversationId: string) => {
    setWsId(workspaceId)
    setConvId(conversationId)
    setMode('chat')
    const target = spaces.find((item) => item.id === workspaceId)?.conversations.find((chat) => chat.id === conversationId)
    if (target?.role) setRoleId(resolveRoleId(target.role))
  }

  const changeRole = (nextRoleId: string) => {
    setRoleId(nextRoleId)
    setSpaces((current) => current.map((item) => ({
      ...item,
      conversations: item.conversations.map((chat) => chat.id === convId ? { ...chat, role: nextRoleId } : chat),
    })))
  }

  const addConversation = (workspaceId: string) => {
    const id = uid('c')
    const created: Conversation = { id, title: '新对话', updatedAt: '刚刚', role: roleId, entries: [] }
    setSpaces((current) => current.map((item) => item.id === workspaceId
      ? { ...item, conversations: [created, ...item.conversations] }
      : item))
    setWsId(workspaceId)
    setConvId(id)
    setMode('chat')
  }

  const addWorkspace = (name: string, directory: string) => {
    const id = uid('ws')
    const conversationId = uid('c')
    setSpaces((current) => [...current, {
      id, name, directory, fullAccess: false,
      conversations: [{ id: conversationId, title: '新对话', updatedAt: '刚刚', role: roleId, entries: [] }],
    }])
    setWsId(id)
    setConvId(conversationId)
    setWsDialog(false)
    setMode('chat')
  }

  /** 右键「分组」：把会话挪到目标工作区，而不是只跳过去。 */
  const moveConversation = (conversationId: string, targetWorkspaceId: string) => {
    setSpaces((current) => {
      const source = current.find((item) => item.conversations.some((chat) => chat.id === conversationId))
      const target = current.find((item) => item.id === targetWorkspaceId)
      if (!source || !target || source.id === target.id) return current
      const moving = source.conversations.find((chat) => chat.id === conversationId)!
      return current.map((item) => {
        if (item.id === source.id) return { ...item, conversations: item.conversations.filter((chat) => chat.id !== conversationId) }
        if (item.id === target.id) return { ...item, conversations: [moving, ...item.conversations] }
        return item
      })
    })
    setWsId(targetWorkspaceId)
    setConvId(conversationId)
    setMode('chat')
  }

  const toggleAccess = (workspaceId: string) => {
    setSpaces((current) => current.map((item) => item.id === workspaceId ? { ...item, fullAccess: !item.fullAccess } : item))
  }

  const addFlowBlock = (roleId: string) => {
    updateFlow((current) => {
      const index = current.blocks.length
      const block: FlowBlock = {
        id: `b-${Date.now().toString(36)}-${index}`,
        kind: 'agent',
        roleId,
        label: roleList.find((item) => item.id === roleId)?.name ?? '任务',
        x: 40 + (index % 3) * 210,
        y: 40 + Math.floor(index / 3) * 96,
      }
      return { ...current, blocks: [...current.blocks, block], startId: current.startId ?? block.id }
    })
  }

  /* 工作流撤销：运行中的状态变化不进历史，避免把动画步骤当成可撤销操作 */
  function updateFlow(next: FlowState | ((current: FlowState) => FlowState)) {
    setFlow((current) => {
      const resolved = typeof next === 'function' ? next(current) : next
      if (!current.running && resolved !== current) {
        flowHistory.current.push(current)
        if (flowHistory.current.length > 40) flowHistory.current.shift()
      }
      return resolved
    })
  }

  const undoFlow = () => {
    const previous = flowHistory.current.pop()
    if (previous) setFlow({ ...previous, running: false, activeIds: [] })
  }

  const pinWorkspace = (workspaceId: string) => {
    setSpaces((current) => {
      const target = current.find((item) => item.id === workspaceId)
      if (!target) return current
      const flipped = { ...target, pinned: !target.pinned }
      const rest = current.filter((item) => item.id !== workspaceId)
      return [flipped, ...rest].sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)))
    })
  }

  const renameWorkspace = (workspaceId: string, name: string) => {
    setSpaces((current) => current.map((item) => item.id === workspaceId ? { ...item, name } : item))
  }

  const deleteWorkspace = (workspaceId: string) => {
    if (spaces.length <= 1) return
    const target = spaces.find((item) => item.id === workspaceId)
    target?.conversations.forEach((chat) => chat.entries.forEach((entry) => runs.stop(entry.id)))
    const left = spaces.filter((item) => item.id !== workspaceId)
    setSpaces(left)
    if (workspaceId === wsId) {
      setWsId(left[0].id)
      setConvId(left[0].conversations[0]?.id ?? '')
      setMode('chat')
    }
  }

  const askDeleteWorkspace = (workspaceId: string) => {
    const target = spaces.find((item) => item.id === workspaceId)
    if (!target) return
    if (spaces.length <= 1) { setConfirm({ title: '不能移除最后一个工作区', body: '至少要保留一个工作区，可以先新建再移除。', label: '知道了', run: () => {} }); return }
    setConfirm({
      title: '移除工作区',
      body: `「${target.name}」下的 ${target.conversations.length} 个会话会一起从本机删除，无法恢复。`,
      label: '移除',
      run: () => deleteWorkspace(workspaceId),
    })
  }

  const pinConversation = (conversationId: string) => {
    setSpaces((current) => current.map((item) => {
      const target = item.conversations.find((chat) => chat.id === conversationId)
      if (!target) return item
      const flipped = { ...target, pinned: !target.pinned }
      const rest = item.conversations.filter((chat) => chat.id !== conversationId)
      return { ...item, conversations: [flipped, ...rest].sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))) }
    }))
  }

  const renameConversation = (conversationId: string, title: string) => {
    setSpaces((current) => current.map((item) => ({
      ...item,
      conversations: item.conversations.map((chat) => chat.id === conversationId ? { ...chat, title } : chat),
    })))
  }

  const deleteConversation = (conversationId: string) => {
    const target = spaces.flatMap((item) => item.conversations).find((chat) => chat.id === conversationId)
    target?.entries.forEach((entry) => runs.stop(entry.id))
    setSpaces((current) => current.map((item) => ({
      ...item,
      conversations: item.conversations.filter((chat) => chat.id !== conversationId),
    })))
    if (conversationId === convId) {
      const left = workspace.conversations.filter((chat) => chat.id !== conversationId)
      setConvId(left[0]?.id ?? '')
    }
  }

  const askDeleteConversation = (conversationId: string) => {
    const target = spaces.flatMap((item) => item.conversations).find((chat) => chat.id === conversationId)
    if (!target) return
    setConfirm({
      title: '删除任务',
      body: `「${target.title}」的对话记录会从本机删除，无法恢复。`,
      label: '删除',
      run: () => deleteConversation(conversationId),
    })
  }

  const updateEntry = (workspaceId: string, conversationId: string, entryId: string, patch: (entry: Entry) => Entry) => {
    setSpaces((current) => current.map((item) => item.id !== workspaceId ? item : {
      ...item,
      conversations: item.conversations.map((chat) => chat.id !== conversationId ? chat : {
        ...chat,
        entries: chat.entries.map((entry) => entry.id === entryId ? patch(entry) : entry),
      }),
    }))
  }

  /** 起一次 run：任务说明书交给 runtime，事件折回界面。换 adapter 就能接真模型。 */
  const startRun = (workspaceId: string, conversationId: string, entryId: string, goal: string, history: Entry[]) => {
    const spec = chatSpec({
      id: entryId,
      goal,
      roleId: role.id,
      provider: role.provider ?? providerList[0]?.id ?? 'deepseek',
      model: role.model,
      title: conversation.title,
      origin: {
        threadId: conversationId,
        workspaceId,
        conversationId,
        workspaceDir: workspace.directory,
        fullAccess: workspace.fullAccess,
      },
      history: history
        .filter((entry) => (entry.kind === 'user' || entry.kind === 'reply') && entry.text.trim())
        .map((entry) => ({ role: entry.kind === 'user' ? 'user' as const : 'assistant' as const, text: entry.text })),
    })
    runs.start(spec, {
      onEvent: (event) => updateEntry(workspaceId, conversationId, entryId, (entry) => applyEvent(entry, event)),
    })
  }

  /** 停止 = 让 runtime 发 cancelled 终态，收尾由 applyEvent 统一处理 */
  const stopRun = () => {
    const current = conversation.entries.find((entry) => entry.kind === 'reply' && entry.running)
    if (!current) return
    runs.stop(current.id)
  }

  /* ───────────────────────── 会议室 ───────────────────────── */

  /** 订阅会议事件流。刷新、切走再回来都走这里，靠 from 游标续上。 */
  const followMeeting = async (meetingId: string, from: number) => {
    meetingAbort.current?.abort()
    const controller = new AbortController()
    meetingAbort.current = controller

    try {
      for await (const frame of meetingClient.events(meetingId, from, controller.signal)) {
        if (frame.kind !== 'meeting') continue
        /* 只剥掉信封字段；`round` 留给事件自己（meeting.round 需要它） */
        const { seq: _seq, ts: _ts, meetingId: _id, ...event } = frame.event
        setMeeting((current) => applyMeetingEvent(current, event))
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      setMeeting((current) => ({ ...current, running: false, hostThinking: false, error: message }))
    }
  }

  const startMeeting = (topic: string) => {
    const meetingId = uid('mtg')
    const provider = providerList[0]
    const seats = meeting.seats
      .filter((id) => id !== 'host')
      .map((id) => {
        const item = roleList.find((roleItem) => roleItem.id === id)
        return { id, name: item?.name ?? id, brief: item?.description }
      })

    setMeeting({
      ...initialMeeting,
      meetingId,
      topic,
      seats: meeting.seats,
      running: true,
      round: 1,
    })

    void meetingClient
      .start({
        protocol: PROTOCOL_VERSION,
        meetingId,
        workspaceId: wsId,
        topic,
        seats,
        providerId: provider?.id ?? 'deepseek',
        model: provider?.defaultModel ?? role.model,
        workspaceDir: workspace.directory,
      })
      .then(() => followMeeting(meetingId, 0))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        setMeeting((current) => ({ ...current, running: false, error: message }))
      })
  }

  const answerMeeting = (value: string) => {
    const meetingId = meeting.meetingId
    if (!meetingId) return
    setMeeting((current) => ({
      ...current,
      asking: null,
      running: true,
      log: [...current.log, {
        id: `ans-${Date.now()}`,
        roleId: 'you',
        name: '你',
        round: current.round,
        kind: 'answer',
        text: value,
      }],
    }))
    void meetingClient.answer(meetingId, value).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      setMeeting((current) => ({ ...current, running: false, error: message }))
    })
  }

  const stopMeeting = () => {
    if (meeting.meetingId) void meetingClient.cancel(meeting.meetingId)
  }

  const resetMeeting = () => {
    meetingAbort.current?.abort()
    meetingAbort.current = null
    setMeeting((current) => ({ ...initialMeeting, seats: current.seats }))
  }

  const regenerate = (entryId: string) => {
    if (running) return
    const index = conversation.entries.findIndex((entry) => entry.id === entryId)
    const goal = conversation.entries.slice(0, Math.max(index, 0)).reverse()
      .find((entry) => entry.kind === 'user')?.text ?? conversation.title
    const startedAt = Date.now()
    updateEntry(wsId, convId, entryId, (entry) => ({
      ...entry, text: '', trace: [], running: true, stopped: false,
      startedAt, elapsed: undefined, ms: undefined,
    }))
    startRun(wsId, convId, entryId, goal, conversation.entries.slice(0, Math.max(index, 0)))
  }

  const editUserEntry = (entryId: string, text: string) => {
    const body = text.trim()
    if (!body) return
    updateEntry(wsId, convId, entryId, (entry) => ({ ...entry, text: body }))
  }

  const rewindTo = (entryId: string) => {
    const index = conversation.entries.findIndex((entry) => entry.id === entryId)
    if (index < 0) return
    const text = conversation.entries[index].text
    setSpaces((current) => current.map((item) => item.id !== wsId ? item : {
      ...item,
      conversations: item.conversations.map((chat) => chat.id !== convId ? chat : { ...chat, entries: chat.entries.slice(0, index) }),
    }))
    setDraft(text)
    setMode('chat')
    setComposerFocus((value) => value + 1)
  }

  const sendMessage = (text: string) => {
    const body = text.trim()
    if (!body) return
    if (mode === 'meeting') {
      setMeeting((current) => ({
        ...current,
        log: [...current.log, { id: `you-${Date.now()}`, roleId: 'you', name: '你', round: current.round, kind: 'answer', text: body }],
      }))
      setDraft('')
      return
    }
    if (mode !== 'chat') return
    if (running) return
    const startedAt = Date.now()
    const at = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const replyId = `r-${startedAt}`
    /* 空工作区/没有会话时，第一条消息顺手把会话建出来，不能把文字吞掉 */
    const targetId = conversation.id === 'blank' ? uid('c') : conversation.id
    const userEntry: Entry = { id: `u-${startedAt}`, kind: 'user', title: '你', text: body, at }
    const replyEntry: Entry = { id: replyId, kind: 'reply', title: role.name, at, model: role.model, text: '', running: true, startedAt, trace: [] }
    setSpaces((current) => current.map((item) => item.id !== wsId ? item : {
      ...item,
      conversations: item.conversations.some((chat) => chat.id === targetId)
        ? item.conversations.map((chat) => chat.id !== targetId ? chat : {
          ...chat,
          title: chat.title === '新对话' ? body.slice(0, 24) : chat.title,
          updatedAt: '刚刚',
          entries: [...chat.entries, userEntry, replyEntry],
        })
        : [{ id: targetId, title: body.slice(0, 24), updatedAt: '刚刚', role: roleId, entries: [userEntry, replyEntry] }, ...item.conversations],
    }))
    if (targetId !== convId) setConvId(targetId)
    setDraft('')
    startRun(wsId, targetId, replyId, body, conversation.entries)
  }

  /* Ctrl/Cmd + , 打开设置；工作流里 Ctrl/Cmd + Z 撤销 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key === ',') {
        event.preventDefault()
        openSettings('account')
        return
      }
      if (!typing && event.key.toLowerCase() === 'z' && mode === 'flow') {
        event.preventDefault()
        undoFlow()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode])

  return (
    <div className={inspector && mode !== 'chat' && !settings ? 'shell with-inspector' : 'shell'}>
      <Rail
        workspaces={spaces}
        activeWorkspace={wsId}
        activeConversation={convId}
        account={account ?? accounts[0] ?? seedAccounts[0]}
        version="0.1.0"
        onSelectConversation={switchTo}
        onNewConversation={addConversation}
        onNewWorkspace={() => setWsDialog(true)}
        onRenameConversation={renameConversation}
        onDeleteConversation={askDeleteConversation}
        onPinConversation={pinConversation}
        onPinWorkspace={pinWorkspace}
        onRenameWorkspace={renameWorkspace}
        onDeleteWorkspace={askDeleteWorkspace}
        onMoveConversation={moveConversation}
        onOpenSettings={() => openSettings('account')}
        onOpenAppearance={() => openSettings('appearance')}
        onCheckUpdate={() => openSettings('update')}
        onSwitchAccount={() => setAccountDialog(true)}
        onSignOut={() => { setAccountId(null); setAccountDialog(true) }}
      />

      <main className="stage">
        <header className="stage-head">
          <div className="stage-heading">
            <span className="stage-path" title={workspace.directory || '尚未选择目录'}>
              <Folder size={11} />{workspace.directory || workspace.name}
            </span>
            <h1>{conversation.title}</h1>
          </div>
          <div className="stage-tools">
            <div className="segmented">
              {modes.map((item) => (
                <button key={item.id} className={mode === item.id ? 'on' : ''} onClick={() => setMode(item.id)}>
                  {item.label}
                </button>
              ))}
            </div>
            {mode !== 'chat' && (
              <button className="icon-btn" title={mode === 'meeting' ? (inspector ? '隐藏会议记录' : '显示会议记录') : (inspector ? '隐藏角色库' : '显示角色库')}
                onClick={() => setInspector((open) => !open)}><Panel size={15} /></button>
            )}
          </div>
        </header>

        {settings ? (
          <SettingsView key={settingsSection} initialSection={settingsSection}
            onClose={() => setSettings(false)} theme={theme} onTheme={setTheme}
            account={account} accounts={accounts} workspace={workspace}
            onSwitchAccount={() => setAccountDialog(true)}
            onSignOut={() => { setAccountId(null); setAccountDialog(true) }}
            onToggleAccess={() => toggleAccess(wsId)}
            roles={roleList} onPatchRole={(id, patch) => setRoleList((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item))}
            onAddRole={(role) => setRoleList((current) => [...current, role])}
            providers={providerList} providerError={providerError} onRefreshProviders={refreshProviders}
            groups={roleGroups} onChangeGroups={setRoleGroups} />
        ) : (
          <>
            <div className="stage-body">
              {mode === 'chat' && (
                <ChatView conversation={conversation} roleName={role.name}
                  onRegenerate={regenerate}
                  onEditUser={editUserEntry}
                  onRewind={rewindTo}
                  onPickSample={(text) => { setDraft(text); setComposerFocus((value) => value + 1) }} />
              )}
              {mode === 'meeting' && (
                <MeetingView state={meeting} onChange={setMeeting} roles={roleList}
                  onStart={startMeeting} onAnswer={answerMeeting} onStop={stopMeeting} onReset={resetMeeting} />
              )}
              {mode === 'flow' && (
                <FlowView state={flow} onChange={updateFlow} roles={roleList}
                  canUndo={flowHistory.current.length > 0} onUndo={undoFlow}
                  onOpenLibrary={() => setInspector(true)} />
              )}
            </div>
            {!providerReady && mode === 'chat' && (
              <button className="composer-hint" onClick={() => openSettings('api')}>
                还没有配置 API 密钥 · 点这里去设置
              </button>
            )}
            <Composer
              mode={mode}
              workspace={workspace}
              roleId={roleId}
              roles={roleList}
              groups={roleGroups}
              usage={roleUsage}
              draft={draft}
              running={mode === 'chat' && running}
              focusSignal={composerFocus}
              sendHint={mode === 'flow' ? '工作流用上方的「启动」和模板，输入区不参与' : undefined}
              onStop={stopRun}
              onChangeDraft={setDraft}
              onChangeRole={changeRole}
              onToggleAccess={() => toggleAccess(wsId)}
              onRoleUsed={(id) => setRoleUsage((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }))}
              onManageRoles={() => openSettings('roles')}
              onChangeMode={setMode}
              onSend={sendMessage}
            />
          </>
        )}
      </main>

      {(!account || accountDialog) && (
        <SignInDialog accounts={accounts} activeId={accountId}
          onPick={(id) => { setAccountId(id); setAccountDialog(false) }}
          onCreate={(next) => { setAccounts((current) => [...current, next]); setAccountId(next.id); setAccountDialog(false) }}
          onRemove={(id) => {
            const left = accounts.filter((item) => item.id !== id)
            setAccounts(left)
            if (accountId === id) setAccountId(left[0]?.id ?? null)
          }}
          onClose={() => { if (account) setAccountDialog(false) }} />
      )}

      {wsDialog && <WorkspaceDialog onClose={() => setWsDialog(false)} onCreate={addWorkspace} />}

      {confirm && (
        <div className="modal-wrap" onClick={() => setConfirm(null)}>
          <div className="modal confirm-modal" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>{confirm.title}</h2>
              <button className="icon-btn" onClick={() => setConfirm(null)} title="关闭">×</button>
            </header>
            <div className="confirm-body">
              <p>{confirm.body}</p>
              <div className="inline-actions">
                <button onClick={() => setConfirm(null)}>取消</button>
                <button className={confirm.label === '知道了' ? 'primary' : 'danger'}
                  onClick={() => { confirm.run(); setConfirm(null) }}>{confirm.label}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {inspector && !settings && mode === 'meeting' && (
        <aside className="inspector">
          <MeetingLog state={meeting} />
        </aside>
      )}

      {inspector && !settings && mode === 'flow' && (
        <aside className="inspector">
          <RolePalette roles={roleList} groups={roleGroups} onAdd={addFlowBlock} onCollapse={() => setInspector(false)} />
        </aside>
      )}

    </div>
  )
}
