import { useEffect, useRef, useState } from 'react'
import { Chevron, Cpu, Folder, Link, Plus, Puzzle, Scissors, Send, Shield, Stop, Chat, Flow, Graduation, Users } from './icons'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import { RoleLibraryDialog } from './RoleLibrary'
import { RoleAvatar } from './RoleAvatar'
import type { Mode, Role, RoleGroup, Workspace } from './data'

type Props = {
  mode: Mode
  workspace: Workspace
  roleId: string
  roles: Role[]
  groups: RoleGroup[]
  usage: Record<string, number>
  draft: string
  running: boolean
  focusSignal?: number
  sendHint?: string
  onChangeDraft: (value: string) => void
  onChangeRole: (roleId: string) => void
  onRoleUsed: (roleId: string) => void
  onToggleAccess: () => void
  onManageRoles: () => void
  onStop: () => void
  onChangeMode: (mode: Mode) => void
  onSend: (text: string) => void
}

const hints: Record<Mode, string> = {
  chat: '发送消息或描述任务…',
  meeting: '把要讨论的问题交给主持人…',
  flow: '描述工作流的目标与交付要求…',
}

const COMMON = 5

export function Composer({
  mode, workspace, roleId, roles, groups, usage, draft, running, focusSignal, sendHint,
  onChangeDraft, onChangeRole, onRoleUsed, onToggleAccess, onManageRoles, onStop, onChangeMode, onSend,
}: Props) {
  const [roleOpen, setRoleOpen] = useState(false)
  const [library, setLibrary] = useState(false)
  const [plus, setPlus] = useState<{ x: number; y: number } | null>(null)
  const [folded, setFolded] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const role = roles.find((item) => item.id === roleId) ?? roles[0]

  /* 点建议、回退之后把焦点放回输入框，省一次点击 */
  useEffect(() => {
    if (focusSignal) box.current?.focus()
  }, [focusSignal])

  // 常用角色按使用次数排；当前角色不在前五时补到最前，免得选完看不见
  const common = [...roles].sort((left, right) => (usage[right.id] ?? 0) - (usage[left.id] ?? 0)).slice(0, COMMON)
  if (role && !common.some((item) => item.id === role.id)) common.unshift(role)

  const pick = (nextRoleId: string) => {
    onChangeRole(nextRoleId)
    onRoleUsed(nextRoleId)
    setRoleOpen(false)
  }

  return (
    <div className={folded ? 'composer folded' : 'composer'}>
      <button className="composer-fold" onClick={() => setFolded((value) => !value)}
        aria-expanded={!folded} title={folded ? '展开输入区' : '收起输入区'}>
        <Chevron size={13} className="fold-chev" />
        <span>{folded ? '展开输入' : '收起输入'}</span>
      </button>
      <div className="composer-card" hidden={folded}>
        <textarea rows={2} ref={box} placeholder={hints[mode]} value={draft}
          onChange={(event) => onChangeDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSend(draft) }
          }} />
        <div className="composer-bar">
          <button className="icon-btn" title="添加内容" onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setPlus({ x: rect.left, y: Math.max(12, rect.top - 300) })
          }}><Plus size={15} /></button>
          <button className="chip" title={workspace.directory || '尚未选择目录'}><Folder size={12} />{workspace.name}</button>
          <button className={workspace.fullAccess ? 'chip on' : 'chip'} title="切换写入权限"
            onClick={onToggleAccess}>
            <Shield size={12} />{workspace.fullAccess ? '完全访问' : '只读'}
          </button>
          <span className="spacer" />
          <div className="role-picker">
            <button className="chip role-chip" aria-expanded={roleOpen} title={`${role?.name} · ${role?.model}`}
              onClick={() => setRoleOpen((open) => !open)}>
              <Cpu size={12} /><span className="role-chip-text">{role?.name} · {role?.model}</span>
            </button>
            {roleOpen && (
              <div className="popover role-popover" role="menu">
                <span className="popover-label">常用角色</span>
                {common.map((item) => (
                  <button key={item.id} role="menuitem" className={item.id === roleId ? 'role-option on' : 'role-option'}
                    onClick={() => pick(item.id)}>
                    <RoleAvatar value={item.avatar} name={item.name} size={18} />
                    <span className="role-option-name">{item.name}</span>
                    {item.id === roleId && <em>当前</em>}
                    <small>{item.model}</small>
                  </button>
                ))}
                <div className="popover-sep" />
                <button className="popover-more" onClick={() => { setRoleOpen(false); setLibrary(true) }}>其他角色…</button>
              </div>
            )}
          </div>
          <button className={running ? 'send stop' : 'send'}
            title={running ? '停止' : sendHint ?? '发送'}
            disabled={Boolean(sendHint) || (!running && !draft.trim())}
            onClick={() => (running ? onStop() : onSend(draft))}>
            {running ? <Stop size={14} /> : <Send size={15} />}
          </button>
        </div>
      </div>
      <p className="composer-foot" hidden={folded}>
        {sendHint ?? 'Enter 发送 · Shift + Enter 换行 · 记录与凭据保存在本机'}
      </p>
      {plus && (
        <ContextMenu x={plus.x} y={plus.y} items={plusItems(onChangeMode)} onClose={() => setPlus(null)} />
      )}
      {library && (
        <RoleLibraryDialog roles={roles} groups={groups} activeId={roleId}
          onPick={(id) => { pick(id); setLibrary(false) }}
          onClose={() => setLibrary(false)}
          onManage={() => { setLibrary(false); onManageRoles() }} />
      )}
    </div>
  )
}


function plusItems(onChangeMode: (mode: Mode) => void): MenuItem[] {
  return [
    { id: 'file', label: '添加文件', icon: <Link size={14} />, disabled: true, hint: '待接入' },
    { id: 'quote', label: '引用对话中的文件', icon: <Scissors size={14} />, disabled: true, hint: '待接入' },
    { id: 'shot', label: '截图提问', icon: <Scissors size={14} />, disabled: true, hint: '待接入' },
    { id: 'sep', label: '', separator: true },
    {
      id: 'mode', label: '模式', icon: <Flow size={14} />,
      children: [
        { id: 'm-chat', label: '对话', icon: <Chat size={14} />, onSelect: () => onChangeMode('chat') },
        { id: 'm-meeting', label: '会议室', icon: <Users size={14} />, onSelect: () => onChangeMode('meeting') },
        { id: 'm-flow', label: '工作流', icon: <Flow size={14} />, onSelect: () => onChangeMode('flow') },
      ],
    },
    { id: 'plugin', label: '插件', icon: <Puzzle size={14} />, disabled: true, hint: '待接入' },
    { id: 'expert', label: '专家', icon: <Graduation size={14} />, disabled: true, hint: '待接入' },
    { id: 'skill', label: '技能', icon: <Cpu size={14} />, disabled: true, hint: '待接入' },
  ]
}
