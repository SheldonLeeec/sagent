import { useState } from 'react'
import { ArrowLeft, Check, Chevron, Cpu, Folder, More, Pencil, Plus, Refresh, Shield, Trash, Users, Wand } from './icons'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import { roles } from './data'

type Section = 'account' | 'roles' | 'update' | 'about'
const navItems: { id: Section; label: string }[] = [
  { id: 'account', label: '账户与工作区' },
  { id: 'roles', label: '角色与 API' },
  { id: 'update', label: '更新' },
  { id: 'about', label: '关于' },
]

export function SettingsView({ onClose }: { onClose: () => void }) {
  const [section, setSection] = useState<Section>('account')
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
        {section === 'account' && <AccountPane onEditRoles={() => setSection('roles')} />}
        {section === 'roles' && <RolesPane />}
        {section === 'update' && <UpdatePane />}
        {section === 'about' && <AboutPane />}
      </div>
    </div>
  )
}

function AccountPane({ onEditRoles }: { onEditRoles: () => void }) {
  return (
    <>
      <header><h3>账户与工作区</h3><p>当前角色决定谁在回答你，工作区决定它能碰哪些文件。</p></header>
      <div className="profile-card">
        <span className="avatar">实</span>
        <div>
          <strong>实现工程师</strong>
          <span>研发 · deepseek-chat</span>
        </div>
        <button onClick={onEditRoles}>编辑角色</button>
      </div>
      <div className="kv">
        <div className="kv-row"><span>工作区</span><strong>sagent</strong></div>
        <div className="kv-row"><span>目录</span><strong>D:\Apps\sagent</strong></div>
        <div className="kv-row"><span>本机数据</span><strong>%APPDATA%\Sagent</strong></div>
      </div>
      <div className="inline-actions">
        <button><Folder size={13} />打开文件夹</button>
        <button><Shield size={13} />完全访问</button>
      </div>
    </>
  )
}

/* ---------------- 角色库：分组树 + 角色 ---------------- */

type Group = { id: string; name: string; parentId: string | null }
type Member = { id: string; name: string; description: string; useCases: string; groupId: string; model: string }

const seedGroups: Group[] = [
  { id: 'g-dev', name: '研发', parentId: null },
  { id: 'g-arch', name: '架构', parentId: 'g-dev' },
  { id: 'g-build', name: '工程', parentId: 'g-dev' },
  { id: 'g-quality', name: '质量', parentId: 'g-dev' },
  { id: 'g-collab', name: '协作', parentId: null },
  { id: 'g-research', name: '研究', parentId: null },
  { id: 'g-writing', name: '写作', parentId: null },
]

const groupOfRole: Record<string, string> = {
  host: 'g-collab',
  architect: 'g-arch',
  implementer: 'g-build',
  reviewer: 'g-quality',
  analyst: 'g-research',
  writer: 'g-writing',
}

const seedMembers: Member[] = roles.map((role) => ({
  id: role.id,
  name: role.name,
  description: role.description,
  useCases: '',
  groupId: groupOfRole[role.id] ?? 'g-dev',
  model: role.model,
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

function RolesPane() {
  const [groups, setGroups] = useState<Group[]>(seedGroups)
  const [members, setMembers] = useState<Member[]>(seedMembers)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null)
  const [selectedMember, setSelectedMember] = useState<string | null>('implementer')
  const [draft, setDraft] = useState<Member | null>(null)
  const [creating, setCreating] = useState<{ parentId: string | null; name: string } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const [polishing, setPolishing] = useState(false)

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
    if (hasChildren || hasMembers) { window.alert('分组里还有内容，先移走再删除。'); return }
    setGroups((current) => current.filter((group) => group.id !== id))
    if (selectedGroup === id) setSelectedGroup(null)
  }

  const startRole = (groupId: string) => {
    setSelectedGroup(groupId)
    setDraft({ id: nextId('r'), name: '', description: '', useCases: '', groupId, model: 'deepseek-chat' })
  }

  const saveRole = () => {
    if (!draft || !draft.name.trim()) return
    setMembers((current) => current.some((member) => member.id === draft.id)
      ? current.map((member) => member.id === draft.id ? draft : member)
      : [...current, draft])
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
                  <span className="leaf-dot" />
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

      <div className="roles-layout">
        <div className="roles-tree">
          <div className="roles-tree-head">
            <span>角色库</span>
            <button className="icon-btn" title="新建分组" onClick={() => addGroup(null)}><Plus size={14} /></button>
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
              <div className="field"><span>模型</span>
                <input value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} /></div>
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

function UpdatePane() {
  return (
    <>
      <header><h3>更新</h3><p>从本机更新源检查新版本，下载完成后重启安装。</p></header>
      <div className="kv">
        <div className="kv-row"><span>当前版本</span><strong>0.1.0</strong></div>
        <div className="kv-row"><span>更新源</span><strong>http://127.0.0.1:4319/latest</strong></div>
      </div>
      <div className="inline-actions">
        <button><Refresh size={13} />检查更新</button>
      </div>
      <p style={{ marginTop: 14, color: 'var(--muted-2)', fontSize: 11.5 }}>尚未检查。更新仅在本地进行，不上传任何数据。</p>
    </>
  )
}

function AboutPane() {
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
        <button><Users size={13} />项目说明</button>
        <button><Cpu size={13} />开源许可</button>
      </div>
    </>
  )
}
