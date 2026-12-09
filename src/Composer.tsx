import { useEffect, useRef, useState } from 'react'
import { Chevron, Cpu, Folder, ImageIcon, Link, Plus, Puzzle, Scissors, Send, Shield, Stop, Chat, Flow, Graduation, Users, Wand } from './icons'
import { api } from './api'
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
  /** 深度模式：先给计划、改完自检、交付前自查 */
  deep: boolean
  onToggleDepth: () => void
  onManageRoles: () => void
  onStop: () => void
  onChangeMode: (mode: Mode) => void
  onSend: (text: string, images?: string[]) => void
}

const hints: Record<Mode, string> = {
  chat: '发送消息或描述任务…',
  meeting: '把要讨论的问题交给主持人…',
  flow: '描述工作流的目标与交付要求…',
}

const COMMON = 5

export function Composer({
  mode, workspace, roleId, roles, groups, usage, draft, running, focusSignal, sendHint,
  onChangeDraft, onChangeRole, onRoleUsed, onToggleAccess, deep, onToggleDepth, onManageRoles, onStop, onChangeMode, onSend,
}: Props) {
  const [roleOpen, setRoleOpen] = useState(false)
  const [library, setLibrary] = useState(false)
  const [plus, setPlus] = useState<{ x: number; y: number } | null>(null)
  const [folded, setFolded] = useState(false)
  const [images, setImages] = useState<{ id: string; url: string }[]>([])
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  const role = roles.find((item) => item.id === roleId) ?? roles[0]

  /* 点建议、回退之后把焦点放回输入框，省一次点击 */
  useEffect(() => {
    if (focusSignal) box.current?.focus()
  }, [focusSignal])

  // 常用角色按使用次数排；当前角色不在前五时补到最前，免得选完看不见
  const common = [...roles].sort((left, right) => (usage[right.id] ?? 0) - (usage[left.id] ?? 0)).slice(0, COMMON)
  if (role && !common.some((item) => item.id === role.id)) common.unshift(role)

  /* 贴图/选图：先上传拿到 id，预览用本地 dataUrl，发送时只传 id */
  const addImages = async (files: File[]) => {
    const pictures = files.filter((file) => file.type.startsWith('image/')).slice(0, 4)
    if (!pictures.length) return
    setUploading(true)
    try {
      for (const file of pictures) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        })
        const { id } = await api.uploadImage(dataUrl)
        setImages((current) => [...current, { id, url: dataUrl }].slice(0, 4))
      }
    } catch {
      /* 单张失败就不加，不打断输入 */
    } finally {
      setUploading(false)
    }
  }

  const submit = () => {
    if (!draft.trim() && !images.length) return
    onSend(draft, images.map((item) => item.id))
    setImages([])
  }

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
        {images.length > 0 && (
          <div className="composer-images">
            {images.map((item) => (
              <div key={item.id} className="composer-image">
                <img src={item.url} alt="" />
                <button title="移除" onClick={() => setImages((current) => current.filter((value) => value.id !== item.id))}>×</button>
              </div>
            ))}
            {uploading && <span className="composer-image-hint">上传中…</span>}
          </div>
        )}
        <textarea rows={2} ref={box} placeholder={hints[mode]} value={draft}
          onChange={(event) => onChangeDraft(event.target.value)}
          onPaste={(event) => {
            const files = [...event.clipboardData.files]
            if (files.some((file) => file.type.startsWith('image/'))) {
              event.preventDefault()
              void addImages(files)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() }
          }} />
        <div className="composer-bar">
          <button className="icon-btn" title="添加图片（也可以直接粘贴）" onClick={() => fileRef.current?.click()}>
            <ImageIcon size={15} />
          </button>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden
            onChange={(event) => {
              void addImages([...(event.target.files ?? [])])
              event.target.value = ''
            }} />
          <button className="icon-btn" title="添加内容" onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            setPlus({ x: rect.left, y: Math.max(12, rect.top - 300) })
          }}><Plus size={15} /></button>
          <button className="chip" title={workspace.directory || '尚未选择目录'}><Folder size={12} />{workspace.name}</button>
          <button className={workspace.fullAccess ? 'chip on' : 'chip'} title="切换写入权限"
            onClick={onToggleAccess}>
            <Shield size={12} />{workspace.fullAccess ? '完全访问' : '只读'}
          </button>
          <button className={deep ? 'chip on' : 'chip'} title={deep
            ? '深度：动手前给计划、改完自检、交付前自查（慢几秒）'
            : '快速：不铺垫，直接做（复杂任务容易漏验证）'}
            onClick={onToggleDepth}>
            <Wand size={12} />{deep ? '深度' : '快速'}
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
            disabled={Boolean(sendHint) || (!running && !draft.trim() && !images.length)}
            onClick={() => (running ? onStop() : submit())}>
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
