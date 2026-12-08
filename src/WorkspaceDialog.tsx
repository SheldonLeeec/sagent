import { useState } from 'react'
import { Check, Folder, X } from './icons'
import { FolderPicker } from './FolderPicker'

/**
 * 新建工作区：名字 + 目录。
 *
 * 目录不是「顺手记一下」——它是 agent 的根：读代码、改文件、跑命令都只在这里面。
 * 空目录会让服务退回自己的启动目录（等于把程序自己当工作区），所以必须选。
 */
export function WorkspaceDialog({ onClose, onCreate }: {
  onClose: () => void
  onCreate: (name: string, directory: string) => void
}) {
  const [name, setName] = useState('')
  const [directory, setDirectory] = useState('')
  const [picking, setPicking] = useState(false)

  const ready = Boolean(name.trim() && directory.trim())

  const submit = () => {
    if (!ready) return
    onCreate(name.trim(), directory.trim())
  }

  const usePath = (path: string) => {
    setDirectory(path)
    /* 名称还空着就拿文件夹名当名字，省一次手打 */
    if (!name.trim()) {
      const base = path.split(/[\\/]/).filter(Boolean).pop()
      if (base) setName(base)
    }
    setPicking(false)
  }

  return (
    <>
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
            <label className="acc-field"><span>目录</span>
              <div className="ws-dir-row">
                <input value={directory} placeholder="D:/Astro/pipeline" onChange={(event) => setDirectory(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') submit() }} />
                <button type="button" onClick={() => setPicking(true)} title="浏览文件夹">
                  <Folder size={13} />浏览…
                </button>
              </div>
            </label>
            <p className="ws-hint"><Folder size={12} />agent 的读写和执行都只在这个目录下；它会成为这个工作区的根。</p>
            <div className="inline-actions">
              <button onClick={onClose}><X size={13} />取消</button>
              <button className="primary" disabled={!ready} onClick={submit}><Check size={13} />创建</button>
            </div>
          </div>
        </div>
      </div>

      {picking && (
        <FolderPicker
          initial={directory}
          onPick={usePath}
          onClose={() => setPicking(false)}
        />
      )}
    </>
  )
}
