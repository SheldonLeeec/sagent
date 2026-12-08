import { useEffect, useState } from 'react'
import { Archive, ChatPlus, Chevron, Folder, Layers, ListChecks, More, Pencil, Pin, Plus, Search, Settings, Share, Trash, Users } from './icons'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import type { Workspace } from './data'
import { AccountPanel } from './Accounts'
import type { Account } from './Accounts'
import { RoleAvatar } from './RoleAvatar'

type Props = {
  workspaces: Workspace[]
  activeWorkspace: string
  activeConversation: string
  account: Account
  version: string
  onSelectConversation: (workspaceId: string, conversationId: string) => void
  onNewConversation: (workspaceId: string) => void
  onNewWorkspace: () => void
  onRenameConversation: (conversationId: string, title: string) => void
  onDeleteConversation: (conversationId: string) => void
  onPinConversation: (conversationId: string) => void
  onPinWorkspace: (workspaceId: string) => void
  onRenameWorkspace: (workspaceId: string, name: string) => void
  onDeleteWorkspace: (workspaceId: string) => void
  onMoveConversation: (conversationId: string, targetWorkspaceId: string) => void
  onOpenSettings: () => void
  onOpenAppearance: () => void
  onCheckUpdate: () => void
  onSwitchAccount: () => void
  onSignOut: () => void
}

type MenuState = { x: number; y: number; items: MenuItem[] }

const later = { disabled: true, hint: '待接入' }

export function Rail({
  workspaces, activeWorkspace, activeConversation, account, version,
  onSelectConversation, onNewConversation, onNewWorkspace, onRenameConversation, onDeleteConversation,
  onPinConversation, onPinWorkspace, onRenameWorkspace, onDeleteWorkspace, onMoveConversation, onOpenSettings,
  onOpenAppearance, onCheckUpdate, onSwitchAccount, onSignOut,
}: Props) {
  const [recentLevel, setRecentLevel] = useState(0)
  const [workspaceLevel, setWorkspaceLevel] = useState(0)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [accountOpen, setAccountOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<{ scope: 'chat' | 'ws'; id: string; value: string } | null>(null)

  useEffect(() => {
    if (!accountOpen) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest('.account-wrap')) setAccountOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [accountOpen])

  /* 新建/切换会话后把所在工作区展开，否则新会话藏在折叠的分组里 */
  useEffect(() => {
    setCollapsed((current) => {
      if (!current.has(activeWorkspace)) return current
      const next = new Set(current)
      next.delete(activeWorkspace)
      return next
    })
  }, [activeWorkspace])

  const recent = workspaces
    .flatMap((workspace) => workspace.conversations.map((conversation) => ({ workspace, conversation })))
    .sort((left, right) => Number(Boolean(right.conversation.pinned)) - Number(Boolean(left.conversation.pinned)))
    .slice(0, 8)

  const toggleGroup = (id: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const groupOpen = (id: string) =>
    workspaceLevel === 2 ? false : workspaceLevel === 1 ? id === activeWorkspace : !collapsed.has(id)

  const commitRename = () => {
    if (!renaming) return
    const value = renaming.value.trim()
    if (value) {
      if (renaming.scope === 'chat') onRenameConversation(renaming.id, value)
      else onRenameWorkspace(renaming.id, value)
    }
    setRenaming(null)
  }

  const renameField = (scope: 'chat' | 'ws', id: string, className: string) => (
    <input className={className} autoFocus value={renaming?.id === id ? renaming.value : ''}
      onClick={(event) => event.stopPropagation()}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setRenaming((current) => current ? { ...current, value: event.target.value } : current)}
      onBlur={commitRename}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commitRename()
        if (event.key === 'Escape') setRenaming(null)
      }} />
  )

  const workspaceMenu = (workspace: Workspace): MenuItem[] => [
    { id: 'pin', label: workspace.pinned ? '取消置顶' : '置顶', icon: <Pin size={14} />, onSelect: () => onPinWorkspace(workspace.id) },
    { id: 'folder', label: '打开文件夹', icon: <Folder size={14} />, disabled: true, hint: '桌面端' },
    {
      id: 'rename', label: '编辑分组', icon: <Pencil size={14} />,
      onSelect: () => setRenaming({ scope: 'ws', id: workspace.id, value: workspace.name }),
    },
    { id: 'sep', label: '', separator: true },
    { id: 'new-ws', label: '新建工作区', icon: <Plus size={14} />, onSelect: onNewWorkspace },
    { id: 'remove', label: '移除分组', icon: <Trash size={14} />, danger: true, onSelect: () => onDeleteWorkspace(workspace.id) },
  ]

  const conversationMenu = (workspace: Workspace, conversationId: string, title: string): MenuItem[] => [
    {
      id: 'pin',
      label: workspaces.flatMap((item) => item.conversations).find((chat) => chat.id === conversationId)?.pinned ? '取消置顶' : '置顶',
      icon: <Pin size={14} />,
      onSelect: () => onPinConversation(conversationId),
    },
    {
      id: 'rename',
      label: '重命名',
      icon: <Pencil size={14} />,
      onSelect: () => setRenaming({ scope: 'chat', id: conversationId, value: title }),
    },
    { id: 'share', label: '分享任务', icon: <Share size={14} />, ...later },
    {
      id: 'group',
      label: '移动到工作区',
      icon: <Layers size={14} />,
      children: workspaces.map((item) => ({
        id: `group-${item.id}`,
        label: item.name,
        icon: <Folder size={14} />,
        disabled: item.id === workspace.id,
        onSelect: () => onMoveConversation(conversationId, item.id),
      })),
    },
    { id: 'folder', label: '打开文件夹', icon: <Folder size={14} />, disabled: true, hint: '桌面端' },
    { id: 'batch', label: '批量操作', icon: <ListChecks size={14} />, ...later },
    { id: 'sep', label: '', separator: true },
    { id: 'archive', label: '归档', icon: <Archive size={14} />, ...later },
    { id: 'delete', label: '删除任务', icon: <Trash size={14} />, danger: true, onSelect: () => onDeleteConversation(conversationId) },
  ]

  const openAt = (event: React.MouseEvent, items: MenuItem[]) => {
    event.preventDefault()
    event.stopPropagation()
    setMenu({ x: event.clientX, y: event.clientY, items })
  }

  const openBeside = (element: HTMLElement, items: MenuItem[]) => {
    const rect = element.getBoundingClientRect()
    setMenu({ x: rect.right - 200, y: rect.bottom + 4, items })
  }

  const visibleRecent = recentLevel === 0 ? recent : recentLevel === 1 ? recent.slice(0, 4) : []

  const keyword = query.trim().toLowerCase()
  const searchResults = keyword
    ? workspaces
      .flatMap((workspace) => workspace.conversations.map((conversation) => ({ workspace, conversation })))
      .filter(({ conversation }) => conversation.title.toLowerCase().includes(keyword))
      .slice(0, 30)
    : []

  return (
    <aside className="rail">
      <div className="rail-head">
        <span className="brand-mark">S</span>
        <span className="brand-name">Sagent</span>
        <span className="brand-tag">本地</span>
      </div>

      <div className="rail-search">
        <Search size={13} />
        <input value={query} placeholder="搜索会话" aria-label="搜索会话"
          onChange={(event) => setQuery(event.target.value)} />
        {query && <button className="icon-btn" title="清空搜索" onClick={() => setQuery('')}>×</button>}
      </div>

      <nav className="nav">
        <button className="nav-row" onClick={() => onNewConversation(activeWorkspace)}><ChatPlus size={15} />新建会话</button>
        <button className="nav-row" onClick={onNewWorkspace}><Folder size={15} />新建工作区</button>
        <button className="nav-row" onClick={onOpenSettings}><Users size={15} />角色与 API<span className="badge">6</span></button>
      </nav>

      <div className="rail-scroll">
        {query.trim() ? (
          <div className="section">
            <div className="section-head"><span className="section-title static">搜索 · {searchResults.length}</span></div>
            {searchResults.map(({ workspace, conversation }) => (
              <div className="row" key={conversation.id}>
                <button className="leaf" onClick={() => { onSelectConversation(workspace.id, conversation.id); setQuery('') }}>
                  <span className="leaf-title">{conversation.title}</span>
                  <span className="leaf-time">{workspace.name}</span>
                </button>
              </div>
            ))}
            {!searchResults.length && <p className="section-hint">没有匹配的会话</p>}
          </div>
        ) : (
        <>
        <div className="section">
          <div className="section-head">
            <button className="section-title" data-level={recentLevel} onClick={() => setRecentLevel((level) => (level + 1) % 3)}>
              <Chevron size={11} className="chev" />最近
            </button>
          </div>
          {visibleRecent.map(({ workspace, conversation }) => (
            <div className="row" key={conversation.id}
              onContextMenu={(event) => openAt(event, conversationMenu(workspace, conversation.id, conversation.title))}>
              {renaming?.scope === 'chat' && renaming.id === conversation.id ? (
                renameField('chat', conversation.id, 'leaf-input')
              ) : (
                <button className={conversation.id === activeConversation ? 'leaf on' : 'leaf'}
                  onClick={() => onSelectConversation(workspace.id, conversation.id)}>
                  {conversation.pinned && <Pin size={11} className="pin-mark" />}
                  <span className="leaf-title">{conversation.title}</span>
                  <span className="leaf-time">{conversation.updatedAt}</span>
                </button>
              )}
              <button className="icon-btn row-actions" title="更多"
                onClick={(event) => openBeside(event.currentTarget, conversationMenu(workspace, conversation.id, conversation.title))}>
                <More size={14} />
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
                <div className="ws-head" onContextMenu={(event) => openAt(event, workspaceMenu(workspace))}>
                  {renaming?.scope === 'ws' && renaming.id === workspace.id ? (
                    <div className="ws-toggle">{renameField('ws', workspace.id, 'leaf-input')}</div>
                  ) : (
                    <button className="ws-toggle" aria-expanded={open} onClick={() => toggleGroup(workspace.id)}>
                      <Chevron size={11} className="chev" />
                      <Folder size={14} />
                      <span>{workspace.name}</span>
                      {workspace.pinned && <Pin size={11} className="pin-mark" />}
                    </button>
                  )}
                  {/* 常显：展开工作区后鼠标落在下面的会话列表上，
                     hover 已经离开这一行，按钮一淡出就找不到了。
                     样式在这里内联写死，避免被 `.row-actions` 的默认隐藏盖掉 */}
                  <button className="icon-btn row-actions" title="新建会话" aria-label="新建会话"
                    style={{ opacity: 1 }}
                    onClick={() => onNewConversation(workspace.id)}><ChatPlus size={14} /></button>
                  <button className="icon-btn row-actions" title="更多" aria-label="更多操作"
                    style={{ opacity: 1 }}
                    onClick={(event) => openBeside(event.currentTarget, workspaceMenu(workspace))}><More size={14} /></button>
                </div>
                {open && (
                  <div className="ws-items">
                    {workspace.conversations.map((conversation) => (
                      <div className="row" key={conversation.id}
                        onContextMenu={(event) => openAt(event, conversationMenu(workspace, conversation.id, conversation.title))}>
                        {renaming?.scope === 'chat' && renaming.id === conversation.id ? (
                          renameField('chat', conversation.id, 'leaf-input')
                        ) : (
                          <button className={conversation.id === activeConversation ? 'leaf sub on' : 'leaf sub'}
                            onClick={() => onSelectConversation(workspace.id, conversation.id)}>
                            {conversation.pinned && <Pin size={11} className="pin-mark" />}
                            <span className="leaf-title">{conversation.title}</span>
                            <span className="leaf-time">{conversation.updatedAt}</span>
                          </button>
                        )}
                        <button className="icon-btn row-actions" title="更多"
                          onClick={(event) => openBeside(event.currentTarget, conversationMenu(workspace, conversation.id, conversation.title))}>
                          <More size={14} />
                        </button>
                      </div>
                    ))}
                    {!workspace.conversations.length && <p className="ws-empty">还没有会话</p>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        </>
        )}
      </div>

      <div className="rail-foot">
        <button className="nav-row" onClick={onOpenSettings}><Settings size={15} />设置与更新</button>
        <div className="account-wrap">
          <button className="account" aria-expanded={accountOpen} title="账户" onClick={() => setAccountOpen((open) => !open)}>
            <RoleAvatar value={account.avatar} name={account.name} size={26} />
            <span className="account-info">
              <strong>{account.name}</strong>
              <span>{account.email}</span>
            </span>
            <Chevron size={12} className="acc-chev" />
          </button>
          {accountOpen && (
            <AccountPanel account={account} version={version}
              onClose={() => setAccountOpen(false)}
              onOpenSettings={onOpenSettings}
              onOpenAppearance={onOpenAppearance}
              onCheckUpdate={onCheckUpdate}
              onSwitch={onSwitchAccount}
              onSignOut={onSignOut} />
          )}
        </div>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </aside>
  )
}
