import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Chevron } from './icons'

export type MenuItem = {
  id: string
  label: string
  separator?: boolean
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  hint?: string
  /** 有子项时右侧显示箭头，悬停展开二级菜单 */
  children?: MenuItem[]
  onSelect?: () => void
}

type Props = {
  x: number
  y: number
  items: MenuItem[]
  onClose: () => void
}

export function ContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    const left = Math.min(x, window.innerWidth - rect.width - 8)
    const top = Math.min(y, window.innerHeight - rect.height - 8)
    setPos({ left: Math.max(8, left), top: Math.max(8, top) })
  }, [x, y])

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest('.ctx-menu')) onClose()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', escape)
    }
  }, [onClose])

  return (
    <div className="ctx-menu" ref={ref} style={{ left: pos.left, top: pos.top }} role="menu">
      {items.map((item) => (
        item.separator ? <div key={item.id} className="ctx-sep" /> : (
        <div key={item.id} className="ctx-slot"
          onMouseEnter={() => setOpen(item.children ? item.id : null)}>
          <button
            role="menuitem"
            className={item.danger ? 'ctx-item danger' : 'ctx-item'}
            disabled={item.disabled}
            onClick={() => {
              if (item.children) return
              item.onSelect?.()
              onClose()
            }}>
            <span className="ctx-icon">{item.icon}</span>
            <span className="ctx-label">{item.label}</span>
            {item.hint && <span className="ctx-hint">{item.hint}</span>}
            {item.children && <Chevron size={11} className="ctx-arrow" />}
          </button>
          {item.children && open === item.id && (
            <div className="ctx-menu sub" role="menu">
              {item.children.map((child) => (
                <button key={child.id} role="menuitem"
                  className={child.danger ? 'ctx-item danger' : 'ctx-item'}
                  disabled={child.disabled}
                  onClick={() => { child.onSelect?.(); onClose() }}>
                  <span className="ctx-icon">{child.icon}</span>
                  <span className="ctx-label">{child.label}</span>
                  {child.hint && <span className="ctx-hint">{child.hint}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        )
      ))}
    </div>
  )
}
