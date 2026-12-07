import { useState } from 'react'
import { RoleAvatar } from './RoleAvatar'
import { Chevron, Folder, Panel } from './icons'
import { groupOfRole } from './data'
import type { Role, RoleGroup } from './data'

/** 右侧角色库：与角色页同一套分组树，可折叠，组内角色可拖可点。 */
export function RolePalette({ roles, groups, onAdd, onCollapse }: {
  roles: Role[]
  groups: RoleGroup[]
  onAdd: (roleId: string) => void
  onCollapse?: () => void
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  const toggle = (id: string) => setCollapsed((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const childrenOf = (parentId: string | null) => groups.filter((group) => group.parentId === parentId)
  const rolesIn = (groupId: string) => roles.filter((role) => (role.groupId ?? groupOfRole[role.id] ?? '') === groupId)

  const renderGroup = (group: RoleGroup, depth: number): React.ReactNode => {
    const kids = childrenOf(group.id)
    const list = rolesIn(group.id)
    if (!kids.length && !list.length) return null
    const open = !collapsed.has(group.id)
    return (
      <div key={group.id}>
        <div className="palette-group-row" style={{ paddingInlineStart: 2 + depth * 12 }}>
          <button className="palette-toggle" onClick={() => toggle(group.id)} aria-expanded={open}>
            <Chevron size={11} className="chev" />
          </button>
          <button className="palette-group-name" onClick={() => toggle(group.id)}>
            <Folder size={12} />
            <span>{group.name}</span>
            <small>{kids.length + list.length}</small>
          </button>
        </div>
        {open && (
          <>
            {kids.map((child) => renderGroup(child, depth + 1))}
            {list.map((role) => (
              <div key={`${group.id}-${role.id}`} className="palette-item" draggable
                style={{ marginInlineStart: 12 + depth * 12 }}
                onDragStart={(event) => {
                  event.dataTransfer.setData('role', role.id)
                  event.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={() => onAdd(role.id)}
                title="拖到画布，或点一下直接添加">
                <RoleAvatar value={role.avatar} name={role.name} size={20} />
                <span className="palette-text"><strong>{role.name}</strong><small>{role.model}</small></span>
                <span className="palette-grip">⋮⋮</span>
              </div>
            ))}
          </>
        )}
      </div>
    )
  }

  return (
    <div className="palette">
      <div className="inspector-head">
        <h2>角色库</h2>
        <span className="palette-count">{roles.length} 个角色</span>
        {onCollapse && (
          <button className="icon-btn palette-collapse" title="收起角色库" aria-label="收起角色库" onClick={onCollapse}>
            <Panel size={14} />
          </button>
        )}
      </div>
      <div className="palette-tree">{childrenOf(null).map((group) => renderGroup(group, 0))}</div>
      <p className="palette-hint">拖到画布即为一块积木，也可以点一下添加；同一角色可放多次。</p>
    </div>
  )
}
