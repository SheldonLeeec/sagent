import { useEffect, useMemo, useState } from 'react'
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
import { providers as seedProviders, roles as seedRoles, seedGroups, workspaceById, workspaces } from './data'
import type { Mode } from './data'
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

  const sendMessage = (text: string) => {
    const body = text.trim()
    if (!body) return
    const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    setSpaces((current) => current.map((item) => item.id !== wsId ? item : {
      ...item,
      conversations: item.conversations.map((chat) => chat.id !== convId ? chat : {
        ...chat,
        title: chat.title === '新对话' ? body.slice(0, 24) : chat.title,
        updatedAt: '刚刚',
        entries: [
          ...chat.entries,
          { id: `u-${Date.now()}`, kind: 'user', title: '你', text: body, at: now },
          { id: `r-${Date.now()}`, kind: 'reply', title: role.name, at: now, ms: 3200, model: role.model,
            text: '收到。这里是壳子：真实回复会由模型流式写入，布局按长回复验证过。' },
        ],
      }),
    }))
    setDraft('')
  }
  const role = roleList.find((item) => item.id === roleId) ?? roleList[0]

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
              running={false}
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
          <RolePalette roles={roleList} groups={roleGroups} onAdd={addFlowBlock} />
        </aside>
      )}

    </div>
  )
}
