import { useState } from 'react'
import { Cpu, Folder, Plus, Send, Shield, Stop } from './icons'
import { roles, workspaceById } from './data'
import type { Mode } from './data'

type Props = {
  mode: Mode
  workspaceId: string
  roleId: string
  draft: string
  running: boolean
  onChangeDraft: (value: string) => void
  onChangeRole: (roleId: string) => void
  onSend: (text: string) => void
}

const hints: Record<Mode, string> = {
  chat: '发送消息或描述任务…',
  meeting: '把要讨论的问题交给主持人…',
  flow: '描述工作流的目标与交付要求…',
}

export function Composer({ mode, workspaceId, roleId, draft, running, onChangeDraft, onChangeRole, onSend }: Props) {
  const [roleOpen, setRoleOpen] = useState(false)
  const [fullAccess, setFullAccess] = useState(true)
  const workspace = workspaceById(workspaceId)
  const role = roles.find((item) => item.id === roleId) ?? roles[0]

  return (
    <div className="composer">
      <div className="composer-card">
        <textarea rows={2} placeholder={hints[mode]} value={draft}
          onChange={(event) => onChangeDraft(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); onSend(draft) }
          }} />
        <div className="composer-bar">
          <button className="icon-btn" title="新建会话"><Plus size={15} /></button>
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
                {roles.map((item) => (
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
      <p className="composer-foot">Ctrl + Enter 发送 · 记录与凭据保存在本机</p>
    </div>
  )
}
