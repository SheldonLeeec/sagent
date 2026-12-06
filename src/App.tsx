import { useEffect, useMemo, useState } from 'react'
import { Chat, Flow, Folder, Panel, Shield, Users } from './icons'
import { Rail } from './Rail'
import { ChatView } from './ChatView'
import { MeetingLog, MeetingView, initialMeeting } from './MeetingView'
import { FlowView } from './FlowView'
import { Composer } from './Composer'
import { SettingsView } from './SettingsView'
import { providers as seedProviders, roles as seedRoles, workspaceById, workspaces } from './data'
import type { Mode } from './data'
import type { MeetingState } from './MeetingView'
import type { Provider, Role } from './data'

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
  const [roleList, setRoleList] = useState<Role[]>(seedRoles)
  const [providerList, setProviderList] = useState<Provider[]>(seedProviders)
  const [theme, setTheme] = useState(() => localStorage.getItem('sagent-theme') ?? 'slate')

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('sagent-theme', theme)
  }, [theme])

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
    <div className={inspector && !settings ? 'shell with-inspector' : 'shell'}>
      <Rail
        workspaces={spaces}
        activeWorkspace={wsId}
        activeConversation={convId}
        roleName={role.name}
        onSelectWorkspace={setWsId}
        onSelectConversation={(workspaceId, conversationId) => { setWsId(workspaceId); setConvId(conversationId); setMode('chat') }}
        onNewConversation={addConversation}
        onRenameConversation={renameConversation}
        onDeleteConversation={deleteConversation}
        onPinConversation={pinConversation}
        onPinWorkspace={pinWorkspace}
        onRenameWorkspace={renameWorkspace}
        onDeleteWorkspace={deleteWorkspace}
        onOpenSettings={() => setSettings(true)}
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
            <button className="icon-btn" title="会话设置" onClick={() => setInspector((open) => !open)}><Panel size={15} /></button>
          </div>
        </header>

        {settings ? (
          <SettingsView onClose={() => setSettings(false)} theme={theme} onTheme={setTheme}
            roles={roleList} onPatchRole={(id, patch) => setRoleList((current) => current.map((item) => item.id === id ? { ...item, ...patch } : item))}
            providers={providerList} onChangeProviders={setProviderList} />
        ) : (
          <>
            <div className="stage-body">
              {mode === 'chat' && conversation && <ChatView conversation={conversation} roleName={role.name} />}
              {mode === 'meeting' && <MeetingView state={meeting} onChange={setMeeting} roles={roleList} />}
              {mode === 'flow' && <FlowView />}
            </div>
            <Composer
              mode={mode}
              workspaceId={wsId}
              roleId={roleId}
              draft={draft}
              running={false}
              onChangeDraft={setDraft}
              onChangeRole={setRoleId}
              onChangeMode={setMode}
              onSend={sendMessage}
            />
          </>
        )}
      </main>

      {inspector && !settings && mode === 'meeting' && (
        <aside className="inspector">
          <MeetingLog state={meeting} />
        </aside>
      )}

      {inspector && !settings && mode !== 'meeting' && (
        <aside className="inspector">
          <div className="inspector-head">
            <h2>会话设置</h2>
            <button className="icon-btn" onClick={() => setInspector(false)}>×</button>
          </div>
          <div className="field">
            <span>角色</span>
            <select value={roleId} onChange={(event) => setRoleId(event.target.value)}>
              {roleList.map((item) => <option key={item.id} value={item.id}>{item.avatar ? `${item.avatar} ` : ''}{item.name}</option>)}
            </select>
          </div>
          <div className="field">
            <span>模型</span>
            <input value={role.model} readOnly />
          </div>
          <div className="field">
            <span>工作区权限</span>
            <select defaultValue="full">
              <option value="full">完全访问（可读写文件）</option>
              <option value="read">只读</option>
            </select>
          </div>
          {mode === 'flow' && (
            <div className="field">
              <span>节点缩放</span>
              <input type="range" min={60} max={140} value={100 + zoom} onChange={(event) => setZoom(Number(event.target.value) - 100)} />
            </div>
          )}
          <div className="inline-actions">
            <button><Shield size={13} />权限说明</button>
            <button><Users size={13} />角色详情</button>
          </div>
          <p style={{ color: 'var(--muted-2)', fontSize: 11.5, lineHeight: 1.7 }}>
            这里是会话级的设置面板：角色、模型、权限都只影响当前会话，不改全局默认。
          </p>
        </aside>
      )}
    </div>
  )
}
