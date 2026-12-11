import { useEffect, useRef, useState } from 'react'
import { Folder, Panel } from './icons'
import { Rail } from './Rail'
import { ChatView } from './ChatView'
import { DeskView } from './DeskView'
import { artifactApi } from './api'
import { RolePalette } from './RolePalette'
import { MeetingLog, MeetingView } from './MeetingView'
import { useMeeting } from './hooks/useMeeting'
import type { MeetingConcluded } from './hooks/useMeeting'
import { useFlow } from './hooks/useFlow'
import { createWorkflowClient } from './runtime/workflow'
import { applyWorkflowEvent } from './runtime/workflowState'
import { PROTOCOL_VERSION } from '../shared/protocol'
import { FlowView } from './FlowView'
import type { BlockKind } from './FlowView'
import type { WorkflowCheckpointView } from './runtime/workflow'
import type { WorkflowDecision } from '../shared/protocol'
import { workflowDeliveryEntry } from '../shared/workflowDelivery'
import type { RunOutcome } from '../shared/contracts'
import { Composer } from './Composer'
import { SettingsView } from './SettingsView'
import type { SettingsSection } from './SettingsView'
import { SignInDialog, loadAccounts, loadActiveAccount, saveAccounts, saveActiveAccount, seedAccounts } from './Accounts'
import type { Account } from './Accounts'
import { WorkspaceDialog } from './WorkspaceDialog'
import { loadJson, saveJson } from './storage'
import { groupOfRole, providers as seedProviders, roles as seedRoles, seedGroups, workspaces } from './data'
import type { Conversation, Entry, Mode, Workspace } from './data'
import type { Provider, Role, RoleGroup } from './data'
import { createRunStore } from './runtime/runStore'
import { createMockAdapter } from './runtime/adapters/mock'
import { createHttpAdapter } from './runtime/adapters/http'
import { createHttpTransport } from './runtime/transport'
import { applyEvent, settleEntry } from './runtime/project'
import { chatSpec } from './runtime/spec'
import { api, toProvider } from './api'
import { createServerStore } from './runtime/store'
import type { Store } from './runtime/store'
import { inBackground, notifyTaskDone, playDoneSound } from './notify'

/** 会话/工作区 id 用时间戳 + 递增，避免刷新后 seq 归零撞号。 */
let localSeq = 0
const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${localSeq++}`

const modes: { id: Mode; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'meeting', label: '会议室' },
  { id: 'flow', label: '工作流' },
]


/* 存储端口：现在只有本地实现，换 HttpStore 时这里改一行 */
const store: Store = createServerStore(window.localStorage)
const boot = store.loadSync?.() ?? {}

/* 所有在跑的 run 都由 runtime 管：App 只把事件折进界面，不再自己记定时器 */
const transport = createHttpTransport()
/* 想看演示回放就 `VITE_ADAPTER=mock npm run dev`，默认走真模型 */
const runs = createRunStore(import.meta.env.VITE_ADAPTER === 'mock' ? createMockAdapter() : createHttpAdapter(transport))
/* 工作流：一次执行就是一个 run，事件走同一条 SSE */
const workflowClient = createWorkflowClient()

/** 上次关窗/刷新时正在跑的回复：定时器已经没了，恢复成「已停止」，否则会永久占着输入区。 */
function reviveWorkspaces(list: Workspace[]): Workspace[] {
  return list.map((workspace) => ({
    ...workspace,
    conversations: workspace.conversations.map((chat) => ({
      ...chat,
      entries: chat.entries.map((entry) => entry.running
        ? settleEntry({ ...entry, running: false, stopped: true }, entry.text || '上次运行被中断，没有留下结论。')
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
  /* 服务端状态回来之前不要往上写：否则一开机就用本地缓存把服务端覆盖了 */
  const [storeReady, setStoreReady] = useState(false)

  useEffect(() => {
    let alive = true
    void store.load()
      .then((data) => {
        if (!alive) return
        if (data.workspaces?.length) setSpaces(reviveWorkspaces(data.workspaces))
        setStoreReady(true)
      })
      .catch(() => {
        if (alive) setStoreReady(true)
      })
    return () => { alive = false }
  }, [])

  /**
   * 刷新后校准：reviveWorkspaces 先把「还在跑」的标成已停止（避免永久占着输入区），
   * 但那是猜的。服务端有账本 —— 问一下它到底跑完没有，跑完了就把结论填回去。
   */
  useEffect(() => {
    const pending = (boot.workspaces ?? workspaces)
      .flatMap((space) => space.conversations)
      .flatMap((chat) => chat.entries)
      .filter((entry) => entry.running)
      .map((entry) => entry.id)

    if (!pending.length) return

    void Promise.all(pending.map(async (runId) => {
      try {
        const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`)
        if (!response.ok) return null
        const data = await response.json() as { run?: { status?: string; summary?: string } }
        return data.run?.status ? { runId, run: data.run } : null
      } catch {
        return null
      }
    })).then((results) => {
      const found = results.filter((item): item is { runId: string; run: { status?: string; summary?: string } } => Boolean(item))
      if (!found.length) return

      setSpaces((current) => current.map((space) => ({
        ...space,
        conversations: space.conversations.map((chat) => ({
          ...chat,
          entries: chat.entries.map((entry) => {
            const hit = found.find((item) => item.runId === entry.id)
            if (!hit) return entry
            const status = hit.run.status
            return settleEntry({
              ...entry,
              running: false,
              stopped: status !== 'done',
              failed: status === 'failed',
            }, hit.run.summary || entry.text)
          }),
        })),
      })))
    })
    /* 只在首屏跑一次：boot 是初始快照，不需要跟着 state 变 */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /* 窄窗口里侧栏是抽屉，默认收起；宽屏才默认展开，免得一进来就盖住画布 */
  const [inspector, setInspector] = useState(() => window.innerWidth > 1180)
  const [roleList, setRoleList] = useState<Role[]>(() => boot.roles ?? seedRoles)
  /* provider 归服务端：先拿种子占位，启动后立刻从 /api/providers 覆盖 */
  const [providerList, setProviderList] = useState<Provider[]>(seedProviders)
  const [providerError, setProviderError] = useState<string | null>(null)
  const [roleGroups, setRoleGroups] = useState<RoleGroup[]>(() => boot.groups ?? seedGroups)
  const [theme, setTheme] = useState(() => localStorage.getItem('sagent-theme') ?? 'slate')
  /**
   * 深度模式：默认开。
   *
   * 为什么默认开而不是默认关：这个产品要解决的就是「答得快但想得浅」，
   * 默认关等于把用户抱怨的行为设成默认。想快的场景在输入区一键切「快速」。
   */
  const [deepMode, setDeepMode] = useState(() => localStorage.getItem('sagent-depth') !== 'fast')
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
  useEffect(() => { if (storeReady) void store.saveWorkspaces(spaces) }, [spaces, storeReady])
  useEffect(() => { void store.saveRoles(roleList) }, [roleList])
  useEffect(() => { void store.saveGroups(roleGroups) }, [roleGroups])
  useEffect(() => { void store.saveRoleUsage(roleUsage) }, [roleUsage])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('sagent-theme', theme)
  }, [theme])

  const openSettings = (section: SettingsSection = 'account') => {
    setSettingsSection(section)
    setSettings(true)
  }

  const role = roleList.find((item) => item.id === roleId) ?? roleList[0]
  useEffect(() => () => runs.stopAll(), [])

  const { flow, update: updateFlow, undo: undoFlow, addBlock: addFlowBlock, canUndo } = useFlow(roleList)
  const flowScope = useRef({ wsId, convId, blocks: flow.blocks, edges: flow.edges, startId: flow.startId })
  flowScope.current = { wsId, convId, blocks: flow.blocks, edges: flow.edges, startId: flow.startId }
  const flowPlanning = useRef(0)
  const flowStarting = useRef(false)
  const proposalApprovals = useRef(new Set<string>())

  /* 这次会议是从哪条对话的哪条提议开的；结论回来后要落回那里 */
  const meetingOrigin = useRef<{ conversationId: string; entryId?: string } | null>(null)

  /**
   * 会议结论回到对话。
   *
   * 以前这里是断的：会开完，结论只在会议页，对话侧一个字都看不到。
   * 现在落成一条 meeting 条目 —— 用户能看见，下一轮 run 也能在上下文里拿到
   * （服务端按 conversationId 注入，不依赖这条 entry）。
   */
  const appendMeetingEntry = (done: MeetingConcluded) => {
    const origin = done.origin ?? meetingOrigin.current
    if (!origin?.conversationId) return
    const conversationId = origin.conversationId
    if (mode === 'meeting' && conversationId === convId) setMode('chat')
    const at = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    setSpaces((current) => current.map((item) => ({
      ...item,
      conversations: item.conversations.map((chat) => {
        if (chat.id !== conversationId) return chat
        /* 快照恢复会把同一场会再推一次，按 meetingId 去重 */
        if (chat.entries.some((entry) => entry.kind === 'meeting' && entry.meeting?.id === done.meetingId)) return chat
        const entry: Entry = {
          id: `m-${done.meetingId}`,
          kind: 'meeting',
          title: '会议结论',
          text: done.result,
          at,
          meeting: { id: done.meetingId, topic: done.topic, minutesPath: done.minutesPath, turns: done.turns },
        }
        return { ...chat, entries: [...chat.entries, entry], updatedAt: '刚刚' }
      }),
    })))
  }
  const {
    meeting, setMeeting,
    start: startMeeting, answer: answerMeeting, stop: stopMeeting, reset: resetMeeting,
  } = useMeeting({
    workspaceId: wsId,
    workspaceDir: (spaces.find((item) => item.id === wsId) ?? spaces[0]).directory,
    roles: roleList,
    provider: providerList[0],
    fallbackModel: role.model,
    fullAccess: (spaces.find((item) => item.id === wsId) ?? spaces[0]).fullAccess,
    onConcluded: appendMeetingEntry,
  })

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
  const startRun = (workspaceId: string, conversationId: string, entryId: string, goal: string, history: Entry[], images?: string[]) => {
    const spec = chatSpec({
      id: entryId,
      goal,
      roleId: role.id,
      roleName: role.name,
      roleBrief: role.description,
      provider: role.provider ?? providerList[0]?.id ?? 'deepseek',
      model: role.model,
      title: conversation.title,
      origin: {
        threadId: conversationId,
        workspaceId,
        conversationId,
        workspaceDir: workspace.directory,
        fullAccess: workspace.fullAccess,
        depth: deepMode ? 'deep' : 'fast',
        /* 花名册：模型靠它判断「这次讨论缺不缺人」 */
        roster: roleList.map((item) => ({
          id: item.id,
          name: item.name,
          group: roleGroups.find((group) => group.id === (item.groupId ?? groupOfRole[item.id]))?.name ?? item.category,
        })),
      },
      history: history
        .filter((entry) => (entry.kind === 'user' || entry.kind === 'reply') && entry.text.trim())
        .map((entry) => ({
          role: entry.kind === 'user' ? 'user' as const : 'assistant' as const,
          text: entry.text,
          ...(entry.images?.length ? { images: entry.images } : {}),
        })),
      ...(images?.length ? { images } : {}),
    })
    runs.start(spec, {
      onEvent: (event) => {
        updateEntry(workspaceId, conversationId, entryId, (entry) => applyEvent(entry, event))
        if (event.type !== 'run.finished') return
        const outcome = event.outcome
        /* 自己按的停止不提醒；人就在窗口前也不打扰 */
        if (outcome.type === 'cancelled' || !inBackground()) return
        const kind = outcome.type === 'success'
          ? 'success'
          : outcome.type === 'failed' ? 'failed' : 'interrupt'
        const summary = outcome.type === 'success'
          ? outcome.result.summary
          : outcome.type === 'failed'
            ? outcome.message
            : outcome.type === 'interrupt' ? (outcome.interrupts[0]?.text ?? '') : ''
        notifyTaskDone(summary, kind)
        playDoneSound()
      },
    })
  }

  /** 危险命令的确认回执：先告诉服务端，再把卡片置为已处理 */
  const approveCommand = (entryId: string, approvalId: string, allow: boolean) => {
    void api.resolveApproval(approvalId, allow).catch(() => undefined)
    updateEntry(wsId, conversation.id, entryId, (entry) => ({
      ...entry,
      approval: entry.approval ? { ...entry.approval, resolved: true, allowed: allow } : undefined,
    }))
  }

  /** 停止 = 让 runtime 发 cancelled 终态，收尾由 applyEvent 统一处理 */
  const stopRun = () => {
    const current = conversation.entries.find((entry) => entry.kind === 'reply' && entry.running)
    if (!current) return
    runs.stop(current.id)
  }

  /* ───────────────────────── 工作流 ───────────────────────── */

  const workflowAbort = useRef<AbortController | null>(null)
  const workflowRunId = useRef('')
  const workflowCursor = useRef({ runId: '', seq: 0 })
  const [workflowDetached, setWorkflowDetached] = useState(false)
  const [workflowDetails, setWorkflowDetails] = useState<WorkflowCheckpointView | null>(null)
  const [artifactPreview, setArtifactPreview] = useState('')
  /* 对照台：只存 slug，内容按需从服务端拉 */
  const [desk, setDesk] = useState<{ slug: string } | null>(null)
  const workflowCheckpointId = useRef('')
  const workflowStartTicket = useRef<{ plan: string; runId: string } | null>(null)
  /* 上一次跑挂了但有检查点：界面显示「继续」，从最后一个完成节点接着跑 */
  /* budget / tokens：续跑时用来判断「是不是预算把它挡住的」 */
  const [resumable, setResumable] = useState<(WorkflowCheckpointView & { id: string }) | null>(null)
  useEffect(() => () => workflowAbort.current?.abort(), [])

  /**
   * 会议结论 → 画布草案 → 切到工作流。
   *
   * 服务端只给逻辑结构（节点、角色、连边），坐标在这里排成一条从左到右的链 ——
   * 用户进来看到的就是一张能直接点「启动」的图，不是一堆散块。
   */
  const planMeetingIntoFlow = async (meetingId: string): Promise<boolean> => {
    if (flow.running || flowStarting.current) return false
    const origin = flowScope.current
    const generation = ++flowPlanning.current
    try {
      const draft = await api.planMeeting(meetingId)
      if (!isCurrentFlowPlan(origin, generation)) return false
      const blocks = draft.blocks.map((block, index) => ({
        ...block,
        kind: block.kind as BlockKind,
        x: 80 + index * 240,
        y: 160,
      }))
      const edges = draft.edges.map((edge, index) => ({
        ...edge,
        id: `e-${index}`,
      }))
      updateFlow((current) => ({
        ...current,
        blocks,
        edges,
        startId: draft.startId,
        goal: draft.goal,
        workspaceId: origin.wsId,
        sourceConversationId: origin.convId,
        roleGaps: draft.roleGaps,
        rounds: draft.rounds,
        log: [],
        outputs: {},
        doneIds: [],
        activeIds: [],
        progress: draft.goal ? `草案：${draft.goal}` : '',
      }))
      setMode('flow')
      setDraft('')
      return true
    } catch {
      return false
    }
  }

  const isCurrentFlowPlan = (origin: typeof flowScope.current, generation: number) => {
    const current = flowScope.current
    return generation === flowPlanning.current && current.wsId === origin.wsId && current.convId === origin.convId
      && current.blocks === origin.blocks && current.edges === origin.edges && current.startId === origin.startId
  }

  const startWorkflow = (goal: string) => {
    if (!goal.trim() || flow.running || flowStarting.current) return
    if (flow.workspaceId && flow.workspaceId !== wsId) {
      updateFlow((current) => ({ ...current, progress: '这份草案属于另一个工作区，请切回原工作区确认执行' }))
      return
    }
    flowStarting.current = true
    ++flowPlanning.current
    const graph = flow
    const provider = providerList.find((item) => item.id === role.provider && item.keyConfigured)
      ?? providerList.find((item) => item.keyConfigured) ?? providerList[0]
    const plan = {
      protocol: PROTOCOL_VERSION,
      workspaceId: wsId,
      goal: goal.trim(),
      blocks: graph.blocks.map(({ x: _x, y: _y, ...block }) => block),
      edges: graph.edges.map(({ id: _id, ...edge }) => edge),
      startId: graph.startId,
      rounds: graph.rounds ?? 2,
      maxConcurrency: graph.maxConcurrency ?? 3,
      roles: roleList.map((item) => ({ id: item.id, name: item.name, brief: item.description })),
      providerId: provider?.id ?? 'deepseek',
      model: provider?.models.includes(role.model) ? role.model : provider?.defaultModel ?? role.model,
      workspaceDir: workspace.directory,
      fullAccess: workspace.fullAccess,
      source: { conversationId: flow.sourceConversationId ?? convId, roleName: role.name, roleBrief: role.description },
    }
    const snapshot = JSON.stringify(plan)
    const runId = workflowStartTicket.current?.plan === snapshot
      ? workflowStartTicket.current.runId
      : `wf-${crypto.randomUUID()}`
    workflowStartTicket.current = { plan: snapshot, runId }
    workflowCheckpointId.current = runId
    setWorkflowDetails(null)
    setArtifactPreview('')
    saveJson('sagent-workflow-run', { checkpointId: runId, workspaceId: wsId })

    updateFlow((current) => ({
      ...current,
      running: true,
      activeIds: [],
      doneIds: [],
      skippedIds: [],
      log: [],
      outputs: {},
      progress: '准备执行',
    }))

    void workflowClient
      .start({ ...plan, runId, workflowId: runId })
      .then(({ runId: started }) => {
        workflowStartTicket.current = null
        attachWorkflow(started)
        setResumable(null)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        updateFlow((current) => ({ ...current, running: false, progress: `启动失败：${message}` }))
      })
      .finally(() => { flowStarting.current = false })
  }

  const resolveDraftRoles = () => {
    const requested = flow.roleGaps?.filter((gap) => flow.blocks.some((block) =>
      block.roleId === gap.id || block.reviews?.some((review) => review.roleId === gap.id))) ?? []
    if (!requested.length || flowStarting.current) {
      if (!requested.length) updateFlow((current) => ({ ...current, roleGaps: undefined }))
      return
    }
    const origin = flowScope.current
    const selectedProvider = providerList.find((item) => item.id === role.provider && item.keyConfigured)
      ?? providerList.find((item) => item.keyConfigured) ?? providerList[0]
    setConfirm({
      title: '确认创建工作流角色',
      body: requested.map((gap) => `${gap.group} · ${gap.why}`).join('\n'),
      label: '生成提示词并加入草案',
      run: () => {
        if (flowStarting.current) return
        flowStarting.current = true
        const generation = ++flowPlanning.current
        const known = new Map(requested.flatMap((gap) => {
          const existing = roleList.find((item) => item.name === gap.group)
          return existing ? [[gap.id, existing.id] as const] : []
        }))
        const missing = requested.filter((gap) => !known.has(gap.id))
        const draft = missing.length
          ? api.draftWorkflowRoles({ topic: flow.goal || '工作流草案', kind: 'workflow', gaps: missing,
            providerId: selectedProvider?.id, model: selectedProvider?.defaultModel })
          : Promise.resolve({ roles: [] })
        updateFlow((current) => ({ ...current, progress: '正在生成角色提示词…' }))
        void draft.then(({ roles }) => {
          if (!isCurrentFlowPlan(origin, generation)) return
          const created = roles.map((item, index): Role => {
            const id = uid('role')
            known.set(missing[index].id, id)
            return { id, name: item.name, category: '协作', description: `${item.prompt}\n${item.scope}`,
              model: selectedProvider?.defaultModel ?? role.model, provider: selectedProvider?.id }
          })
          if (created.length) setRoleList((current) => [...current, ...created])
          updateFlow((current) => ({ ...current, roleGaps: undefined, progress: '角色已加入草案，请审阅后确认执行',
            blocks: current.blocks.map((block) => ({
              ...block, roleId: block.roleId ? (known.get(block.roleId) ?? block.roleId) : undefined,
              reviews: block.reviews?.map((review) => ({ ...review, roleId: known.get(review.roleId) ?? review.roleId })),
            })),
          }))
        }).catch((error: unknown) => {
          if (isCurrentFlowPlan(origin, generation)) updateFlow((current) => ({ ...current,
            progress: error instanceof Error ? error.message : String(error) }))
        }).finally(() => { flowStarting.current = false })
      },
    })
  }

  /* ───────────────────── 对话里的提议：开会 / 开工 ───────────────────── */

  /** 把某条消息上的提议标成已处理（点过就收起，避免重复点） */
  const markProposal = (entryId: string) => {
    setSpaces((current) => current.map((space) => space.id !== wsId ? space : {
      ...space,
      conversations: space.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        entries: chat.entries.map((entry) => entry.id !== entryId ? entry : {
          ...entry,
          proposal: entry.proposal ? { ...entry.proposal, dismissed: true } : undefined,
        }),
      }),
    }))
  }

  const acceptProposal = (entryId: string) => {
    const proposal = conversation.entries.find((entry) => entry.id === entryId)?.proposal
    if (!proposal || proposal.dismissed) return
    const gaps = proposal.gaps.filter((gap, index, list) => list.findIndex((item) => item.group === gap.group) === index)
      .filter((gap) => !roleList.some((item) => item.name === gap.group))
    if (gaps.length) {
      setConfirm({
        title: '确认创建角色',
        body: gaps.map((gap) => `${gap.group}${gap.why ? ` · ${gap.why}` : ''}`).join('\n'),
        label: '创建角色并继续',
        run: () => { void startApprovedProposal(entryId, gaps) },
      })
    } else void startApprovedProposal(entryId, [])
  }

  const startApprovedProposal = async (entryId: string, gaps: { group: string; why: string }[]) => {
    const proposal = conversation.entries.find((entry) => entry.id === entryId)?.proposal
    if (!proposal || proposal.dismissed || proposalApprovals.current.has(entryId)) return
    if (proposal.kind === 'workflow' && (flow.running || flowStarting.current)) {
      setMode('flow')
      return
    }

    proposalApprovals.current.add(entryId)
    const origin = flowScope.current
    const additions: Role[] = []
    const roleProvider = providerList.find((item) => item.id === role.provider && item.keyConfigured)
      ?? providerList.find((item) => item.keyConfigured) ?? providerList[0]
    try {
      if (gaps.length) {
        const drafted = await api.draftWorkflowRoles({
          topic: proposal.topic, kind: proposal.kind, gaps, providerId: roleProvider?.id, model: roleProvider?.defaultModel,
        })
        if (flowScope.current.wsId !== origin.wsId || flowScope.current.convId !== origin.convId) return
        drafted.roles.forEach((item, index) => {
          const group = roleGroups.find((value) => value.name === gaps[index]?.group)
          additions.push({
            id: `session-${origin.convId}-${entryId}-${index}`, name: item.name, description: `${item.prompt}\n${item.scope}`,
            groupId: group?.id, category: group?.name ?? '协作', model: roleProvider?.defaultModel ?? role.model, provider: roleProvider?.id,
          })
        })
      }
    } catch (error) {
      setConfirm({ title: '角色生成未完成', body: error instanceof Error ? error.message : String(error), label: '返回', run: () => {} })
      return
    } finally {
      proposalApprovals.current.delete(entryId)
    }
    const picked: { id: string; name: string; brief?: string }[] = []
    const pick = (id: string) => {
      if (!id || picked.some((seat) => seat.id === id)) return
      const role = roleList.find((item) => item.id === id) ?? additions.find((item) => item.id === id)
      if (role && (role.id !== 'host' || proposal.kind === 'workflow')) picked.push({ id, name: role.name, brief: role.description })
    }

    proposal.roleIds.slice(0, 4).forEach(pick)

    for (const gap of proposal.gaps) {
      const match = [...additions, ...roleList].find((item) => item.name === gap.group)
      if (match) pick(match.id)
    }
    if (picked.length < (proposal.kind === 'meeting' ? 2 : 1)) {
      roleList.filter((item) => item.id !== 'host').slice(0, 3).forEach((item) => pick(item.id))
    }
    if (additions.length) setRoleList((current) => [...current, ...additions.filter((item) => !current.some((saved) => saved.id === item.id))])

    markProposal(entryId)

    if (proposal.kind === 'meeting') {
      setMode('meeting')
      meetingOrigin.current = { conversationId: conversation.id, entryId }
      /* 用户原话要带进会里：结论如果砍掉他点名要的东西，主持人得先问，
         收尾也要单列「与原要求的差异」，而不是替他决定 */
      const userAsk = [...conversation.entries].reverse().find((item) => item.kind === 'user')?.text
      startMeeting(proposal.topic, picked, { conversationId: conversation.id, entryId }, userAsk)
      return
    }

    const generation = ++flowPlanning.current
    setMode('flow')
    updateFlow((current) => ({ ...current, progress: '正在按目标拆解节点…' }))
    void api.planWorkflow({
      goal: proposal.topic,
      roles: [...picked, ...roleList.filter((item) => !picked.some((seat) => seat.id === item.id))
        .map((item) => ({ id: item.id, name: item.name, brief: item.description }))],
      providerId: roleProvider?.id,
      model: roleProvider?.defaultModel,
    }).then(({ plan }) => {
      if (!isCurrentFlowPlan(origin, generation)) return
      const blocks = plan.blocks.map((block, index) => ({
        ...block,
        kind: block.kind as BlockKind,
        x: 80 + index * 240,
        y: 160,
      }))
      const edges = plan.edges.map((edge, index) => ({ ...edge, id: `e-${index}` }))
      const draft = { blocks, edges, startId: plan.startId }
      updateFlow((current) => ({
        ...current, ...draft, log: [], outputs: {}, doneIds: [], activeIds: [],
        goal: proposal.topic, workspaceId: origin.wsId, sourceConversationId: origin.convId, rounds: plan.rounds,
        roleGaps: plan.roleGaps,
        progress: `已搭建 ${blocks.length} 个节点，请审阅后确认执行`,
      }))
      setDraft('')
    }).catch((error: unknown) => {
      if (!isCurrentFlowPlan(origin, generation)) return
      const message = error instanceof Error ? error.message : String(error)
      updateEntry(origin.wsId, origin.convId, entryId, (entry) => ({
        ...entry, proposal: entry.proposal ? { ...entry.proposal, dismissed: false } : undefined,
      }))
      updateFlow((current) => ({ ...current, progress: `搭建失败：${message}。可以返回重试，或从工具栏选择模板` }))
    })
  }

  const dismissProposal = (entryId: string) => {
    if (running) return
    markProposal(entryId)
    sendMessage('直接做。留在当前对话处理上面的需求，无需开会或搭建工作流。')
  }

  /** 技能卡收起：只改本地状态，不告诉服务端 —— 提议本来就不产生任何副作用 */
  const dismissSkillProposal = (entryId: string) => {
    setSpaces((current) => current.map((space) => space.id !== wsId ? space : {
      ...space,
      conversations: space.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        entries: chat.entries.map((entry) => entry.id !== entryId ? entry : {
          ...entry,
          skillProposal: entry.skillProposal ? { ...entry.skillProposal, dismissed: true } : undefined,
        }),
      }),
    }))
  }

  /**
   * 用户点了「做成技能」。
   *
   * 不直接写文件：名字、参数、代码都还没定，界面没有能力替模型决定这些。
   * 这里只是把「同意」变成一句话发回去，让模型走 create_skill —— 它写完还要跑自测，
   * 自测不过就不入库。按钮能做的只有「表态」，不该越权。
   */
  const acceptSkillProposal = (entryId: string) => {
    const proposal = conversation.entries.find((entry) => entry.id === entryId)?.skillProposal
    if (!proposal) return
    dismissSkillProposal(entryId)
    sendMessage(`好，把这个做成技能：${proposal.topic}。名字和参数你定，先跑通自测再入库。`)
  }

  /**
   * 偏好候选：逐条确认。
   *
   * 只写 profile（跨工作区）—— 候选是「这个人怎么工作」，不是这个项目的事实。
   * 写失败不假装成功：把这一条标成 failed，按钮变成「再试一次」。
   */
  const markMemoryCandidate = (entryId: string, index: number, state: 'accepted' | 'dismissed' | 'failed') => {
    setSpaces((current) => current.map((space) => space.id !== wsId ? space : {
      ...space,
      conversations: space.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        entries: chat.entries.map((entry) => entry.id !== entryId ? entry : {
          ...entry,
          memoryProposal: entry.memoryProposal
            ? { items: entry.memoryProposal.items.map((item, at) => at === index ? { ...item, state } : item) }
            : undefined,
        }),
      }),
    }))
  }

  const acceptMemoryCandidate = (entryId: string, index: number) => {
    const item = conversation.entries.find((entry) => entry.id === entryId)?.memoryProposal?.items[index]
    if (!item) return
    void api.addMemory({ kind: 'profile', text: item.text })
      .then(() => markMemoryCandidate(entryId, index, 'accepted'))
      .catch(() => markMemoryCandidate(entryId, index, 'failed'))
  }

  const dismissMemoryCandidate = (entryId: string, index: number) => markMemoryCandidate(entryId, index, 'dismissed')

  /**
   * 撤销这条回复改过的文件。
   *
   * 服务端会逐个核 hash：文件在这之后被手工改过就跳过并报冲突，
   * 绝不覆盖用户自己的修改。
   */
  const undoChangesFor = (entryId: string) => {
    void fetch(`/api/changes/${encodeURIComponent(entryId)}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceDir: workspace.directory }),
    })
      .then((response) => response.json())
      .then((data: { done?: string[]; conflicts?: { rel: string; reason: string }[] }) => {
        const done = data.done?.length ?? 0
        const conflicts = data.conflicts ?? []
        const note = conflicts.length
          ? `撤销：已恢复 ${done} 个，${conflicts.length} 个没动（${conflicts.map((item) => `${item.rel}：${item.reason}`).join('；')}）`
          : `撤销：已恢复 ${done} 个文件`
        appendNote(entryId, note)
      })
      .catch(() => appendNote(entryId, '撤销失败：服务端没有响应'))
  }

  /** 往某条消息的 trace 里追加一句提示，不新开消息 */
  const appendNote = (entryId: string, text: string) => {
    setSpaces((current) => current.map((space) => space.id !== wsId ? space : {
      ...space,
      conversations: space.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        entries: chat.entries.map((entry) => entry.id !== entryId ? entry : {
          ...entry,
          trace: [...(entry.trace ?? []), { id: `undo-${Date.now()}`, kind: 'note' as const, text }],
        }),
      }),
    }))
  }

  /** 订阅一次工作流 run；跑挂后查检查点，能续就把「继续」亮出来 */
  const attachWorkflow = (runId: string) => {
    workflowAbort.current?.abort()
    const controller = new AbortController()
    workflowAbort.current = controller
    workflowRunId.current = runId
    if (workflowCursor.current.runId !== runId) workflowCursor.current = { runId, seq: 0 }
    setWorkflowDetached(false)

    void (async () => {
      let finished = false
      try {
        for await (const frame of workflowClient.events(runId, workflowCursor.current.seq, controller.signal, async () => {
          const checkpoint = await workflowClient.checkpoint(workflowCheckpointId.current).catch(() => null)
          if (!controller.signal.aborted && checkpoint) {
            updateFlow((current) => ({
              ...current, outputs: checkpoint.outputs ?? current.outputs, progress: '已从检查点同步已完成产出',
            }))
          }
        })) {
          if (frame.kind !== 'run') continue
          const { seq, ts: _ts, runId: _run, ...event } = frame.event
          workflowCursor.current.seq = seq
          if (event.type === 'run.finished') finished = true
          if (event.type === 'workflow.resulted') {
            upsertWorkflowDelivery(event.workflowId, event.workspaceId, event.conversationId, event.outcome)
          }
          updateFlow((current) => applyWorkflowEvent(current, event))
        }
      } catch (error) {
        if (controller.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        setWorkflowDetached(true)
        updateFlow((current) => ({ ...current, progress: `连接中断：${message}` }))
      }

      if (controller.signal.aborted) return
      const id = workflowCheckpointId.current
      const checkpoint = await workflowClient.checkpoint(id).catch(() => null)
      if (controller.signal.aborted || !checkpoint) return
      publishWorkflowCheckpoint(checkpoint)
      if (checkpoint.status !== 'running') {
        setWorkflowDetached(false)
        if (canResumeWorkflow(checkpoint)) setResumable({ ...checkpoint, id })
      }
      updateFlow((current) => ({
        ...current,
        outputs: { ...current.outputs, ...checkpoint.outputs },
        ...(finished || checkpoint.status === 'running' ? {} : {
          running: false, activeIds: [], progress: `已恢复 ${checkpoint.done} 个节点的检查点`,
        }),
      }))
    })()
  }

  const canResumeWorkflow = (checkpoint: WorkflowCheckpointView) =>
    checkpoint.status === 'failed' || checkpoint.status === 'interrupted'

  const publishWorkflowCheckpoint = (checkpoint: WorkflowCheckpointView) => {
    setWorkflowDetails(checkpoint)
    if (checkpoint.skippedIds) updateFlow((current) => ({ ...current, skippedIds: checkpoint.skippedIds }))
    const plan = checkpoint.plan
    if (checkpoint.revision && plan) updateFlow((current) => {
      if (current.blocks.length === plan.blocks.length && plan.blocks.every((block) => current.blocks.some((item) => item.id === block.id))) return current
      const byId = new Map(current.blocks.map((block) => [block.id, block]))
      return {
        ...current, edges: plan.edges.map((edge, index) => ({ ...edge, id: `e-${index}` })),
        blocks: plan.blocks.map((block, index) => ({
          ...block, kind: block.kind as BlockKind, x: byId.get(block.id)?.x ?? 80 + index * 240, y: byId.get(block.id)?.y ?? 160,
        })),
      }
    })
    const outcome = checkpoint.terminal
    const source = checkpoint.source
    if (!outcome || !source || !checkpoint.workspaceId) return
    upsertWorkflowDelivery(checkpoint.runId, checkpoint.workspaceId, source.conversationId, outcome)
  }

  const upsertWorkflowDelivery = (id: string, workspaceId: string, conversationId: string, outcome: RunOutcome) => {
    const entry = workflowDeliveryEntry(id, outcome)
    setSpaces((current) => current.map((space) => space.id !== workspaceId ? space : {
      ...space, conversations: space.conversations.map((chat) => chat.id !== conversationId ? chat : {
        ...chat,
        entries: chat.entries.some((item) => item.id === entry.id)
          ? chat.entries.map((item) => item.id === entry.id ? entry : item)
          : [...chat.entries, entry],
      }),
    }))
  }

  const decideWorkflow = async (decision: WorkflowDecision) => {
    const details = workflowDetails
    if (!details?.gate || flowStarting.current || flow.running) return
    flowStarting.current = true
    updateFlow((current) => ({ ...current, running: true, progress: '正在提交决策' }))
    try {
      const response = await workflowClient.decide(details.runId, details.gate.id, decision)
      const checkpoint = await workflowClient.checkpoint(details.runId)
      publishWorkflowCheckpoint(checkpoint)
      if (checkpoint.status === 'running') {
        workflowCheckpointId.current = details.runId
        saveJson('sagent-workflow-run', { checkpointId: details.runId, workspaceId: checkpoint.workspaceId ?? wsId })
        attachWorkflow(response.runId)
      }
      else updateFlow((current) => ({ ...current, running: false, progress: checkpoint.status === 'done' ? '执行完成' : '人工决策已记录' }))
    } catch (error) {
      updateFlow((current) => ({ ...current, running: false, progress: error instanceof Error ? error.message : String(error) }))
    } finally {
      flowStarting.current = false
    }
  }

  useEffect(() => {
    const details = workflowDetails
    const expiresAt = details?.gate?.expiresAt
    if (!details || !expiresAt) return
    let cancelled = false
    let timer: number
    const poll = async () => {
      const latest = await workflowClient.checkpoint(details.runId).catch(() => null)
      if (cancelled) return
      if (!latest || (latest.status === 'waiting_input' && latest.gate?.id === details.gate?.id)) {
        timer = window.setTimeout(poll, 1000)
        return
      }
      publishWorkflowCheckpoint(latest)
      updateFlow((current) => ({ ...current, running: latest.status === 'running', progress: latest.status === 'running' ? '正在执行超时分支' : '超时关卡已处理' }))
      if (latest.status === 'running') attachWorkflow(latest.activeRunId)
      else if (canResumeWorkflow(latest)) setResumable({ ...latest, id: details.runId })
    }
    timer = window.setTimeout(poll, Math.max(100, expiresAt - Date.now() + 200))
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [workflowDetails?.gate?.id, workflowDetails?.gate?.expiresAt])

  useEffect(() => {
    if (!storeReady) return
    const savedRun = loadJson<{ checkpointId: string; workspaceId: string } | null>('sagent-workflow-run', null)
    if (!savedRun) return
    let cancelled = false
    void workflowClient.checkpoint(savedRun.checkpointId).then((checkpoint) => {
      if (cancelled) return
      workflowCheckpointId.current = savedRun.checkpointId
      publishWorkflowCheckpoint(checkpoint)
      updateFlow((current) => ({
        ...current,
        running: checkpoint.status === 'running',
        outputs: checkpoint.outputs ?? {},
        progress: checkpoint.status === 'done' ? '已从检查点恢复交付' : `已恢复 ${checkpoint.done} 个节点的检查点`,
      }))
      if (checkpoint.status === 'running') attachWorkflow(checkpoint.activeRunId)
      else if (canResumeWorkflow(checkpoint)) setResumable({ ...checkpoint, id: savedRun.checkpointId })
    }).catch(() => {})
    return () => { cancelled = true }
  }, [storeReady])

  /** 从检查点继续：只跑剩下的节点，已完成的不再花钱 */
  const resumeWorkflow = () => {
    if (!resumable || flow.running || flowStarting.current) return
    const savedRun = loadJson<{ checkpointId: string; workspaceId: string } | null>('sagent-workflow-run', null)
    if (savedRun?.workspaceId !== wsId) return
    const writes = Object.values(resumable.pendingWrites ?? {}).flat()
    if (writes.length && !window.confirm(`这些节点曾执行或准备执行写操作。请先核对工作区，再确认允许未完成节点重新执行。\n\n${writes.join('\n')}`)) return

    /* 上次是因为预算被挡住的？续跑就再给一份同等额度 ——
       不给的话服务端会沿用旧用量，一上来又中止，用户会以为「继续」坏了。
       没超预算就原样传 undefined，不额外授权。 */
    const used = resumable.tokens ?? 0
    const cap = resumable.budget
    const topped = cap && used >= cap ? cap * 2 : undefined
    if (topped && !window.confirm(`本次继续需要重新授权 ${topped.toLocaleString('zh-CN')} token。确认继续吗？`)) return
    flowStarting.current = true
    updateFlow((current) => ({ ...current, running: true, activeIds: [], log: [], progress: '从检查点继续' }))
    void workflowClient
      .resume(resumable.id, topped, writes.length ? resumable.at : undefined)
      .then(({ runId, done }) => {
        setResumable(null)
        updateFlow((current) => ({
          ...current,
          log: [...current.log, {
            key: `resume-${Date.now()}`,
            text: `沿用 ${done} 个已完成节点，只跑剩下的${topped ? `（上次预算用尽，本次额度追加到 ${topped.toLocaleString('en-US')}）` : ''}`,
            kind: 'input' as const,
          }],
        }))
        attachWorkflow(runId)
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        updateFlow((current) => ({ ...current, running: false, progress: `无法继续：${message}` }))
      })
      .finally(() => { flowStarting.current = false })
  }

  const stopWorkflow = () => {
    /* 取消走 run 的接口：工作流的一次执行就是一个 run */
    if (workflowRunId.current) {
      void workflowClient.cancel(workflowRunId.current).catch((error: unknown) => {
        updateFlow((current) => ({ ...current, progress: `取消未确认：${error instanceof Error ? error.message : String(error)}` }))
      })
      updateFlow((current) => ({ ...current, progress: '正在取消…' }))
    }
  }

  const regenerate = (entryId: string) => {
    if (running) return
    const index = conversation.entries.findIndex((entry) => entry.id === entryId)
    const goal = conversation.entries.slice(0, Math.max(index, 0)).reverse()
      .find((entry) => entry.kind === 'user')?.text ?? conversation.title
    const startedAt = Date.now()
    updateEntry(wsId, convId, entryId, (entry) => ({
      ...entry, text: '', trace: [], parts: [], running: true, stopped: false,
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

  const sendMessage = (text: string, images?: string[]) => {
    const body = text.trim()
    if (!body && !images?.length) return
    if (mode === 'meeting') {
      /* 只有在等主持人提问时，输入框才是「回答」的入口；
         其余时候发出去服务端收不到，等于白打字 */
      if (!meeting.asking) return
      setDraft('')
      answerMeeting(body)
      return
    }
    if (mode === 'flow') {
      setDraft('')
      updateFlow((current) => ({ ...current, goal: body, progress: '已更新任务目标，请审阅后确认执行' }))
      return
    }
    if (mode !== 'chat') return
    if (running) return
    /* 只贴图不打字也允许：给一句占位，模型才知道要看图 */
    const goal = body || '看看这几张图。'
    const startedAt = Date.now()
    const at = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const replyId = `r-${startedAt}`
    /* 空工作区/没有会话时，第一条消息顺手把会话建出来，不能把文字吞掉 */
    const targetId = conversation.id === 'blank' ? uid('c') : conversation.id
    const userEntry: Entry = { id: `u-${startedAt}`, kind: 'user', title: '你', text: goal, at, ...(images?.length ? { images } : {}) }
    const replyEntry: Entry = { id: replyId, kind: 'reply', title: role.name, at, model: role.model, text: '', running: true, startedAt, trace: [] }
    setSpaces((current) => current.map((item) => item.id !== wsId ? item : {
      ...item,
      conversations: item.conversations.some((chat) => chat.id === targetId)
        ? item.conversations.map((chat) => chat.id !== targetId ? chat : {
          ...chat,
          title: chat.title === '新对话' ? goal.slice(0, 24) : chat.title,
          updatedAt: '刚刚',
          entries: [...chat.entries, userEntry, replyEntry],
        })
        : [{ id: targetId, title: goal.slice(0, 24), updatedAt: '刚刚', role: roleId, entries: [userEntry, replyEntry] }, ...item.conversations],
    }))
    if (targetId !== convId) setConvId(targetId)
    setDraft('')
    startRun(wsId, targetId, replyId, goal, conversation.entries, images)
  }

  /* 产物落库：回答里出现 :::artifact 就同步一次。接口幂等，重复调用不会刷版本号 */
  const capturedArtifacts = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!conversation?.entries) return
    for (const entry of conversation.entries) {
      if (entry.kind !== 'reply') continue
      const text = 'text' in entry && typeof entry.text === 'string' ? entry.text : ''
      if (!text.includes(':::artifact')) continue
      if (capturedArtifacts.current.has(entry.id)) continue
      capturedArtifacts.current.add(entry.id)
      void artifactApi.capture(convId, entry.id, text).catch(() => {
        /* 失败就允许下次重试，不要把 id 卡死 */
        capturedArtifacts.current.delete(entry.id)
      })
    }
  }, [conversation, convId])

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
                  onPickSample={(text) => { setDraft(text); setComposerFocus((value) => value + 1) }}
                  onOpenArtifact={(slug) => setDesk({ slug })}
                  onSend={sendMessage}
                  onProposal={acceptProposal}
                  onDismissProposal={dismissProposal}
                  onEditRoles={() => openSettings('roles')}
                  onPlanMeeting={planMeetingIntoFlow}
                  onOpenWorkflow={(id) => {
                    setMode('flow')
                    void workflowClient.checkpoint(id).then((checkpoint) => {
                      publishWorkflowCheckpoint(checkpoint)
                      const plan = checkpoint.plan
                      if (plan && !flow.running) updateFlow((current) => ({
                        ...current, goal: plan.goal, startId: plan.startId, rounds: plan.rounds,
                        workspaceId: checkpoint.workspaceId, sourceConversationId: checkpoint.source?.conversationId,
                        blocks: plan.blocks.map((block, index) => ({ ...block, kind: block.kind as BlockKind, x: 80 + index * 240, y: 160 })),
                        edges: plan.edges.map((edge, index) => ({ ...edge, id: `e-${index}` })),
                        outputs: checkpoint.outputs ?? {}, activeIds: [], doneIds: [], log: [],
                        progress: checkpoint.status === 'waiting_input' ? '等待人工决策' : '工作流记录',
                      }))
                      if (!flow.running && canResumeWorkflow(checkpoint)) {
                        workflowCheckpointId.current = id
                        saveJson('sagent-workflow-run', { checkpointId: id, workspaceId: checkpoint.workspaceId ?? wsId })
                        setResumable({ ...checkpoint, id })
                      }
                    })
                      .catch((error: unknown) => updateFlow((current) => ({ ...current, progress: String(error) })))
                  }}
                  onApprove={approveCommand}
                  onSkillProposal={acceptSkillProposal}
                  onDismissSkill={dismissSkillProposal}
                  onMemoryAccept={acceptMemoryCandidate}
                  onMemoryDismiss={dismissMemoryCandidate}
                  busy={running}
                  onUndo={undoChangesFor} />
              )}
              {mode === 'meeting' && (
                <MeetingView state={meeting} onChange={setMeeting} roles={roleList}
                  onStart={startMeeting} onAnswer={answerMeeting} onStop={stopMeeting} onReset={resetMeeting}
                  onPlan={planMeetingIntoFlow} />
              )}
              {mode === 'flow' && (
                <FlowView state={flow} onChange={updateFlow} roles={roleList} executionGoal={draft || flow.goal}
                  onResolveRoleGaps={resolveDraftRoles}
                  canUndo={canUndo()} onUndo={undoFlow}
                  readOnly={!workspace.fullAccess}
                  onOpenLibrary={() => setInspector(true)}
                  onRun={() => startWorkflow(draft || flow.goal || '按画布结构执行')}
                  onStop={stopWorkflow}
                  onReconnect={workflowDetached ? () => attachWorkflow(workflowRunId.current) : undefined}
                  details={workflowDetails}
                  onDecision={(decision) => void decideWorkflow(decision)}
                  onArtifact={(id) => {
                    const runId = workflowDetails?.runId
                    if (runId) void workflowClient.artifact(runId, id).then((artifact) => setArtifactPreview(artifact.content))
                      .catch((error: unknown) => setArtifactPreview(error instanceof Error ? error.message : String(error)))
                  }}
                  artifactPreview={artifactPreview}
                  resume={resumable}
                  onResume={resumeWorkflow} />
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
              sendHint={
                mode === 'flow' ? (flow.running ? '工作流正在执行，等它跑完或点停止' : undefined)
                  : mode !== 'meeting' ? undefined
                    : meeting.asking ? undefined
                      : meeting.result || meeting.error ? '会议已结束，点「重置」再开一场'
                        : meeting.round === 0 ? '先在画布上写下议题并开始会议'
                          : '会议进行中，等主持人提问后再回答'
              }
              onStop={stopRun}
              onChangeDraft={setDraft}
              onChangeRole={changeRole}
              onToggleAccess={() => toggleAccess(wsId)}
              deep={deepMode}
              onToggleDepth={() => setDeepMode((value) => {
                const next = !value
                localStorage.setItem('sagent-depth', next ? 'deep' : 'fast')
                return next
              })}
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

      {desk && !settings && (
        <>
          <div className="desk-backdrop" onClick={() => setDesk(null)} />
          <DeskView conversationId={convId} slug={desk.slug} onClose={() => setDesk(null)} />
        </>
      )}

    </div>
  )
}
