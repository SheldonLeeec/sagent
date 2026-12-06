import { useState } from 'react'
import { Bell, Brain, Check, Comment, Crown, Gift, LogOut, Refresh, Settings, SwitchUser, Trash, Trend } from './icons'
import { RoleAvatar } from './RoleAvatar'

export type Account = {
  id: string
  name: string
  email: string
  avatar: string
  plan: string
  credits: number
  since: string
}

export const seedAccounts: Account[] = [
  {
    id: 'acc-sheldon', name: 'Sheldon', email: 'sheldon@sagent.local', avatar: '🦉',
    plan: '高级版', credits: 6568.84, since: '2025-09-01',
  },
  {
    id: 'acc-guest', name: '访客', email: 'guest@sagent.local', avatar: '🐼',
    plan: '免费版', credits: 200, since: '2026-11-20',
  },
]

export const AVATARS = ['🦉', '🐼', '🦊', '🐱', '🐧', '🌙', '🧭', '⚙️', '🎨', '☕']

const ACCOUNTS_KEY = 'sagent-accounts'
const ACTIVE_KEY = 'sagent-account'

export function loadAccounts(): Account[] {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY)
    if (!raw) return seedAccounts
    const list = JSON.parse(raw) as Account[]
    return Array.isArray(list) && list.length ? list : seedAccounts
  } catch {
    return seedAccounts
  }
}

export function loadActiveAccount(accounts: Account[]): string | null {
  try {
    const id = localStorage.getItem(ACTIVE_KEY)
    return accounts.some((account) => account.id === id) ? id : accounts[0]?.id ?? null
  } catch {
    return accounts[0]?.id ?? null
  }
}

export function saveAccounts(list: Account[]) {
  try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list)) } catch { /* 隐私模式下忽略 */ }
}

export function saveActiveAccount(id: string | null) {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id)
    else localStorage.removeItem(ACTIVE_KEY)
  } catch { /* 忽略 */ }
}

const credits = (value: number) => value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** 左下角账户卡：套餐、积分、菜单、切换与退出。 */
export function AccountPanel({ account, version, onClose, onOpenSettings, onOpenAppearance, onCheckUpdate, onSwitch, onSignOut }: {
  account: Account
  version: string
  onClose: () => void
  onOpenSettings: () => void
  onOpenAppearance: () => void
  onCheckUpdate: () => void
  onSwitch: () => void
  onSignOut: () => void
}) {
  const [notice, setNotice] = useState('')
  const todo = () => setNotice('需要后端：账号、套餐与积分还没接服务')

  return (
    <div className="acc-panel" role="dialog" aria-label="账户">
      <header className="acc-head">
        <RoleAvatar value={account.avatar} name={account.name} size={38} />
        <div className="acc-ident">
          <strong>{account.name}</strong>
          <span>{account.email}</span>
        </div>
        <button className="acc-bell" title="通知" onClick={() => setNotice('通知中心还没接后端，暂时没有新消息')}><Bell size={14} /></button>
      </header>

      <div className="acc-card">
        <div className="acc-grid">
          <div>
            <span className="acc-label">套餐</span>
            <button className="acc-plan" onClick={todo}>{account.plan}<ChevronMini /></button>
          </div>
          <div>
            <span className="acc-label">积分余额</span>
            <div className="acc-credit">
              <strong>{credits(account.credits)}</strong>
              <button className="acc-refresh" title="刷新余额" onClick={() => setNotice('余额已是最新')}><Refresh size={12} /></button>
            </div>
          </div>
        </div>
        <div className="acc-actions">
          <button onClick={todo}>升级套餐</button>
          <button className="primary" onClick={todo}>购买积分</button>
        </div>
      </div>

      <div className="acc-menu">
        <button onClick={todo}><Gift size={14} /><span>邀请同事</span><small>每人 +200 积分</small></button>
        <button onClick={todo}><Trend size={14} /><span>用量与配额</span><small>本月 68%</small></button>
        <div className="acc-sep" />
        <button onClick={() => { onOpenSettings(); onClose() }}><Settings size={14} /><span>设置</span><small>Ctrl + ,</small></button>
        <button onClick={() => { onOpenAppearance(); onClose() }}><Crown size={14} /><span>外观</span><small>6 套主题</small></button>
        <button onClick={todo}><Brain size={14} /><span>记忆与进化</span></button>
        <button onClick={todo}><Comment size={14} /><span>意见反馈</span></button>
        <button onClick={() => { onCheckUpdate(); onClose() }}><Refresh size={14} /><span>检查更新</span><small>v{version}</small></button>
        <div className="acc-sep" />
        <button onClick={() => { onSwitch(); onClose() }}><SwitchUser size={14} /><span>切换账户</span></button>
        <button className="danger" onClick={() => { onSignOut(); onClose() }}><LogOut size={14} /><span>退出登录</span></button>
      </div>

      {notice && <p className="acc-notice">{notice}</p>}
    </div>
  )
}

function ChevronMini() {
  return <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="m9 6 6 6-6 6" /></svg>
}

/** 登录 / 切换账户：列出本机账户，或新建一个。没有后端，账户只存在本机。 */
export function SignInDialog({ accounts, activeId, onPick, onCreate, onRemove, onClose }: {
  accounts: Account[]
  activeId: string | null
  onPick: (id: string) => void
  onCreate: (account: Account) => void
  onRemove: (id: string) => void
  onClose: () => void
}) {
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [avatar, setAvatar] = useState(() => AVATARS[accounts.length % AVATARS.length])

  const create = () => {
    const trimmed = name.trim()
    if (!trimmed) return
    onCreate({
      id: `acc-${Date.now().toString(36)}`,
      name: trimmed,
      email: email.trim() || `${trimmed.toLowerCase().replace(/\s+/g, '')}@sagent.local`,
      avatar,
      plan: '免费版',
      credits: 200,
      since: new Date().toISOString().slice(0, 10),
    })
  }

  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal acc-modal" onClick={(event) => event.stopPropagation()}>
        <header>
          <h2>{creating ? '新建账户' : '账户'}</h2>
          <button className="icon-btn" onClick={onClose} title="关闭">×</button>
        </header>

        {creating ? (
          <div className="acc-create">
            <label className="acc-field">
              <span>头像</span>
              <div className="acc-avatar-row">
                <RoleAvatar value={avatar} name={name || '新账户'} size={34} />
                {AVATARS.map((item) => (
                  <button key={item} className={avatar === item ? 'emoji on' : 'emoji'} onClick={() => setAvatar(item)}>{item}</button>
                ))}
              </div>
            </label>
            <label className="acc-field"><span>名字</span>
              <input autoFocus value={name} placeholder="例如：Sheldon" onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="acc-field"><span>邮箱</span>
              <input value={email} placeholder="留空则自动生成" onChange={(event) => setEmail(event.target.value)} />
            </label>
            <div className="inline-actions">
              <button onClick={() => setCreating(false)}>返回</button>
              <button className="primary" disabled={!name.trim()} onClick={create}><Check size={13} />创建并登录</button>
            </div>
          </div>
        ) : (
          <div className="acc-list">
            {accounts.map((account) => (
              <div key={account.id} className={account.id === activeId ? 'acc-row on' : 'acc-row'}>
                <button className="acc-row-main" onClick={() => onPick(account.id)}>
                  <RoleAvatar value={account.avatar} name={account.name} size={30} />
                  <span className="acc-row-text">
                    <strong>{account.name}{account.id === activeId && <em>当前</em>}</strong>
                    <small>{account.email} · {account.plan}</small>
                  </span>
                  <small className="acc-row-credits">{credits(account.credits)} 积分</small>
                </button>
                {accounts.length > 1 && (
                  <button className="icon-btn acc-row-del" title="删除这个账户" onClick={() => onRemove(account.id)}><Trash size={13} /></button>
                )}
              </div>
            ))}
            <button className="acc-new" onClick={() => setCreating(true)}>＋ 新建账户</button>
            <p className="acc-hint">账户只保存在本机，退出登录不会删除数据。</p>
          </div>
        )}
      </div>
    </div>
  )
}
