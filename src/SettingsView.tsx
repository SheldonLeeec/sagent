import { useEffect, useState } from 'react'
import { ArrowLeft, Check, Chevron, Cpu, Folder, More, Pencil, Plus, Refresh, Shield, Trash, Users, Wand } from './icons'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import type { Provider, Role, RoleGroup, Workspace } from './data'
import { RoleAvatar } from './RoleAvatar'
import type { Account } from './Accounts'
import { api } from './api'
import { SchedulesPane } from './SchedulesPane'
import type { MemoryEntryView, MemoryKind, SkillView } from '../shared/protocol'

export type SettingsSection = 'account' | 'roles' | 'memory' | 'skills' | 'schedules' | 'api' | 'tools' | 'appearance' | 'update' | 'about'
type Section = SettingsSection
const navItems: { id: Section; label: string }[] = [
  { id: 'account', label: '账户与工作区' },
  { id: 'roles', label: '角色库' },
  { id: 'memory', label: '记忆' },
  { id: 'skills', label: '技能' },
  { id: 'schedules', label: '定时任务' },
  { id: 'api', label: 'API 与模型' },
  { id: 'tools', label: '连接器' },
  { id: 'appearance', label: '外观' },
  { id: 'update', label: '更新' },
  { id: 'about', label: '关于' },
]

export function SettingsView({ onClose, initialSection = 'account', theme, onTheme, roles, onPatchRole, onAddRole, providers, providerError, onRefreshProviders, groups, onChangeGroups, account, accounts, workspace, onSwitchAccount, onSignOut, onToggleAccess }: {
  onClose: () => void
  theme: string
  onTheme: (theme: string) => void
  roles: Role[]
  onPatchRole: (id: string, patch: Partial<Role>) => void
  onAddRole: (role: Role) => void
  providers: Provider[]
  providerError: string | null
  onRefreshProviders: () => Promise<void>
  groups: RoleGroup[]
  onChangeGroups: (next: RoleGroup[]) => void
  initialSection?: SettingsSection
  account: Account | null
  accounts: Account[]
  workspace: Workspace
  onSwitchAccount: () => void
  onSignOut: () => void
  onToggleAccess: () => void
}) {
  const [section, setSection] = useState<Section>(initialSection)
  return (
    <div className="settings">
      <div className="settings-nav">
        <button className="settings-back" onClick={onClose}><ArrowLeft size={14} />返回</button>
        {navItems.map((item) => (
          <button key={item.id} className={section === item.id ? 'on' : ''} onClick={() => setSection(item.id)}>
            {item.label}
          </button>
        ))}
        <span className="ver">Sagent 0.1.0 · 本地</span>
      </div>

      <div className="settings-pane">
        {section === 'account' && (
          <AccountPane account={account} accounts={accounts} workspace={workspace} onEditRoles={() => setSection('roles')}
            onSwitchAccount={onSwitchAccount} onSignOut={onSignOut} onToggleAccess={onToggleAccess} />
        )}
        {section === 'roles' && <RolesPane roles={roles} onPatchRole={onPatchRole} onAddRole={onAddRole} providers={providers} groups={groups} onChangeGroups={onChangeGroups} />}
        {section === 'memory' && <MemoryPane workspace={workspace} />}
        {section === 'skills' && <SkillsPane workspace={workspace} />}
        {section === 'schedules' && <SchedulesPane workspace={workspace} roles={roles} />}
        {section === 'api' && <ApiPane providers={providers} error={providerError} onRefresh={onRefreshProviders} />}
        {section === 'tools' && <ConnectorsPane workspace={workspace} />}
        {section === 'appearance' && <AppearancePane theme={theme} onTheme={onTheme} />}
        {section === 'update' && <UpdatePane />}
        {section === 'about' && <AboutPane />}
      </div>
    </div>
  )
}

function AccountPane({ account, accounts, workspace, onEditRoles, onSwitchAccount, onSignOut, onToggleAccess }: {
  account: Account | null
  accounts: Account[]
  workspace: Workspace
  onEditRoles: () => void
  onSwitchAccount: () => void
  onSignOut: () => void
  onToggleAccess: () => void
}) {
  const [notice, setNotice] = useState('')
  const fullAccess = workspace.fullAccess
  return (
    <>
      <header><h3>账户与工作区</h3><p>账户只保存在本机；当前角色决定谁在回答你，工作区决定它能碰哪些文件。</p></header>
      <div className="profile-card">
        <RoleAvatar value={account?.avatar} name={account?.name ?? '未登录'} size={30} />
        <div className="profile-ident">
          <strong>{account?.name ?? '未登录'}</strong>
          <span>{account ? `${account.email} · ${account.plan}` : '本机还没有账户'}</span>
        </div>
        <button onClick={onSwitchAccount}>{accounts.length > 1 ? '切换账户' : '登录'}</button>
      </div>
      <div className="inline-actions">
        <button onClick={onEditRoles}><Users size={13} />编辑角色</button>
        {account && <button onClick={onSignOut}><Shield size={13} />退出登录</button>}
      </div>
      <div className="kv">
        <div className="kv-row"><span>工作区</span><strong>{workspace.name}</strong></div>
        <div className="kv-row"><span>目录</span><strong>{workspace.directory || '尚未选择'}</strong></div>
        <div className="kv-row"><span>本机数据</span><strong>浏览器 localStorage</strong></div>
        <div className="kv-row"><span>文件权限</span><strong>{fullAccess ? '完全访问' : '只读'}</strong></div>
      </div>
      {notice && <p className="settings-notice">{notice}</p>}
      <div className="inline-actions">
        <button disabled title="桌面端才有系统文件管理器" onClick={() => setNotice('浏览器预览里没有文件管理器，装成桌面端后可用')}>
          <Folder size={13} />打开文件夹
        </button>
        <button className={fullAccess ? 'on' : ''} aria-pressed={fullAccess}
          onClick={() => { onToggleAccess(); setNotice(fullAccess ? '已切到只读：Agent 只能读文件' : '已开启完全访问：Agent 可以在工作区写入') }}>
          <Shield size={13} />{fullAccess ? '完全访问' : '只读'}
        </button>
      </div>
    </>
  )
}

/* ---------------- 角色库：分组树 + 角色 ---------------- */

type Group = { id: string; name: string; parentId: string | null }
type Member = { id: string; name: string; description: string; useCases: string; groupId: string; model: string; avatar: string; provider?: string }


const groupOfRole: Record<string, string> = {
  host: 'g-collab',
  architect: 'g-arch',
  implementer: 'g-build',
  reviewer: 'g-quality',
  analyst: 'g-research',
  writer: 'g-writing',
}

const membersOfRoles = (source: Role[]): Member[] => source.map((role) => ({
  id: role.id,
  name: role.name,
  description: role.description,
  useCases: role.useCases ?? '',
  groupId: role.groupId ?? groupOfRole[role.id] ?? 'g-dev',
  model: role.model,
  avatar: role.avatar ?? role.name.slice(0, 1),
  provider: role.provider,
}))

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${seq++}`

function pathOf(groups: Group[], id: string): string {
  const chain: string[] = []
  let current: Group | undefined = groups.find((group) => group.id === id)
  while (current) {
    chain.unshift(current.name)
    current = current.parentId ? groups.find((group) => group.id === current!.parentId) : undefined
  }
  return chain.join(' / ')
}

function polish(name: string, text: string) {
  const body = text.trim()
  const head = name.trim() ? `${name.trim()}：` : ''
  const sentences = body
    ? body.split(/[。；\n]+/).map((part) => part.trim()).filter(Boolean).join('；')
    : '负责把这类工作做到可以直接交付'
  return `${head}${sentences}。遇到信息不足时先说明假设，再给结论。`
}

function RolesPane({ roles, onPatchRole, onAddRole, providers, groups, onChangeGroups }: {
  roles: Role[]; onPatchRole: (id: string, patch: Partial<Role>) => void; onAddRole: (role: Role) => void; providers: Provider[]
  groups: RoleGroup[]; onChangeGroups: (next: RoleGroup[]) => void
}) {
  const setGroups = (next: RoleGroup[] | ((current: RoleGroup[]) => RoleGroup[])) =>
    onChangeGroups(typeof next === 'function' ? next(groups) : next)
  const members: Member[] = membersOfRoles(roles)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null)
  const [selectedMember, setSelectedMember] = useState<string | null>('implementer')
  const [draft, setDraft] = useState<Member | null>(null)
  const [creating, setCreating] = useState<{ parentId: string | null; name: string } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [polishing, setPolishing] = useState(false)
  const [notice, setNotice] = useState('')

  const childrenOf = (parentId: string | null) => groups.filter((group) => group.parentId === parentId)
  const membersOf = (groupId: string) => members.filter((member) => member.groupId === groupId)

  const toggle = (id: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const addGroup = (parentId: string | null) => {
    setCreating({ parentId, name: '' })
    if (parentId) setCollapsed((current) => {
      const next = new Set(current)
      next.delete(parentId)
      return next
    })
  }

  const commitGroup = () => {
    if (!creating) return
    const name = creating.name.trim()
    if (name) {
      const group = { id: nextId('g'), name, parentId: creating.parentId }
      setGroups((current) => [...current, group])
      setSelectedGroup(group.id)
    }
    setCreating(null)
  }

  const removeGroup = (id: string) => {
    const hasChildren = groups.some((group) => group.parentId === id)
    const hasMembers = members.some((member) => member.groupId === id)
    if (hasChildren || hasMembers) { setNotice('分组里还有角色或子分组，先移走再删除。'); return }
    setNotice('')
    setGroups((current) => current.filter((group) => group.id !== id))
    if (selectedGroup === id) setSelectedGroup(null)
  }

  const startRole = (groupId: string) => {
    setSelectedGroup(groupId)
    setDraft({ id: nextId('r'), name: '', description: '', useCases: '', groupId, model: providers[0]?.defaultModel ?? '', provider: providers[0]?.id, avatar: '🙂' })
  }

  const saveRole = () => {
    if (!draft || !draft.name.trim()) return
    const exists = roles.some((role) => role.id === draft.id)
    if (exists) {
      onPatchRole(draft.id, {
        name: draft.name, description: draft.description, model: draft.model,
        avatar: draft.avatar, useCases: draft.useCases, groupId: draft.groupId, provider: draft.provider,
      })
    } else {
      onAddRole({
        id: draft.id, name: draft.name, category: '自定义', description: draft.description,
        model: draft.model, avatar: draft.avatar, groupId: draft.groupId,
        useCases: draft.useCases, provider: draft.provider,
      })
    }
    setSelectedMember(draft.id)
    setCollapsed((current) => {
      const next = new Set(current)
      next.delete(draft.groupId)
      return next
    })
    setDraft(null)
  }

  const runPolish = () => {
    if (!draft) return
    setPolishing(true)
    window.setTimeout(() => {
      setDraft((current) => current ? { ...current, description: polish(current.name || current.useCases, current.description) } : current)
      setPolishing(false)
    }, 500)
  }

  const rowMenu = (group: Group): MenuItem[] => [
    { id: 'sub', label: '新建子分组', icon: <Folder size={14} />, onSelect: () => addGroup(group.id) },
    { id: 'role', label: '在此新建角色', icon: <Plus size={14} />, onSelect: () => startRole(group.id) },
    { id: 'rename', label: '重命名', icon: <Pencil size={14} />, onSelect: () => setRenaming(group.id) },
    { id: 'sep', label: '', separator: true },
    { id: 'remove', label: '删除分组', icon: <Trash size={14} />, danger: true, onSelect: () => removeGroup(group.id) },
  ]

  const renderGroup = (group: Group, depth: number): React.ReactNode => {
    const kids = childrenOf(group.id)
    const list = membersOf(group.id)
    const open = !collapsed.has(group.id) || renaming === group.id
    const active = selectedGroup === group.id && !draft

    return (
      <div key={group.id}>
        <div className={active ? 'tree-row on' : 'tree-row'} style={{ paddingInlineStart: 6 + depth * 14 }}
          onContextMenu={(event) => {
            event.preventDefault()
            setMenu({ x: event.clientX, y: event.clientY, items: rowMenu(group) })
          }}>
          <button className="tree-toggle" onClick={() => toggle(group.id)} aria-expanded={open}>
            <Chevron size={11} className="chev" />
          </button>
          <button className="tree-name" onClick={() => { setSelectedGroup(group.id); setDraft(null) }}>
            <Folder size={13} />
            {renaming === group.id ? (
              <input className="tree-input" autoFocus defaultValue={group.name}
                onClick={(event) => event.stopPropagation()}
                onBlur={(event) => {
                  const next = event.target.value.trim()
                  if (next) setGroups((current) => current.map((item) => item.id === group.id ? { ...item, name: next } : item))
                  setRenaming(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
                  if (event.key === 'Escape') setRenaming(null)
                }} />
            ) : (
              <span className="tree-label">{group.name}</span>
            )}
            <small>{kids.length + list.length}</small>
          </button>
          <span className="tree-actions">
            <button className="icon-btn" title="新建角色" onClick={() => startRole(group.id)}><Plus size={13} /></button>
            <button className="icon-btn" title="更多"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                setMenu({ x: rect.right - 190, y: rect.bottom + 4, items: rowMenu(group) })
              }}><More size={13} /></button>
          </span>
        </div>

        {open && (
          <div>
            {kids.map((child) => renderGroup(child, depth + 1))}
            {list.map((member) => (
              <div key={member.id} className={draft?.id === member.id ? 'tree-leaf on' : 'tree-leaf'}
                style={{ paddingInlineStart: 6 + (depth + 1) * 14 + 18 }}>
                <button className="tree-name" onClick={() => { setSelectedMember(member.id); setSelectedGroup(null); setDraft(null) }}>
                  <RoleAvatar value={member.avatar} name={member.name} size={18} />
                  <span className="tree-label">{member.name}</span>
                  {member.id === 'implementer' && <em>当前</em>}
                </button>
              </div>
            ))}
            {creating?.parentId === group.id && (
              <div className="tree-leaf" style={{ paddingInlineStart: 6 + (depth + 1) * 14 + 18 }}>
                <input className="tree-input" autoFocus placeholder="新分组名" value={creating.name}
                  onChange={(event) => setCreating({ ...creating, name: event.target.value })}
                  onBlur={commitGroup}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitGroup()
                    if (event.key === 'Escape') setCreating(null)
                  }} />
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const rootGroups = childrenOf(null)

  return (
    <>
      <header><h3>角色与 API</h3><p>共 {members.length} 个角色，{groups.length} 个分组。分组可以一层套一层，像文件夹一样。</p></header>
      {notice && <p className="settings-notice">{notice}</p>}

      <div className="roles-panel">
        <div className="roles-tree">
          <div className="roles-tree-head">
            <span>角色库</span>
            <small className="tree-count">{groups.length} 组 · {members.length} 人</small>
          </div>

          {rootGroups.map((group) => renderGroup(group, 0))}

          {creating?.parentId === null && (
            <div className="tree-leaf" style={{ paddingInlineStart: 24 }}>
              <input className="tree-input" autoFocus placeholder="新分组名" value={creating.name}
                onChange={(event) => setCreating({ ...creating, name: event.target.value })}
                onBlur={commitGroup}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitGroup()
                  if (event.key === 'Escape') setCreating(null)
                }} />
            </div>
          )}

          <button className="tree-add" onClick={() => addGroup(null)}><Plus size={13} />新建分组</button>
        </div>

        <div className="roles-detail">
          {draft ? (
            <>
              <div className="detail-head">
                <h4>{members.some((member) => member.id === draft.id) ? '编辑角色' : '新建角色'}</h4>
                <span className="detail-path">{pathOf(groups, draft.groupId) || '未分组'}</span>
              </div>
              <div className="field"><span>名称</span>
                <input value={draft.name} placeholder="例如：性能工程师"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></div>
              <div className="field">
                <span>头像</span>
                <div className="avatar-row">
                  <RoleAvatar value={draft.avatar} name={draft.name || '?'} size={30} />
                  <label className="avatar-upload">
                    <input type="file" accept="image/*"
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        if (!file) return
                        const reader = new FileReader()
                        reader.onload = () => setDraft((current) => current ? { ...current, avatar: String(reader.result) } : current)
                        reader.readAsDataURL(file)
                      }} />
                    上传照片
                  </label>
                  {['🧭', '🏛', '🛠', '🔍', '📊', '✍️', '🤖', '🧪', '🎯', '💡'].map((emoji) => (
                    <button key={emoji} className={draft.avatar === emoji ? 'emoji on' : 'emoji'}
                      onClick={() => setDraft({ ...draft, avatar: emoji })}>{emoji}</button>
                  ))}
                  <input className="avatar-input" value={draft.avatar} maxLength={4} placeholder="自定义"
                    onChange={(event) => setDraft({ ...draft, avatar: event.target.value })} />
                </div>
              </div>
              <div className="field"><span>适用场景</span>
                <input value={draft.useCases} placeholder="例如：排查慢查询与内存问题"
                  onChange={(event) => setDraft({ ...draft, useCases: event.target.value })} /></div>
              <div className="field">
                <span className="field-label">
                  人物描述
                  <button className="ghost-mini" onClick={runPolish} disabled={polishing} title="壳子：本地模拟润色">
                    <Wand size={12} />{polishing ? '润色中…' : 'AI 润色'}
                  </button>
                </span>
                <textarea rows={4} value={draft.description} placeholder="一段话说清语气和专长"
                  onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              </div>
              <div className="field"><span>所属分组</span>
                <select value={draft.groupId} onChange={(event) => setDraft({ ...draft, groupId: event.target.value })}>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>{pathOf(groups, group.id)}</option>
                  ))}
                </select>
              </div>
              <div className="field"><span>API</span>
                <select value={draft.provider ?? providers[0]?.id ?? ''} onChange={(event) => {
                  const provider = providers.find((item) => item.id === event.target.value)
                  setDraft({ ...draft, provider: event.target.value, model: provider?.defaultModel ?? draft.model })
                }}>
                  {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                </select>
              </div>
              <div className="field"><span>模型</span>
                <select value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })}>
                  {(providers.find((item) => item.id === (draft.provider ?? providers[0]?.id))?.models ?? [draft.model]).map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              </div>
              <div className="inline-actions">
                <button onClick={() => setDraft(null)}>取消</button>
                <button className="primary" disabled={!draft.name.trim()} onClick={saveRole}><Check size={13} />保存</button>
              </div>
            </>
          ) : selectedMember && members.find((member) => member.id === selectedMember) ? (() => {
            const member = members.find((item) => item.id === selectedMember)!
            return (
              <>
                <div className="detail-head">
                  <RoleAvatar value={member.avatar} name={member.name} size={30} />
                  <h4>{member.name}</h4>
                  <span className="detail-path">{pathOf(groups, member.groupId)}</span>
                  {member.id === 'implementer' && <span className="detail-badge">当前使用</span>}
                </div>
                <div className="detail-body">
                  <span className="detail-label">人物描述</span>
                  <p>{member.description}</p>
                  <span className="detail-label">适用场景</span>
                  <p>{member.useCases || '未填写'}</p>
                  <span className="detail-label">模型</span>
                  <p>{member.model}</p>
                </div>
                <div className="inline-actions">
                  <button onClick={() => setDraft({ ...member })}><Pencil size={13} />编辑角色</button>
                  <button onClick={() => startRole(member.groupId)}><Plus size={13} />在同组新建</button>
                </div>
              </>
            )
          })() : selectedGroup ? (
            <div className="detail-empty">
              <span className="detail-mark"><Folder size={20} /></span>
              <h4>{pathOf(groups, selectedGroup)}</h4>
              <p>{membersOf(selectedGroup).length} 个角色 · {childrenOf(selectedGroup).length} 个子分组</p>
              <div className="inline-actions">
                <button onClick={() => startRole(selectedGroup)}><Plus size={13} />新建角色</button>
                <button onClick={() => addGroup(selectedGroup)}><Folder size={13} />新建子分组</button>
              </div>
            </div>
          ) : (
            <div className="detail-empty">
              <span className="detail-mark"><Users size={20} /></span>
              <h4>选择左侧的角色或分组</h4>
              <p>或者在分组上点 ＋ 新建。分组可以嵌套，用来把几十个角色整理清楚。</p>
            </div>
          )}
        </div>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  )
}

const themes = [
  { id: 'slate', name: '石板灰', note: '默认 · 中性深色', bg: '#17171a', panel: '#202024', accent: '#7fd6b0' },
  { id: 'nord', name: 'Nord', note: '北欧冷蓝', bg: '#242933', panel: '#2f3541', accent: '#88c0d0' },
  { id: 'catppuccin', name: 'Catppuccin', note: '柔紫深色', bg: '#181825', panel: '#252537', accent: '#89b4fa' },
  { id: 'everforest', name: 'Everforest', note: '护眼森林', bg: '#232a2e', panel: '#313a40', accent: '#a7c080' },
  { id: 'rose', name: 'Rosé Pine', note: '暖玫瑰', bg: '#191724', panel: '#26233a', accent: '#ebbcba' },
  { id: 'light', name: 'GitHub Light', note: '浅色 · 白天用', bg: '#f6f8fa', panel: '#ffffff', accent: '#1a7f5a' },
]

function AppearancePane({ theme, onTheme }: { theme: string; onTheme: (theme: string) => void }) {
  return (
    <>
      <header><h3>外观</h3><p>配色取自常见的开源调色板，切换立即生效，重启后保留。</p></header>
      <div className="theme-grid">
        {themes.map((item) => (
          <button key={item.id} className={theme === item.id ? 'theme-card on' : 'theme-card'}
            onClick={() => onTheme(item.id)}>
            <span className="theme-swatch" style={{ background: item.bg }}>
              <i style={{ background: item.panel }} />
              <i style={{ background: item.accent }} />
            </span>
            <span className="theme-name">{item.name}</span>
            <span className="theme-note">{item.note}</span>
            {theme === item.id && <span className="theme-check"><Check size={12} /></span>}
          </button>
        ))}
      </div>
    </>
  )
}



const MEMORY_LABEL: Record<MemoryKind, string> = {
  profile: '用户偏好（长期）',
  project: '这个项目的事实与决定',
  daily: '每天做过的事',
}

const MEMORY_HINT: Record<MemoryKind, string> = {
  profile: '跨工作区生效，写的是你怎么工作，不是你做什么项目',
  project: '只在这个工作区生效，记事实与已经定下的决定',
  daily: '每次真的改了文件才写一条；刷新页面后我靠它接上上次',
}

function MemoryPane({ workspace }: { workspace: Workspace }) {
  const [entries, setEntries] = useState<MemoryEntryView[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [draft, setDraft] = useState('')
  const [draftKind, setDraftKind] = useState<MemoryKind>('profile')
  const [editingId, setEditingId] = useState('')
  const [editText, setEditText] = useState('')

  const load = async () => {
    setBusy(true)
    try {
      const { entries: next } = await api.listMemory(workspace.id)
      setEntries(next)
      setNotice('')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void load() }, [workspace.id])

  const add = async () => {
    const text = draft.trim()
    if (text.length < 2) return
    setBusy(true)
    try {
      /* profile 跨工作区，不带 workspaceId；project/daily 必须带，否则下次注入看不到 */
      const { entry, superseded } = await api.addMemory({
        kind: draftKind,
        text,
        workspaceId: draftKind === 'profile' ? undefined : workspace.id,
      })
      setEntries((current) => [
        /* 被取代的那条服务端已经标了 validTo，本地也要跟上，否则界面还显示它有效 */
        ...current.map((item) => superseded && item.id === superseded.id ? { ...item, validTo: superseded.validTo } : item),
        entry,
      ])
      setDraft('')
      setNotice(superseded
        ? `已记下。旧说法「${superseded.text}」已标为失效，注入时不再出现。`
        : '已记下。下一轮对话开始就会带上它。')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const setValid = async (id: string, valid: boolean) => {
    setBusy(true)
    try {
      const { entry } = valid ? await api.restoreMemory(id) : await api.invalidateMemory(id)
      setEntries((current) => current.map((item) => item.id === id ? entry : item))
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const saveEdit = async (id: string) => {
    const text = editText.trim()
    if (!text) return
    setBusy(true)
    try {
      const { entry } = await api.updateMemory(id, text)
      setEntries((current) => current.map((item) => item.id === id ? entry : item))
      setEditingId('')
      setNotice('改好了。')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const forget = async (id: string) => {
    setBusy(true)
    try {
      await api.forgetMemory(id)
      setEntries((current) => current.filter((entry) => entry.id !== id))
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const clear = async (kind: MemoryKind) => {
    if (!window.confirm(`清空「${MEMORY_LABEL[kind]}」？这条不可撤销。`)) return
    setBusy(true)
    try {
      const { removed } = await api.clearMemory(workspace.id, kind)
      setEntries((current) => current.filter((entry) => entry.kind !== kind))
      setNotice(`已清空 ${removed} 条`)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const groups: MemoryKind[] = ['profile', 'project', 'daily']

  return (
    <>
      <header>
        <h3>记忆</h3>
        <p>这些是 agent 跨会话记得的东西。它决定「上次我们做到哪」能不能答对，所以这里必须看得见、删得掉。</p>
      </header>

      {notice && <p className="api-notice">{notice}</p>}

      {/* 手动记一条：模型提炼的候选要用户点一下，这里是自己写 —— 两条路都通到同一份存储 */}
      <div className="mem-add">
        <div className="mem-add-head">
          <select value={draftKind} onChange={(event) => setDraftKind(event.target.value as MemoryKind)}>
            <option value="profile">长期偏好（跨工作区）</option>
            <option value="project">项目事实（本工作区）</option>
            <option value="daily">日志（按天）</option>
          </select>
          <span className="mem-hint">{MEMORY_HINT[draftKind]}</span>
        </div>
        <textarea
          value={draft}
          rows={2}
          placeholder="例如：以后都用 pnpm，不要用 npm"
          onChange={(event) => setDraft(event.target.value)}
        />
        <button className="api-add" disabled={busy || draft.trim().length < 2} onClick={() => void add()}>
          <Plus size={14} />记一条
        </button>
      </div>

      <div className="api-list">
        {groups.map((kind) => {
          const items = entries.filter((entry) => entry.kind === kind)
          return (
            <div className="mem-group" key={kind}>
              <div className="mem-head">
                <strong>{MEMORY_LABEL[kind]}</strong>
                <span className="api-models">{items.length} 条</span>
                <button className="icon-btn" title="清空这一类" disabled={busy || !items.length}
                  onClick={() => void clear(kind)}><Trash size={13} /></button>
              </div>
              <p className="mem-hint">{MEMORY_HINT[kind]}</p>
              {items.length === 0 && <p className="mem-empty">还没有记录。</p>}
              {items.map((entry) => (
                <div className="mem-row" key={entry.id}>
                  {editingId === entry.id ? (
                    <>
                      <textarea value={editText} rows={2} onChange={(event) => setEditText(event.target.value)} />
                      <div className="mem-meta">
                        <button className="icon-btn" title="保存" disabled={busy || !editText.trim()}
                          onClick={() => void saveEdit(entry.id)}><Check size={12} /></button>
                        <button className="icon-btn" title="取消" onClick={() => setEditingId('')}>×</button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className={entry.validTo ? 'mem-text mem-dead' : 'mem-text'}>{entry.text}</div>
                      <div className="mem-meta">
                        <span>{new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}</span>
                        {entry.source && <code>{entry.source}</code>}
                        {entry.validTo
                          ? (
                            <>
                              <span>已失效</span>
                              <button className="mem-link" disabled={busy} onClick={() => void setValid(entry.id, true)}>恢复</button>
                            </>
                          )
                          : (
                            <button className="mem-link" disabled={busy} title="不再注入到提示词，但保留记录"
                              onClick={() => void setValid(entry.id, false)}>标为失效</button>
                          )}
                        <button className="icon-btn" title="改这一条" disabled={busy}
                          onClick={() => { setEditingId(entry.id); setEditText(entry.text) }}><Pencil size={12} /></button>
                        <button className="icon-btn" title="删掉这条" disabled={busy}
                          onClick={() => void forget(entry.id)}><Trash size={12} /></button>
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          )
        })}
        <button className="api-add" onClick={() => void load()} disabled={busy}>
          <Refresh size={14} />{busy ? '读取中…' : '刷新'}
        </button>
      </div>
    </>
  )
}

/**
 * 技能：这个工作区里攒下来的、可以复用的做法。
 *
 * 为什么放在设置里而不是对话里：这些是「长期资产」，要能一眼看全、能停用、能删。
 * 对话里只负责提议，不该顺手给一个删除入口 —— 删错了要重写一遍代码。
 */
function SkillsPane({ workspace }: { workspace: Workspace }) {
  const [skills, setSkills] = useState<SkillView[]>([])
  const [broken, setBroken] = useState<{ dir: string; error: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const dir = workspace.directory

  const load = async () => {
    if (!dir) {
      setNotice('这个工作区还没有目录，技能无处可放。')
      return
    }
    setBusy(true)
    try {
      const next = await api.listSkills(dir)
      setSkills(next.skills)
      setBroken(next.broken)
      setNotice('')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void load() }, [dir])

  const toggle = async (skill: SkillView) => {
    const next = skill.status === 'active' ? 'disabled' : 'active'
    setBusy(true)
    try {
      await api.toggleSkill(dir, skill.name, next)
      setSkills((current) => current.map((item) => item.name === skill.name ? { ...item, status: next, idleRuns: next === 'active' ? 0 : item.idleRuns } : item))
      setNotice(next === 'active'
        ? `已启用 ${skill.name}`
        : `已停用 ${skill.name}：它不会再出现在工具表和技能目录里，代码还在`)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (skill: SkillView) => {
    if (!window.confirm(`删除技能「${skill.name}」？代码会一起删掉，不能撤销。`)) return
    setBusy(true)
    try {
      await api.deleteSkill(dir, skill.name)
      setSkills((current) => current.filter((item) => item.name !== skill.name))
      setNotice(`已删除 ${skill.name}`)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const when = (at: number) => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '还没用过'

  return (
    <>
      <header>
        <h3>技能</h3>
        <p>同类步骤做过两遍之后，agent 会提议把它固化成技能。这里能看到每个技能什么时候该用、用过几次、最近为什么失败，也能停用或删掉。</p>
      </header>

      {notice && <p className="api-notice">{notice}</p>}

      <div className="api-list">
        {skills.length === 0 && (
          <p className="mem-empty">
            这个工作区还没有技能。当同类步骤反复出现（同一组操作第二次、某个工具反复失败、你说「以后都这样」）时，对话里会弹出提议。
          </p>
        )}

        {skills.map((skill) => (
          <div className={skill.status === 'active' ? 'mem-group' : 'mem-group skill-off'} key={skill.name}>
            <div className="mem-head">
              <strong><code>skill__{skill.name}</code></strong>
              <span className="api-models">{skill.calls} 次{skill.failures ? ` · 失败 ${skill.failures}` : ''}</span>
              <div className="skill-actions">
                <button disabled={busy} onClick={() => void toggle(skill)}>{skill.status === 'active' ? '停用' : '启用'}</button>
                <button disabled={busy} onClick={() => void remove(skill)}>删除</button>
              </div>
            </div>
            <p className="mem-hint">{skill.when}</p>
            <div className="mem-meta">
              <span>{skill.status === 'active' ? '启用中' : skill.status === 'disabled' ? '已停用（连续失败）' : `已归档（${skill.idleRuns} 轮没用到）`}</span>
              <span>上次：{when(skill.lastUsedAt)}</span>
              {skill.lastError && <code title={skill.lastError}>最近一次失败</code>}
            </div>
            {skill.recent.length > 0 && (
              <div className="mem-meta">
                {skill.recent.map((call) => (
                  <span key={call.at} className={call.ok ? '' : 'skill-fail'}>
                    {new Date(call.at).toLocaleTimeString('zh-CN', { hour12: false })} {call.ok ? '成功' : '失败'}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}

        {broken.map((item) => (
          <div className="mem-group" key={item.dir}>
            <div className="mem-head"><strong>{item.dir}</strong><span className="api-models on">读不出来</span></div>
            <p className="mem-hint">{item.error}。修好 SKILL.md 或删掉这个目录，它才会重新出现。</p>
          </div>
        ))}

        <button className="api-add" onClick={() => void load()} disabled={busy}>
          <Refresh size={14} />{busy ? '读取中…' : '刷新'}
        </button>
      </div>
    </>
  )
}

/**
 * 连接器（MCP）：配置文件里写了什么、每个服务器能不能起来、为什么起不来。
 *
 * 以前这块只有一行 console.warn —— 配置写错一个字母，界面上看不出任何异常，
 * 只是「工具好像少了」。这里把探测结果摆出来。
 */
type McpServerInfo = { name: string; command: string }
type McpProbeResult = { name: string; command: string; ok: boolean; tools: number; ms: number; error?: string }

/**
 * 常用 MCP 连接器：一键写进配置，不用手改 JSON。
 *
 * 不做「全部默认装上」—— 每个 MCP 服务器都要起子进程、npx 首次还要拉包，
 * 全装会让启动慢一倍。让用户按需点。
 */
const MCP_CATALOG = [
  {
    name: 'filesystem',
    label: '文件系统',
    desc: '在工作区内读、写、列目录（官方 server-filesystem）',
    command: 'npx',
    args: (dir: string) => ['-y', '@modelcontextprotocol/server-filesystem', dir],
    needsDir: true,
  },
  {
    name: 'memory',
    label: '长期记忆',
    desc: '跨会话记住实体与关系（官方 server-memory）',
    command: 'npx',
    args: () => ['-y', '@modelcontextprotocol/server-memory'],
  },
  {
    name: 'sequential-thinking',
    label: '结构化思考',
    desc: '把复杂问题拆成可回退的思考步骤（官方 server-sequential-thinking）',
    command: 'npx',
    args: () => ['-y', '@modelcontextprotocol/server-sequential-thinking'],
  },
  {
    name: 'puppeteer',
    label: '浏览器自动化',
    desc: '开真实浏览器点页面、截图、抓数据（官方 server-puppeteer，首次会下载 Chromium）',
    command: 'npx',
    args: () => ['-y', '@modelcontextprotocol/server-puppeteer'],
  },
]

function ConnectorsPane({ workspace }: { workspace: Workspace }) {
  const [servers, setServers] = useState<McpServerInfo[]>([])
  const [configPath, setConfigPath] = useState('')
  const [results, setResults] = useState<McpProbeResult[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  const load = () => {
    void fetch('/api/mcp')
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { servers?: McpServerInfo[]; configPath?: string }) => {
        setServers(data.servers ?? [])
        setConfigPath(data.configPath ?? '')
      })
      .catch(() => setNotice('读不到连接器配置'))
  }

  useEffect(load, [])

  const probe = () => {
    setBusy(true)
    setNotice('正在逐个启动，npx 首次拉包可能要几十秒…')
    void fetch('/api/mcp/probe', { method: 'POST' })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { results?: McpProbeResult[] }) => {
        setResults(data.results ?? [])
        setNotice('')
      })
      .catch(() => setNotice('检测失败：服务端没有响应'))
      .finally(() => setBusy(false))
  }

  const install = (entry: typeof MCP_CATALOG[number]) => {
    setBusy(true)
    setNotice(`正在安装 ${entry.label}…首次可能要拉包，几十秒`)
    void fetch('/api/mcp/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: entry.name,
        command: entry.command,
        args: entry.args(workspace.directory),
      }),
    })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { tools?: number }) => {
        setNotice(`${entry.label} 已装上，暴露 ${data.tools ?? 0} 个工具`)
        load()
      })
      .catch(() => setNotice(`${entry.label} 装不上：检查网络，或换个网络再试`))
      .finally(() => setBusy(false))
  }

  const reload = () => {
    setBusy(true)
    void fetch('/api/mcp/reload', { method: 'POST' })
      .then(() => {
        setNotice('已重新加载 —— 新工具从下一条消息开始可用')
        load()
      })
      .catch(() => setNotice('重新加载失败'))
      .finally(() => setBusy(false))
  }

  return (
    <>
      <header>
        <h3>连接器</h3>
        <p>MCP 服务器。工具在服务启动时加载一次；改完配置点「重新加载」即可，不用重启。</p>
      </header>

      <div className="mcp-catalog">
        <h4>可以装的</h4>
        <div className="mcp-catalog-list">
          {MCP_CATALOG.map((entry) => {
            const installed = servers.some((server) => server.name === entry.name)
            const blocked = entry.needsDir && !workspace.directory
            return (
              <div className="mcp-card" key={entry.name}>
                <div className="mcp-card-main">
                  <strong>{entry.label}</strong>
                  <p>{entry.desc}</p>
                </div>
                <button
                  className={installed ? '' : 'primary'}
                  disabled={busy || installed || blocked}
                  title={blocked ? '先给工作区选一个目录' : undefined}
                  onClick={() => install(entry)}
                >
                  {installed ? '已安装' : '安装'}
                </button>
              </div>
            )
          })}
        </div>
      </div>

      {!servers.length && (
        <p className="mcp-empty">
          还没有配置。点上面的「安装」，或在 <code>{configPath || '.data/mcp.json'}</code> 里手写 mcpServers。
        </p>
      )}

      {servers.length > 0 && (
        <div className="mcp-list">
          {servers.map((server) => {
            const hit = results?.find((item) => item.name === server.name)
            return (
              <div className="mcp-row" key={server.name}>
                <div className="mcp-main">
                  <span className="mcp-name">{server.name}</span>
                  <code className="mcp-cmd">{server.command}</code>
                </div>
                <span className={`mcp-state ${hit ? (hit.ok ? 'ok' : 'bad') : ''}`}>
                  {hit
                    ? (hit.ok ? `${hit.tools} 个工具 · ${hit.ms}ms` : (hit.error ?? '起不来'))
                    : '未检测'}
                </span>
              </div>
            )
          })}
        </div>
      )}

      <div className="mcp-actions">
        <button className="primary" onClick={probe} disabled={busy}>{busy ? '处理中…' : '检测'}</button>
        <button onClick={reload} disabled={busy}>重新加载</button>
        <button onClick={load} disabled={busy}>刷新列表</button>
      </div>
      {notice && <p className="settings-notice">{notice}</p>}
    </>
  )
}

function ApiPane({ providers, error, onRefresh }: { providers: Provider[]; error: string | null; onRefresh: () => Promise<void> }) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<Provider | null>(null)
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  const addProvider = () => {
    const item: Provider = { id: `api-${Date.now().toString(36)}`, name: '', url: '', keyEnv: '', models: [], defaultModel: '' }
    setDraft(item)
    setEditing(item.id)
    setSecret('')
    setNotice('')
  }

  const save = async () => {
    if (!draft || !draft.name.trim() || !draft.url.trim()) return
    setBusy(true)
    setNotice('')
    try {
      await api.saveProvider(draft.id, {
        name: draft.name,
        baseUrl: draft.url,
        models: draft.models,
        defaultModel: draft.defaultModel,
      })
      /* 密钥留空表示不改；填了就顺带写入 */
      if (secret.trim()) await api.saveSecret(draft.id, secret.trim())
      await onRefresh()
      setSecret('')
      setDraft(null)
      setEditing(null)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const clearKey = async (id: string) => {
    setBusy(true)
    try {
      await api.clearSecret(id)
      await onRefresh()
      setNotice('已清除密钥')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const test = async (id: string) => {
    setBusy(true)
    setNotice('正在连接…')
    try {
      const result = await api.testProvider(id)
      setNotice(`${result.message} · ${result.latencyMs}ms`)
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    setBusy(true)
    try {
      await api.deleteProvider(id)
      await onRefresh()
      setDraft(null)
      setEditing(null)
      setNotice('已删除')
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const statusOf = (provider: Provider) => {
    if (provider.keySource === 'env') return '已配置 · 来自环境变量'
    if (provider.keyConfigured) return `已配置${provider.keyHint ? ` · ${provider.keyHint}` : ''}`
    return '未配置密钥'
  }

  return (
    <>
      <header><h3>API 与模型</h3><p>地址与密钥都存在本地服务里，界面只读状态；密钥不会回传，也不写进浏览器存储。</p></header>

      {error && <p className="api-warn">连不上本地服务：{error}。先运行 <code>npm run dev:server</code>。</p>}

      <div className="api-list">
        {providers.map((provider) => (
          <div className={editing === provider.id ? 'api-card on' : 'api-card'} key={provider.id}>
            <div className="api-head">
              <strong>{provider.name || '未命名 API'}</strong>
              <span className={provider.keyConfigured ? 'api-models on' : 'api-models'}>{statusOf(provider)}</span>
              <button className="icon-btn" title="编辑" onClick={() => { setDraft({ ...provider }); setEditing(provider.id); setSecret(''); setNotice('') }}><Pencil size={13} /></button>
            </div>
            <div className="api-meta">
              <span>{provider.url || '未填地址'}</span>
              {provider.keyEnv && <code>{provider.keyEnv}</code>}
            </div>
            <div className="api-chips">
              {provider.models.map((model) => <span key={model}>{model}</span>)}
            </div>
          </div>
        ))}
        <button className="api-add" onClick={addProvider}><Plus size={14} />添加 API</button>
      </div>

      {draft && editing && (
        <div className="api-form">
          <div className="detail-head"><h4>编辑 API</h4></div>
          <div className="field"><span>名称</span>
            <input value={draft.name} placeholder="例如：DeepSeek"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></div>
          <div className="field"><span>地址</span>
            <input value={draft.url} placeholder="https://api.example.com/v1"
              onChange={(event) => setDraft({ ...draft, url: event.target.value })} /></div>
          <div className="field"><span>密钥</span>
            <input type="password" value={secret}
              placeholder={providers.find((item) => item.id === draft.id)?.keyConfigured ? '已配置，留空则不修改' : 'sk-…'}
              onChange={(event) => setSecret(event.target.value)} /></div>
          <div className="field"><span>模型（逗号分隔）</span>
            <input value={draft.models.join(', ')} placeholder="model-a, model-b"
              onChange={(event) => {
                const models = event.target.value.split(',').map((item) => item.trim()).filter(Boolean)
                setDraft({ ...draft, models, defaultModel: models.includes(draft.defaultModel) ? draft.defaultModel : (models[0] ?? '') })
              }} /></div>
          <div className="field"><span>默认模型</span>
            <select value={draft.defaultModel} onChange={(event) => setDraft({ ...draft, defaultModel: event.target.value })}>
              {draft.models.map((model) => <option key={model} value={model}>{model}</option>)}
            </select></div>
          <div className="inline-actions">
            <button onClick={() => { setDraft(null); setEditing(null); setSecret(''); setNotice('') }}>取消</button>
            <button className="primary" disabled={busy || !draft.name.trim() || !draft.url.trim()} onClick={() => void save()}>
              <Check size={13} />{busy ? '保存中…' : '保存'}
            </button>
            {providers.some((item) => item.id === draft.id) && (
              <button disabled={busy} onClick={() => void test(draft.id)}><Refresh size={13} />测试连接</button>
            )}
            {providers.some((item) => item.id === draft.id && item.keyConfigured) && (
              <button className="danger" disabled={busy} onClick={() => void clearKey(draft.id)}><Trash size={13} />清除密钥</button>
            )}
            {providers.some((item) => item.id === draft.id) && (
              <button className="danger" disabled={busy} onClick={() => void remove(draft.id)}><Trash size={13} />删除</button>
            )}
          </div>
          {notice && <p className="api-warn">{notice}</p>}
        </div>
      )}
    </>
  )
}

function UpdatePane() {
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState('')
  const check = () => {
    setChecking(true)
    setResult('')
    window.setTimeout(() => {
      setChecking(false)
      setResult('已是最新版本：0.1.0（本地预览版没有更新源）')
    }, 900)
  }

  return (
    <>
      <header><h3>更新</h3><p>从本机更新源检查新版本，下载完成后重启安装。</p></header>
      <div className="kv">
        <div className="kv-row"><span>当前版本</span><strong>0.1.0</strong></div>
        <div className="kv-row"><span>更新源</span><strong>http://127.0.0.1:4319/latest</strong></div>
      </div>
      <div className="inline-actions">
        <button onClick={check} disabled={checking}>
          <Refresh size={13} />{checking ? '检查中…' : '检查更新'}
        </button>
      </div>
      <p style={{ marginTop: 14, color: 'var(--muted-2)', fontSize: 11.5 }}>
        {result || '尚未检查。更新仅在本地进行，不上传任何数据。'}
      </p>
    </>
  )
}

function AboutPane() {
  const [doc, setDoc] = useState<'readme' | 'license' | null>(null)
  const rows = [
    ['Sagent', '0.1.0（UI 壳子）'],
    ['运行环境', '浏览器预览'],
    ['界面依赖', 'React 19'],
    ['图标', '内置 SVG'],
  ]
  return (
    <>
      <header><h3>关于</h3><p>本地优先的多角色 Agent 工作台。</p></header>
      <div className="kv">
        {rows.map(([key, value]) => (
          <div className="kv-row" key={key}><span>{key}</span><strong>{value}</strong></div>
        ))}
      </div>
      <div className="inline-actions">
        <button onClick={() => setDoc(doc === 'readme' ? null : 'readme')}><Users size={13} />项目说明</button>
        <button onClick={() => setDoc(doc === 'license' ? null : 'license')}><Cpu size={13} />开源许可</button>
      </div>
      {doc && (
        <div className="about-doc">
          {doc === 'readme'
            ? '界面先行：先把屏幕与交互定下来，再往里面填实现。当前是本地预览，没有后端与模型调用；对话、会议室、工作流的运行都是演示脚本。'
            : '本项目使用 React 19（MIT）、Vite（MIT）与内置 SVG 图标；assistant-ui 相关依赖已在重构中移除。'}
        </div>
      )}
    </>
  )
}
