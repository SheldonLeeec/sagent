import { useState } from 'react'
import { ArrowLeft, Check, Cpu, Folder, Plus, Refresh, Shield, Users, Wand } from './icons'
import { roles } from './data'

type Section = 'account' | 'roles' | 'update' | 'about'
const navItems: { id: Section; label: string }[] = [
  { id: 'account', label: '账户与工作区' },
  { id: 'roles', label: '角色与 API' },
  { id: 'update', label: '更新' },
  { id: 'about', label: '关于' },
]

export function SettingsView({ onClose }: { onClose: () => void }) {
  const [section, setSection] = useState<Section>('account')
  return (
    <div className="settings">
      <div className="settings-nav">
        <button className="settings-back" onClick={onClose}><ArrowLeft size={14} />返回</button>
        {navItems.map((item) => (
          <button key={item.id} className={section === item.id ? 'on' : ''} onClick={() => setSection(item.id)}>
            {item.label}
          </button>
        ))}
        <span className="ver">Sagent 0.1.0 · 本地</span>
      </div>

      <div className="settings-pane">
        {section === 'account' && <AccountPane onEditRoles={() => setSection('roles')} />}
        {section === 'roles' && <RolesPane />}
        {section === 'update' && <UpdatePane />}
        {section === 'about' && <AboutPane />}
      </div>
    </div>
  )
}

function AccountPane({ onEditRoles }: { onEditRoles: () => void }) {
  return (
    <>
      <header><h3>账户与工作区</h3><p>当前角色决定谁在回答你，工作区决定它能碰哪些文件。</p></header>
      <div className="profile-card">
        <span className="avatar">实</span>
        <div>
          <strong>实现工程师</strong>
          <span>研发 · deepseek-chat</span>
        </div>
        <button onClick={onEditRoles}>编辑角色</button>
      </div>
      <div className="kv">
        <div className="kv-row"><span>工作区</span><strong>sagent</strong></div>
        <div className="kv-row"><span>目录</span><strong>D:\Apps\sagent</strong></div>
        <div className="kv-row"><span>本机数据</span><strong>%APPDATA%\Sagent</strong></div>
      </div>
      <div className="inline-actions">
        <button><Folder size={13} />打开文件夹</button>
        <button><Shield size={13} />完全访问</button>
      </div>
    </>
  )
}

const INITIAL_CATEGORIES = ['协作', '研发', '研究', '写作']

/** 壳子里的本地“润色”：规整标点、补齐结论句，不调用模型。 */
function polish(name: string, text: string) {
  const body = text.trim()
  const head = name.trim() ? `${name.trim()}：` : ''
  const sentences = body
    ? body.split(/[。；\n]+/).map((part) => part.trim()).filter(Boolean).join('；')
    : '负责把这类工作做到可以直接交付'
  return `${head}${sentences}。遇到信息不足时先说明假设，再给结论。`
}

function RolesPane() {
  const [drafting, setDrafting] = useState(false)
  const [category, setCategory] = useState('全部')
  const [categories, setCategories] = useState(INITIAL_CATEGORIES)
  const [adding, setAdding] = useState(false)
  const [newCategory, setNewCategory] = useState('')
  const [name, setName] = useState('')
  const [useCases, setUseCases] = useState('')
  const [description, setDescription] = useState('')
  const [roleCategory, setRoleCategory] = useState('研发')
  const [polishing, setPolishing] = useState(false)

  const visible = roles.filter((role) => category === '全部' || role.category === category)

  const startNew = () => {
    setName('')
    setUseCases('')
    setDescription('')
    setRoleCategory(categories[0] ?? '研发')
    setDrafting(true)
  }

  const runPolish = () => {
    setPolishing(true)
    window.setTimeout(() => {
      setDescription((current) => polish(name || useCases, current))
      setPolishing(false)
    }, 500)
  }

  const addCategory = () => {
    const value = newCategory.trim()
    if (value && !categories.includes(value)) setCategories((current) => [...current, value])
    setNewCategory('')
    setAdding(false)
  }

  if (drafting) {
    return (
      <>
        <button className="link-back" onClick={() => setDrafting(false)}><ArrowLeft size={13} />返回角色列表</button>
        <header style={{ marginTop: 10 }}>
          <h3>{name ? `编辑「${name}」` : '新建角色'}</h3>
          <p>角色决定说话方式与专业分工，API 决定用哪个模型。</p>
        </header>
        <div className="field"><span>名称</span><input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：性能工程师" /></div>
        <div className="field"><span>适用场景</span><input value={useCases} onChange={(event) => setUseCases(event.target.value)} placeholder="例如：排查慢查询与内存问题" /></div>
        <div className="field">
          <span className="field-label">
            人物描述
            <button className="ghost-mini" onClick={runPolish} disabled={polishing} title="壳子：本地模拟润色">
              <Wand size={12} />{polishing ? '润色中…' : 'AI 润色'}
            </button>
          </span>
          <textarea rows={4} value={description} onChange={(event) => setDescription(event.target.value)}
            placeholder="一段话说清语气和专长" />
        </div>
        <div className="field">
          <span>分类</span>
          <select value={roleCategory} onChange={(event) => setRoleCategory(event.target.value)}>
            {categories.map((item) => <option key={item}>{item}</option>)}
          </select>
        </div>
        <div className="field"><span>API</span><select><option>DeepSeek</option><option>OpenAI 兼容</option></select></div>
        <div className="field"><span>模型覆盖</span><input placeholder="留空使用 API 默认模型" /></div>
        <div className="inline-actions">
          <button onClick={() => setDrafting(false)}>取消</button>
          <button className="primary" onClick={() => setDrafting(false)}><Check size={13} />保存角色</button>
        </div>
      </>
    )
  }

  return (
    <>
      <header><h3>角色与 API</h3><p>共 {roles.length} 个角色，按分类筛选后点任意角色进入编辑。</p></header>
      <div className="category-chips">
        <button className={category === '全部' ? 'on' : ''} onClick={() => setCategory('全部')}>全部</button>
        {categories.map((item) => (
          <button key={item} className={item === category ? 'on' : ''} onClick={() => setCategory(item)}>{item}</button>
        ))}
        {adding ? (
          <input className="category-input" autoFocus value={newCategory} placeholder="新分类名"
            onChange={(event) => setNewCategory(event.target.value)}
            onBlur={addCategory}
            onKeyDown={(event) => {
              if (event.key === 'Enter') addCategory()
              if (event.key === 'Escape') { setNewCategory(''); setAdding(false) }
            }} />
        ) : (
          <button className="chip-add" title="新建分类" onClick={() => setAdding(true)}><Plus size={12} />分类</button>
        )}
        <button className="chip-add" title="新建角色" onClick={startNew}><Plus size={12} />角色</button>
      </div>
      <div className="role-list">
        {categories.map((group) => {
          const list = visible.filter((role) => role.category === group)
          if (!list.length) return null
          return (
            <div className="role-group" key={group}>
              <span className="role-group-label">{group}</span>
              {list.map((role) => (
                <button className="role-item" key={role.id}
                  onClick={() => {
                    setName(role.name)
                    setUseCases('')
                    setDescription(role.description)
                    setRoleCategory(role.category)
                    setDrafting(true)
                  }}>
                  <span className="role-name">{role.name}{role.id === 'implementer' && <em>当前</em>}</span>
                  <span className="role-desc">{role.description}</span>
                </button>
              ))}
            </div>
          )
        })}
      </div>
    </>
  )
}

function UpdatePane() {
  return (
    <>
      <header><h3>更新</h3><p>从本机更新源检查新版本，下载完成后重启安装。</p></header>
      <div className="kv">
        <div className="kv-row"><span>当前版本</span><strong>0.1.0</strong></div>
        <div className="kv-row"><span>更新源</span><strong>http://127.0.0.1:4319/latest</strong></div>
      </div>
      <div className="inline-actions">
        <button><Refresh size={13} />检查更新</button>
      </div>
      <p style={{ marginTop: 14, color: 'var(--muted-2)', fontSize: 11.5 }}>尚未检查。更新仅在本地进行，不上传任何数据。</p>
    </>
  )
}

function AboutPane() {
  const rows = [
    ['Sagent', '0.1.0（UI 壳子）'],
    ['运行环境', '浏览器预览'],
    ['界面依赖', 'React 19'],
    ['图标', '内置 SVG'],
  ]
  return (
    <>
      <header><h3>关于</h3><p>本地优先的多角色 Agent 工作台。</p></header>
      <div className="kv">
        {rows.map(([key, value]) => (
          <div className="kv-row" key={key}><span>{key}</span><strong>{value}</strong></div>
        ))}
      </div>
      <div className="inline-actions">
        <button><Users size={13} />项目说明</button>
        <button><Cpu size={13} />开源许可</button>
      </div>
    </>
  )
}
