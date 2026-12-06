import { RoleAvatar } from './RoleAvatar'
import type { Role } from './data'

export function RolePalette({ roles, onAdd }: { roles: Role[]; onAdd: (roleId: string) => void }) {
  const categories = [...new Set(roles.map((role) => role.category))]
  return (
    <div className="palette">
      <div className="inspector-head">
        <h2>角色库</h2>
        <span className="palette-count">{roles.length} 个角色</span>
      </div>
      {categories.map((category) => (
        <div className="palette-group" key={category}>
          <span className="palette-label">{category}</span>
          {roles.filter((role) => role.category === category).map((role) => (
            <div key={role.id} className="palette-item" draggable
              onDragStart={(event) => {
                event.dataTransfer.setData('role', role.id)
                event.dataTransfer.effectAllowed = 'copy'
              }}
              onClick={() => onAdd(role.id)}
              title="拖到画布，或点一下直接添加">
              <RoleAvatar value={role.avatar} name={role.name} size={22} />
              <span className="palette-text"><strong>{role.name}</strong><small>{role.model}</small></span>
              <span className="palette-grip">⋮⋮</span>
            </div>
          ))}
        </div>
      ))}
      <p className="palette-hint">拖到左侧画布即为一块积木，也可以直接点一下添加；同一角色可以放多次。</p>
    </div>
  )
}
