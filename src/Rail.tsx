import { useState } from 'react'
import { Chevron, Chat, Folder, More, Plus, Settings, Shield, Users } from './icons'
import type { Workspace } from './data'

type Props = {
  workspaces: Workspace[]
  activeWorkspace: string
  activeConversation: string
  roleName: string
  onSelectWorkspace: (id: string) => void
  onSelectConversation: (workspaceId: string, conversationId: string) => void
  onNewConversation: () => void
  onNewWorkspace: () => void
  onOpenSettings: () => void
}

export function Rail({ workspaces, activeWorkspace, activeConversation, roleName, onSelectWorkspace, onSelectConversation, onNewConversation, onNewWorkspace, onOpenSettings }: Props) {
  const [recentLevel, setRecentLevel] = useState(0)
  const [workspaceLevel, setWorkspaceLevel] = useState(0)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<string | null>(null)

  const recent = workspaces
    .flatMap((workspace) => workspace.conversations.map((conversation) => ({ workspace, conversation })))
    .slice(0, 8)

  const toggleGroup = (id: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const groupOpen = (id: string) =>
    workspaceLevel === 2 ? false : workspaceLevel === 1 ? id === activeWorkspace : !collapsed.has(id)

  const visibleRecent = recentLevel === 0 ? recent : recentLevel === 1 ? recent.slice(0, 4) : []

  return (
    <aside className="rail">
      <div className="rail-head">
        <span className="brand-mark">S</span>
        <span className="brand-name">Sagent</span>
        <span className="brand-tag">本地</span>
      </div>

      <nav className="nav">
        <button className="nav-row" onClick={onNewConversation}><Chat size={15} />新建会话</button>
        <button className="nav-row" onClick={onNewWorkspace}><Folder size={15} />新建工作区</button>
        <button className="nav-row" onClick={onOpenSettings}><Users size={15} />角色与 API<span className="badge">6</span></button>
      </nav>

      <div className="rail-scroll">
        <div className="section">
          <div className="section-head">
            <button className="section-title" data-level={recentLevel} onClick={() => setRecentLevel((level) => (level + 1) % 3)}>
              <Chevron size={11} className="chev" />最近
            </button>
          </div>
          {visibleRecent.map(({ workspace, conversation }) => (
            <div className="row" key={conversation.id}>
              <button className={conversation.id === activeConversation ? 'leaf on' : 'leaf'}
                onClick={() => onSelectConversation(workspace.id, conversation.id)}>
                <span className="leaf-title">{conversation.title}</span>
                <span className="leaf-time">{conversation.updatedAt}</span>
              </button>
            </div>
          ))}
          {recentLevel === 2 && <p className="section-hint">已收起 · 再点「最近」展开</p>}
        </div>

        <div className="section">
          <div className="section-head">
            <button className="section-title" data-level={workspaceLevel} onClick={() => setWorkspaceLevel((level) => (level + 1) % 3)}>
              <Chevron size={11} className="chev" />工作区
            </button>
          </div>
          {workspaces.map((workspace) => {
            const open = groupOpen(workspace.id)
            return (
              <div className={workspace.id === activeWorkspace ? 'ws-group on' : 'ws-group'} key={workspace.id}>
                <div className="ws-head">
                  <button className="ws-toggle" aria-expanded={open} onClick={() => toggleGroup(workspace.id)}>
                    <Chevron size={11} className="chev" />
                    <Folder size={14} />
                    <span>{workspace.name}</span>
                  </button>
                  <button className="icon-btn row-actions" title="新建会话" onClick={onNewConversation}><Plus size={13} /></button>
                  <button className="icon-btn row-actions" data-open={menu === workspace.id}
                    onClick={() => setMenu(menu === workspace.id ? null : workspace.id)}><More size={14} /></button>
                  {menu === workspace.id && (
                    <div className="popover">
                      <button><Plus size={14} />新建会话</button>
                      <button><Folder size={14} />新建工作区</button>
                      <button><Folder size={14} />打开文件夹</button>
                      <button><Shield size={14} />完全访问</button>
                    </div>
                  )}
                </div>
                {open && (
                  <div className="ws-items">
                    {workspace.conversations.map((conversation) => (
                      <div className="row" key={conversation.id}>
                        <button className={conversation.id === activeConversation ? 'leaf sub on' : 'leaf sub'}
                          onClick={() => onSelectConversation(workspace.id, conversation.id)}>
                          <span className="leaf-title">{conversation.title}</span>
                          <span className="leaf-time">{conversation.updatedAt}</span>
                        </button>
                        <button className="icon-btn row-actions"><More size={14} /></button>
                      </div>
                    ))}
                    {!workspace.conversations.length && <p className="ws-empty">还没有会话，点上面的 ＋ 新建</p>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <div className="rail-foot">
        <button className="nav-row" onClick={onOpenSettings}><Settings size={15} />设置与更新</button>
        <button className="account" onClick={onOpenSettings}>
          <span className="avatar">{roleName.slice(0, 1)}</span>
          <span className="account-info">
            <strong>{roleName}</strong>
            <span>{workspaces.find((workspace) => workspace.id === activeWorkspace)?.name}</span>
          </span>
        </button>
      </div>
    </aside>
  )
}
