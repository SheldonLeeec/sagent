import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { ArrowUpRight, Check, Cpu, FolderOpen, Info, Plus, RefreshCw, Users, X } from 'lucide-react'
import { describeRole, id, request, roleCategories, structured } from './model'
import type { Provider, Role } from './model'
import type { AppInfo } from './desktop'
import { Updater } from './Updater'

type CredentialStatus = { available: boolean; saved: boolean }
type Section = 'account' | 'roles' | 'update' | 'about'

const sections: Array<{ id: Section; label: string; icon: typeof Users }> = [
  { id: 'account', label: '账户与工作区', icon: Users },
  { id: 'roles', label: '角色与 API', icon: Cpu },
  { id: 'update', label: '更新', icon: RefreshCw },
  { id: 'about', label: '关于', icon: Info },
]

export function Settings({ roles, providers, saveRoles, saveProviders, close, workspace, activeRole, initial = 'roles', onEditWorkspace }: {
  roles: Role[]; providers: Provider[]
  saveRoles: (roles: Role[]) => void; saveProviders: (providers: Provider[]) => void
  close: () => void; workspace: { name: string; directory: string }; activeRole: Role
  initial?: Section; onEditWorkspace: () => void
}) {
  const [section, setSection] = useState<Section>(initial)
  // 从账户页点「编辑角色」时，表单要落在当前会话正在用的角色上，而不是第一个内置角色。
  const [role, setRole] = useState(() => roles.find((item) => item.id === activeRole.id) ?? roles[0])
  const [provider, setProvider] = useState(providers[0])
  const [status, setStatus] = useState('')
  const [filling, setFilling] = useState(false)
  const [saving, setSaving] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [credential, setCredential] = useState<CredentialStatus>({ available: Boolean(window.sagentDesktop), saved: false })
  const [credentialCheck, setCredentialCheck] = useState(0)
  const [roleCategory, setRoleCategory] = useState('全部')
  const [drafting, setDrafting] = useState(false)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const groupedRoles = roleCategories.map((category) => ({ category, roles: roles.filter((item) => (item.category || '自定义') === category) })).filter((group) => group.roles.length)
  const { id: providerId, url: providerAddress } = provider
  useEffect(() => {
    window.sagentDesktop?.appInfo().then(setInfo).catch(() => {})
  }, [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])
  useEffect(() => {
    const controller = new AbortController()
    let validAddress = false
    try {
      const parsed = new URL(providerAddress)
      validAddress = ['http:', 'https:'].includes(parsed.protocol)
    } catch { /* a provider may still be edited */ }
    request<CredentialStatus>('credentials/status', {}, controller.signal).then(async (capability) => {
      const current = validAddress && capability.available
        ? await request<CredentialStatus>('credentials/status', { provider: { id: providerId, url: providerAddress } }, controller.signal)
        : { ...capability, saved: false }
      if (!controller.signal.aborted) setCredential(current)
    }).catch(() => {
      if (!controller.signal.aborted) setCredential((current) => ({ ...current, saved: false }))
    })
    return () => controller.abort()
  }, [providerId, providerAddress, credentialCheck])
  const updateRole = (patch: Partial<Role>) => setRole((current) => ({ ...current, ...patch }))
  const updateProvider = (patch: Partial<Provider>) => setProvider((current) => ({ ...current, ...patch }))
  const saveRole = () => {
    if (!role.name.trim() || !role.provider) { setStatus('请填写角色名称并选择 API'); return false }
    if (!role.description.trim()) { setStatus('请填写人物描述'); return false }
    saveRoles(roles.some((item) => item.id === role.id) ? roles.map((item) => item.id === role.id ? role : item) : [...roles, role])
    setStatus('角色已保存')
    return true
  }
  const editProvider = (next: Provider) => {
    setApiKey('')
    setCredential((current) => ({ ...current, saved: false }))
    setProvider(next)
  }
  const changeCredential = async (remove = false) => {
    const next = { ...provider, url: provider.url.trim() }
    if (!remove && (!next.name.trim() || !next.url || !next.model.trim())) {
      setStatus('请填写 API 名称、地址和默认模型')
      return
    }
    setSaving(true)
    try {
      if (remove || apiKey.trim()) {
        const endpoint = remove ? 'credentials/remove' : 'credentials/save'
        setCredential(await request<CredentialStatus>(endpoint, { provider: { id: next.id, url: next.url }, ...(remove ? {} : { key: apiKey }) }))
        setApiKey('')
        setCredentialCheck((revision) => revision + 1)
      }
      if (!remove) {
        saveProviders(providers.some((item) => item.id === next.id) ? providers.map((item) => item.id === next.id ? next : item) : [...providers, next])
      }
      setStatus(remove ? '已移除桌面保存的 API Key' : apiKey.trim() ? 'API 与 Key 已保存' : 'API 已保存')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }
  const fill = async () => {
    setFilling(true)
    setStatus('')
    try {
      const connection = providers.find((item) => item.id === role.provider)
      const reply = await request<{ text: string }>('complete', {
        provider: connection,
        model: role.model,
        messages: [
          { role: 'system', content: '根据角色名称和适用场景，写一段 60 到 120 字的人物描述，既说明性格与表达方式，也说明能做什么、擅长什么，保持用户已有设定。只输出含 description 一个非空字符串的 JSON 对象。' },
          { role: 'user', content: describeRole(role) },
        ],
      })
      const value = structured(reply.text)
      if (!value || typeof value !== 'object' || !('description' in value) || typeof value.description !== 'string' || !value.description.trim()) {
        throw new Error('模型没有返回有效的人物描述')
      }
      setRole((current) => ({ ...current, description: value.description as string }))
      setStatus('已补全，请检查后保存')
    } catch (error) {
      setStatus(String(error))
    } finally {
      setFilling(false)
    }
  }
  const openFolder = () => {
    if (!workspace.directory || !window.sagentDesktop) return
    void window.sagentDesktop.openDirectory(workspace.directory).catch((error: Error) => setStatus(error.message))
  }
  return (
    <div className="settings-view" role="dialog" aria-modal="true" aria-label="设置">
      <aside className="settings-nav">
        <div className="settings-nav-head">
          <h2>设置</h2>
          <button className="icon-btn" aria-label="关闭设置" onClick={close}><X size={16} /></button>
        </div>
        <nav>
          {sections.map(({ id: key, label, icon: Icon }) => (
            <button key={key} className={clsx('nav-row', section === key && 'on')} onClick={() => { setSection(key); setStatus('') }}>
              <Icon size={15} />{label}
            </button>
          ))}
        </nav>
        <div className="settings-nav-foot">
          <span>Sagent</span>
          <span>{info?.version || '—'}</span>
        </div>
      </aside>

      <div className="settings-body">
        {section === 'account' && (
          <section className="settings-pane" aria-label="账户与工作区">
            <header><h3>账户与工作区</h3><p>这里是本机身份、工作目录和数据位置。</p></header>
            <div className="profile-card">
              <span className="avatar big" aria-hidden="true">{activeRole.name.slice(0, 1)}</span>
              <div>
                <strong>{activeRole.name}</strong>
                <span>{activeRole.category || '自定义'} · {activeRole.useCases || '自定义工作'}</span>
              </div>
              <button onClick={() => setSection('roles')}>编辑角色<ArrowUpRight size={13} /></button>
            </div>
            <div className="field-card">
              <h4>当前工作区</h4>
              <div className="field-row">
                <span className="value">{workspace.name}</span>
                <button disabled={!workspace.directory || !window.sagentDesktop} onClick={openFolder}><FolderOpen size={13} />打开文件夹</button>
                <button onClick={onEditWorkspace}>编辑</button>
              </div>
              <p className="hint path">{workspace.directory || '尚未选择目录'}</p>
            </div>
            <div className="field-card">
              <h4>本机数据</h4>
              <p className="hint">角色、API 配置、加密密钥和运行记录都保存在这里，更新应用不会清除。</p>
              <div className="field-row"><span className="path">{info?.data || '仅桌面版可读取'}</span></div>
            </div>
          </section>
        )}

        {section === 'roles' && (
          <section className="settings-pane" aria-label="角色与 API">
            <header><h3>角色与 API</h3><p>角色决定 AI 员工的说话方式与专业分工，API 决定用哪个模型。</p></header>
            <div className="settings-grid">
              <fieldset disabled={filling}>
                <legend>角色</legend>
                {drafting ? (
                  <>
                    <div className="inline-actions">
                      <button onClick={() => setDrafting(false)}>← 角色列表</button>
                      <button onClick={() => setRole({ ...role, id: id(), name: role.name ? `${role.name} 副本` : '', category: role.category || '自定义', useCases: role.useCases || '自定义工作' })}>复制角色</button>
                    </div>
                    <label>名称<input value={role.name} onChange={(e) => updateRole({ name: e.target.value })} /></label>
                    <label>适用场景<input value={role.useCases || ''} onChange={(e) => updateRole({ useCases: e.target.value })} /></label>
                    <label>人物描述<textarea rows={4} placeholder="既写性格与表达方式，也写能做什么、擅长什么"
                      value={role.description} onChange={(e) => updateRole({ description: e.target.value })} /></label>
                    <label>API<select value={role.provider} onChange={(e) => updateRole({ provider: e.target.value })}>
                      {providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select></label>
                    <label>模型覆盖<input placeholder="留空使用 API 默认模型" value={role.model} onChange={(e) => updateRole({ model: e.target.value })} /></label>
                    <div className="inline-actions">
                      <button onClick={fill}>{filling ? '补全中…' : 'AI 补全'}</button>
                      <button className="primary-button" onClick={() => { if (saveRole()) setDrafting(false) }}><Check size={13} />保存角色</button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="role-list-head">
                      <div className="category-chips">
                        <button className={clsx(roleCategory === '全部' && 'on')} onClick={() => setRoleCategory('全部')}>全部</button>
                        {roleCategories.map((category) => (
                          <button key={category} className={clsx(roleCategory === category && 'on')} onClick={() => setRoleCategory(category)}>{category}</button>
                        ))}
                      </div>
                      <button className="icon-btn" title="新建角色" aria-label="新建角色"
                        onClick={() => { setRole({ id: id(), name: '', description: '', provider: providers[0].id, model: '', category: '自定义', useCases: '' }); setDrafting(true) }}>
                        <Plus size={15} />
                      </button>
                    </div>
                    <div className="role-list">
                      {groupedRoles.filter((group) => roleCategory === '全部' || group.category === roleCategory).map((group) => (
                        <div className="role-group" key={group.category}>
                          <span className="role-group-label">{group.category}</span>
                          {group.roles.map((item) => (
                            <button key={item.id} className="role-item" onClick={() => { setRole(item); setDrafting(true) }}>
                              <span className="role-item-name">{item.name}{item.id === activeRole.id && <em>当前</em>}</span>
                              <span className="role-item-desc">{item.description}</span>
                            </button>
                          ))}
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </fieldset>
              <fieldset disabled={saving}>
                <legend>OpenAI 兼容 API</legend>
                <div className="inline-actions">
                  <select aria-label="编辑 API" value={providers.some((item) => item.id === provider.id) ? provider.id : ''} onChange={(e) => editProvider(providers.find((item) => item.id === e.target.value) || provider)}>
                    <option value="" disabled>新 API</option>
                    {providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                  <button onClick={() => editProvider({ id: id(), name: '', url: '', keyEnv: '', model: '' })}>＋ 新 API</button>
                </div>
                <label>显示名称<input value={provider.name} onChange={(e) => updateProvider({ name: e.target.value })} /></label>
                <label>API 地址<input placeholder="https://api.example.com/v1" value={provider.url} onChange={(e) => { setCredential((current) => ({ ...current, saved: false })); updateProvider({ url: e.target.value }) }} /></label>
                {credential.available ? (
                  <label>API Key<input type="password" autoComplete="new-password" spellCheck={false}
                    placeholder={credential.saved ? '已保存 · 可输入新 Key 替换' : '输入你的 API Key'}
                    value={apiKey} onChange={(e) => setApiKey(e.target.value)} /></label>
                ) : (
                  <label>密钥环境变量<input placeholder="EXAMPLE_API_KEY" value={provider.keyEnv} onChange={(e) => updateProvider({ keyEnv: e.target.value })} /></label>
                )}
                <label>默认模型<input value={provider.model} onChange={(e) => updateProvider({ model: e.target.value })} /></label>
                <div className="inline-actions">
                  <button className="primary-button" onClick={() => void changeCredential()}>{saving ? '保存中…' : '保存 API'}</button>
                  {credential.saved && <button onClick={() => void changeCredential(true)}>移除已保存的 Key</button>}
                </div>
              </fieldset>
            </div>
            {status && <p role="status">{status}</p>}
          </section>
        )}

        {section === 'update' && (
          <section className="settings-pane" aria-label="更新">
            <header><h3>更新</h3><p>安装版会自己检查并替换程序，不需要重新下载安装包。</p></header>
            <Updater />
            {status && <p role="status">{status}</p>}
          </section>
        )}

        {section === 'about' && (
          <section className="settings-pane" aria-label="关于">
            <header><h3>关于</h3><p>本地优先的 AI 组织与协作平台。</p></header>
            <div className="field-card">
              <h4>版本</h4>
              {[['Sagent', info?.version], ['Electron', info?.electron], ['Node.js', info?.node], ['平台', info?.platform]]
                .filter(([, value]) => Boolean(value))
                .map(([label, value]) => <div className="kv" key={label}><span>{label}</span><span>{value}</span></div>)}
              {!info && <p className="hint">浏览器预览不读取应用信息。</p>}
            </div>
            <div className="field-card">
              <h4>开源组件</h4>
              <div className="kv"><span>React · React Flow</span><span>MIT</span></div>
              <div className="kv"><span>lucide-react</span><span>ISC</span></div>
              <div className="kv"><span>electron-updater</span><span>MIT</span></div>
              <div className="kv"><span>OpenCode</span><span>MIT</span></div>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
