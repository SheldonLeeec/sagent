import { useState } from 'react'
import { Chevron, Cpu, Folder, Link, Plus, Puzzle, Scissors, Send, Shield, Stop, Chat, Flow, Graduation, Users } from './icons'
import { ContextMenu } from './ContextMenu'
import type { MenuItem } from './ContextMenu'
import { roles as seedRoles, workspaceById } from './data'
import type { Mode } from './data'

type Props = {
  mode: Mode
  workspaceId: string
  roleId: string
  draft: string
  running: boolean
  onChangeDraft: (value: string) => void
  onChangeRole: (roleId: string) => void
  onChangeMode: (mode: Mode) => void
  onSend: (text: string) => void
}

const hints: Record<Mode, string> = {
  chat: '发送消息或描述任务…',
  meeting: '把要讨论的问题交给主持人…',
  flow: '描述工作流的目标与交付要求…',
}

export function Composer({ mode, workspaceId, roleId, draft, running, onChangeDraft, onChangeRole, onChangeMode, onSend }: Props) {
  const [roleOpen, setRoleOpen] = useState(false)
  const [plus, setPlus] = useState<{ x: number; y: number } | null>(null)
  const [folded, setFolded] = useState(false)
  const [fullAccess, setFullAccess] = useState(true)
  const workspace = workspaceById(workspaceId)
  const role = seedRoles.find((item) => item.id === roleId) ?? seedRoles[0]

  return (
    <div className={folded ? 'composer folded' : 'composer'}>
      {mode === 'meeting' && (
        <button className="composer-fold" onClick={() => setFolded((value) => !value)}
          title={folded ? '展开输入区' : '收起输入区'}>
          <Chevron size={13} className="fold-chev" />
          <span>{folded ? '展开输入' : '收起输入'}</span>
        </button>
      )}
      <div className="composer-card" hidden={folded}>
        <textarea rows={2} placeholder={hints[mode]} value={draft}
          onChange={(event) => onChangeDraft(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); onSend(draft) }
          }} />
        <div className="composer-bar">
          <button className="icon-btn" title="添加内容" onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setPlus({ x: rect.left, y: Math.max(12, rect.top - 300) })
          }}><Plus size={15} /></button>
          <button className="chip" title={workspace.directory}><Folder size={12} />{workspace.name}</button>
          <button className={fullAccess ? 'chip on' : 'chip'} onClick={() => setFullAccess((value) => !value)}>
            <Shield size={12} />完全访问
          </button>
          <span className="spacer" />
          <div style={{ position: 'relative' }}>
            <button className="chip" onClick={() => setRoleOpen((open) => !open)}>
              <Cpu size={12} />{role.name} · {role.model}
            </button>
            {roleOpen && (
              <div className="popover" style={{ top: 'auto', bottom: 'calc(100% + 6px)', width: 232 }}>
                {seedRoles.map((item) => (
                  <button key={item.id} onClick={() => { onChangeRole(item.id); setRoleOpen(false) }}
                    style={{ color: item.id === roleId ? 'var(--accent)' : undefined }}>
                    <span>{item.name}</span>
                    <small style={{ marginInlineStart: 'auto', color: 'var(--muted-2)' }}>{item.model}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button className={running ? 'send stop' : 'send'} title={running ? '停止' : '发送'}
            disabled={!draft.trim() && !running} onClick={() => onSend(draft)}>
            {running ? <Stop size={14} /> : <Send size={15} />}
          </button>
        </div>
      </div>
      <p className="composer-foot" hidden={folded}>Ctrl + Enter 发送 · 记录与凭据保存在本机</p>
      {plus && (
        <ContextMenu x={plus.x} y={plus.y} items={plusItems(onChangeMode)} onClose={() => setPlus(null)} />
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
