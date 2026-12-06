import { useEffect, useMemo, useRef, useState } from 'react'
import { Chat, Flow, Folder, Panel, Shield, Users } from './icons'
import { Rail } from './Rail'
import { ChatView } from './ChatView'
import { RolePalette } from './RolePalette'
import { MeetingLog, MeetingView, initialMeeting } from './MeetingView'
import { FlowView, initialFlow } from './FlowView'
import type { FlowBlock, FlowState } from './FlowView'
import { Composer } from './Composer'
import { SettingsView } from './SettingsView'
import type { SettingsSection } from './SettingsView'
import { SignInDialog, loadAccounts, loadActiveAccount, saveAccounts, saveActiveAccount, seedAccounts } from './Accounts'
import type { Account } from './Accounts'
import { demoConclusion, demoTrace, providers as seedProviders, roles as seedRoles, seedGroups, workspaceById, workspaces } from './data'
import type { Entry, Mode } from './data'
import type { MeetingState } from './MeetingView'
import type { Provider, Role, RoleGroup } from './data'

const modes: { id: Mode; label: string }[] = [
  { id: 'chat', label: '对话' },
  { id: 'meeting', label: '会议室' },
  { id: 'flow', label: '工作流' },
]

export function App() {
  const [mode, setMode] = useState<Mode>('chat')
  const [wsId, setWsId] = useState('ws-main')
  const [convId, setConvId] = useState('c1')
  const [roleId, setRoleId] = useState('implementer')
  const [draft, setDraft] = useState('')
  const [settings, setSettings] = useState(false)
  const [spaces, setSpaces] = useState(workspaces)
  const [seq, setSeq] = useState(1)
  const [inspector, setInspector] = useState(true)
  const [zoom, setZoom] = useState(0)
  const [meeting, setMeeting] = useState<MeetingState>(initialMeeting)
  const [flow, setFlow] = useState<FlowState>(initialFlow)
  const [roleList, setRoleList] = useState<Role[]>(seedRoles)
  const [providerList, setProviderList] = useState<Provider[]>(seedProviders)
  const [roleGroups, setRoleGroups] = useState<RoleGroup[]>(seedGroups)
  const [theme, setTheme] = useState(() => localStorage.getItem('sagent-theme') ?? 'slate')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('account')
  const [accounts, setAccounts] = useState<Account[]>(loadAccounts)
  const [accountId, setAccountId] = useState<string | null>(() => loadActiveAccount(loadAccounts()))
  const [accountDialog, setAccountDialog] = useState(false)
  const [roleUsage, setRoleUsage] = useState<Record<string, number>>({
    implementer: 24, architect: 18, reviewer: 12, analyst: 9, writer: 6, host: 4,
  })

  const account = accounts.find((item) => item.id === accountId) ?? null

  useEffect(() => saveAccounts(accounts), [accounts])
  useEffect(() => saveActiveAccount(accountId), [accountId])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('sagent-theme', theme)
  }, [theme])

  const openSettings = (section: SettingsSection = 'account') => {
    setSettingsSection(section)
    setSettings(true)
  }

  const role = roleList.find((item) => item.id === roleId) ?? roleList[0]
  const runTimers = useRef<number[]>([])
  useEffect(() => () => runTimers.current.forEach((timer) => window.clearTimeout(timer)), [])

  const workspace = spaces.find((item) => item.id === wsId) ?? spaces[0]
  const conversation = workspace.conversations.find((item) => item.id === convId) ?? workspace.conversations[0]

  const addConversation = (workspaceId: string) => {
    const id = `new-${seq}`
    setSeq((value) => value + 1)
    setSpaces((current) => current.map((item) => item.id === workspaceId
      ? { ...item, conversations: [{ id, title: '新对话', updatedAt: '刚刚', role: roleId, entries: [] }, ...item.conversations] }
      : item))
    setWsId(workspaceId)
    setConvId(id)
    setMode('chat')
  }

  const addFlowBlock = (roleId: string) => {
    setFlow((current) => {
      const index = current.blocks.length
      const block: FlowBlock = {
        id: `b-${Date.now().toString(36)}-${index}`,
        kind: 'agent',
        roleId,
        label: roleList.find((role) => role.id === roleId)?.name ?? '任务',
        x: 40 + (index % 3) * 210,
        y: 40 + Math.floor(index / 3) * 96,
      }
      return { ...current, blocks: [...current.blocks, block], startId: current.startId ?? block.id }
    })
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
    setSpaces((current) => {
      const left = current.filter((item) => item.id !== workspaceId)
      if (!left.length) return current
      if (workspaceId === wsId) {
        setWsId(left[0].id)
        setConvId(left[0].conversations[0]?.id ?? '')
      }
      return left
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
    setSpaces((current) => current.map((item) => ({
      ...item,
      conversations: item.conversations.filter((chat) => chat.id !== conversationId),
    })))
    if (conversationId === convId) {
      const left = workspace.conversations.filter((chat) => chat.id !== conversationId)
      setConvId(left[0]?.id ?? '')
    }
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

  /**
   * 没有后端时的一次「运行」：先插入一条 running 的回复，再按节奏把过程条目推上去。
   * 接真实 Agent 时把这里的定时器换成流式事件即可，渲染层不用改。
   */
  const stopRun = () => {
    runTimers.current.forEach((timer) => window.clearTimeout(timer))
    runTimers.current = []
    const running = conversation?.entries.find((entry) => entry.kind === 'reply' && entry.running)
    if (!running) return
    updateEntry(wsId, convId, running.id, (entry) => ({
      ...entry,
      running: false,
      stopped: true,
      elapsed: Date.now() - (entry.startedAt ?? Date.now()),
      text: entry.text || '已停止。已经跑完的步骤留在上面，可以点「已完成」展开。',
    }))
  }

  const sendMessage = (text: string) => {
    const body = text.trim()
    if (!body) return
    // 一次只跑一个：上一条还在跑就先别叠新的，否则两条流会互相覆盖
    if (conversation?.entries.some((entry) => entry.kind === 'reply' && entry.running)) return
    const startedAt = Date.now()
    const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    const replyId = `r-${startedAt}`
    setSpaces((current) => current.map((item) => item.id !== wsId ? item : {
      ...item,
      conversations: item.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        title: chat.title === '新对话' ? body.slice(0, 24) : chat.title,
        updatedAt: '刚刚',
        entries: [
          ...chat.entries,
          { id: `u-${startedAt}`, kind: 'user', title: '你', text: body, at: now },
          { id: replyId, kind: 'reply', title: role.name, at: now, model: role.model, text: '', running: true, startedAt, trace: [] },
        ],
      }),
    }))
    setDraft('')

    runTimers.current.forEach((timer) => window.clearTimeout(timer))
    runTimers.current = []
    const pace = 640
    demoTrace.forEach((item, index) => {
      runTimers.current.push(window.setTimeout(() => {
        updateEntry(wsId, convId, replyId, (entry) => entry.running
          ? { ...entry, trace: [...(entry.trace ?? []), item] }
          : entry)
      }, pace * (index + 1)))
    })
    runTimers.current.push(window.setTimeout(() => {
      updateEntry(wsId, convId, replyId, (entry) => {
        if (!entry.running) return entry
        const spent = Date.now() - startedAt
        return { ...entry, running: false, elapsed: spent, ms: spent, text: demoConclusion }
      })
    }, pace * (demoTrace.length + 2)))
  }

  const activeReply = conversation?.entries.find((entry) => entry.kind === 'reply' && entry.running)
  const running = Boolean(activeReply)

  return (
    <div className={inspector && mode !== 'chat' && !settings ? 'shell with-inspector' : 'shell'}>
      <Rail
        workspaces={spaces}
        activeWorkspace={wsId}
        activeConversation={convId}
        account={account ?? accounts[0] ?? seedAccounts[0]}
        version="0.1.0"
        onSelectWorkspace={setWsId}
        onSelectConversation={(workspaceId, conversationId) => { setWsId(workspaceId); setConvId(conversationId); setMode('chat') }}
        onNewConversation={addConversation}
        onRenameConversation={renameConversation}
        onDeleteConversation={deleteConversation}
        onPinConversation={pinConversation}
        onPinWorkspace={pinWorkspace}
        onRenameWorkspace={renameWorkspace}
        onDeleteWorkspace={deleteWorkspace}
        onOpenSettings={() => openSettings('account')}
        onOpenAppearance={() => openSettings('appearance')}
        onCheckUpdate={() => openSettings('update')}
        onSwitchAccount={() => setAccountDialog(true)}
        onSignOut={() => { setAccountId(null); setAccountDialog(true) }}
      />

      <main className="stage">
        <header className="stage-head">
          <div className="stage-heading">
            <button className="stage-path"><Folder size={11} />{workspace.directory}</button>
            <h1>{conversation?.title ?? '新对话'}</h1>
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
            account={account} accounts={accounts}
            onSwitchAccount={() => setAccountDialog(true)}
            onSignOut={() => { setAccountId(null); setAccountDialog(true) }}
            roles={roleList} onPatchRole={(id, patch) => setRoleList((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item))}
            providers={providerList} onChangeProviders={setProviderList}
            groups={roleGroups} onChangeGroups={setRoleGroups} />
        ) : (
          <>
            <div className="stage-body">
              {mode === 'chat' && conversation && <ChatView conversation={conversation} roleName={role.name} />}
              {mode === 'meeting' && <MeetingView state={meeting} onChange={setMeeting} roles={roleList} />}
              {mode === 'flow' && <FlowView state={flow} onChange={setFlow} roles={roleList} onOpenLibrary={() => setInspector(true)} />}
            </div>
            <Composer
              mode={mode}
              workspaceId={wsId}
              roleId={roleId}
              roles={roleList}
              groups={roleGroups}
              usage={roleUsage}
              draft={draft}
              running={running}
              onStop={stopRun}
              onChangeDraft={setDraft}
              onChangeRole={setRoleId}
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
