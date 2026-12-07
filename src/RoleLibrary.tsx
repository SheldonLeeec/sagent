import { useState } from 'react'
import { Chevron, Folder, Plus } from './icons'
import { RoleAvatar } from './RoleAvatar'
import { groupOfRole } from './data'
import type { Role, RoleGroup } from './data'

/** 文件夹式角色库：分组可嵌套、可折叠，点一行即选中。 */
export function RoleLibraryDialog({ roles, groups, activeId, onPick, onClose, onManage }: {
  roles: Role[]
  groups: RoleGroup[]
  activeId: string
  onPick: (roleId: string) => void
  onClose: () => void
  onManage: () => void
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())

  const childrenOf = (parentId: string | null) => groups.filter((group) => group.parentId === parentId)
  const groupOf = (role: Role) => groups.find((group) => group.id === (role.groupId ?? groupOfRole[role.id] ?? ''))?.id ?? 'ungrouped'
  const rolesIn = (groupId: string) => roles.filter((role) => groupOf(role) === groupId)
  const loose = roles.filter((role) => !groups.some((group) => group.id === groupOf(role)))

  const toggle = (id: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  // 角标数的是角色数量（含所有子分组），不是分组数量
  const total = (groupId: string): number =>
    rolesIn(groupId).length + childrenOf(groupId).reduce((sum, child) => sum + total(child.id), 0)

  const renderGroup = (group: RoleGroup, depth: number): React.ReactNode => {
    const open = !collapsed.has(group.id)
    const kids = childrenOf(group.id)
    const list = rolesIn(group.id)
    return (
      <div key={group.id} className="lib-group">
        <div className="lib-row" style={{ paddingInlineStart: 6 + depth * 14 }}>
          <button className="lib-toggle" aria-expanded={open} onClick={() => toggle(group.id)}>
            <Chevron size={11} className="chev" />
          </button>
          <Folder size={13} className="lib-folder" />
          <span className="lib-name">{group.name}</span>
          <span className="lib-count">{total(group.id)}</span>
        </div>
        {open && (
          <div className="lib-children">
            {kids.map((child) => renderGroup(child, depth + 1))}
            {list.map((role) => (
              <button key={role.id} className={role.id === activeId ? 'lib-role on' : 'lib-role'}
                style={{ paddingInlineStart: 28 + depth * 14 }} onClick={() => onPick(role.id)}>
                <RoleAvatar value={role.avatar} name={role.name} size={18} />
                <span className="lib-role-name">{role.name}</span>
                <small>{role.model}</small>
                {role.id === activeId && <em>当前</em>}
              </button>
            ))}
            {!kids.length && !list.length && <p className="lib-empty" style={{ paddingInlineStart: 32 + depth * 14 }}>空分组</p>}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal role-lib" onClick={(event) => event.stopPropagation()}>
        <header>
          <h2>角色库</h2>
          <button className="icon-btn" onClick={onManage} title="管理角色库"><Plus size={15} /></button>
          <button className="icon-btn" onClick={onClose} title="关闭">×</button>
        </header>
        <div className="lib-scroll">
          {childrenOf(null).map((group) => renderGroup(group, 0))}
          {!!loose.length && (
            <div className="lib-group">
              <div className="lib-row" style={{ paddingInlineStart: 6 }}>
                <span className="lib-toggle" />
                <Folder size={13} className="lib-folder" />
                <span className="lib-name">未分组</span>
                <span className="lib-count">{loose.length}</span>
              </div>
              {loose.map((role) => (
                <button key={role.id} className={role.id === activeId ? 'lib-role on' : 'lib-role'}
                  style={{ paddingInlineStart: 28 }} onClick={() => onPick(role.id)}>
                  <RoleAvatar value={role.avatar} name={role.name} size={18} />
                  <span className="lib-role-name">{role.name}</span>
                  <small>{role.model}</small>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
