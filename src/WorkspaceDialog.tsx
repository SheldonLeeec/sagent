import { useState } from 'react'
import { Check, Folder, X } from './icons'

/** 新建工作区：只要名字和目录，目录留空表示稍后再选。 */
export function WorkspaceDialog({ onClose, onCreate }: {
  onClose: () => void
  onCreate: (name: string, directory: string) => void
}) {
  const [name, setName] = useState('')
  const [directory, setDirectory] = useState('')

  const submit = () => {
    const trimmed = name.trim()
    if (!trimmed) return
    onCreate(trimmed, directory.trim())
  }

  return (
    <div className="modal-wrap" onClick={onClose}>
      <div className="modal ws-modal" onClick={(event) => event.stopPropagation()}>
        <header>
          <h2>新建工作区</h2>
          <button className="icon-btn" onClick={onClose} title="关闭">×</button>
        </header>
        <div className="ws-form">
          <label className="acc-field"><span>名称</span>
            <input autoFocus value={name} placeholder="例如：astrophoto" onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') submit() }} />
          </label>
          <label className="acc-field"><span>目录（可留空）</span>
            <input value={directory} placeholder="D:/Astro/pipeline" onChange={(event) => setDirectory(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') submit() }} />
          </label>
          <p className="ws-hint"><Folder size={12} />目录用于打开文件夹与「完全访问」，现在只做记录。</p>
          <div className="inline-actions">
            <button onClick={onClose}><X size={13} />取消</button>
            <button className="primary" disabled={!name.trim()} onClick={submit}><Check size={13} />创建</button>
          </div>
        </div>
      </div>
    </div>
  )
}
