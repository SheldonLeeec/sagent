import { useEffect, useState } from 'react'
import { Folder, Check, X } from './icons'
import { api } from './api'
import type { BrowseResult } from './api'

/**
 * 文件夹选择器。
 *
 * 主路径是应用内的目录列表：不依赖系统弹窗，后台启动的服务也能用 ——
 * 原生对话框需要交互桌面，服务没有桌面时会「创建成功但永远看不见」，
 * 用户只看到按钮一直转。系统对话框保留成一个次要入口，能用就用。
 */
export function FolderPicker({ initial, onPick, onClose }: {
  initial?: string
  onPick: (path: string) => void
  onClose: () => void
}) {
  const [listing, setListing] = useState<BrowseResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [nativeError, setNativeError] = useState('')

  const load = async (path?: string) => {
    setLoading(true)
    setError('')
    try {
      const next = await api.browse(path)
      setListing(next)
    } catch (problem) {
      /* 上次待着的目录被删了：退回盘符列表，而不是卡在一个不存在的路径上 */
      if (path) {
        try {
          setListing(await api.browse())
          setError('这个目录打不开了，已退回磁盘列表')
        } catch {
          setError(problem instanceof Error ? problem.message : String(problem))
        }
      } else {
        setError(problem instanceof Error ? problem.message : String(problem))
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(initial?.trim() || undefined)
  }, [])

  const path = listing?.path ?? ''
  const entries = listing?.drives.length ? listing.drives : (listing?.dirs ?? [])

  return (
    <div className="modal-wrap folder-picker-wrap" onClick={onClose}>
      <div className="modal folder-picker" onClick={(event) => event.stopPropagation()}>
        <header>
          <h2>选择文件夹</h2>
          <button className="icon-btn" onClick={onClose} title="关闭">×</button>
        </header>

        <div className="fp-path">
          <button
            disabled={!listing?.parent || loading}
            onClick={() => load(listing?.parent ?? undefined)}
            title="上一级"
          >↑</button>
          <span title={path || '磁盘'}>{path || '这台电脑'}</span>
        </div>

        <div className="fp-list">
          {loading && <p className="fp-hint">读取中…</p>}
          {!loading && error && <p className="fp-warn">{error}</p>}
          {!loading && !entries.length && <p className="fp-hint">这里没有子文件夹</p>}
          {!loading && entries.map((entry) => (
            <button key={entry.path} className="fp-row" onClick={() => load(entry.path)}>
              <Folder size={14} />
              <span>{entry.name}</span>
            </button>
          ))}
        </div>

        <footer className="fp-foot">
          <div className="fp-native">
            <button
              onClick={async () => {
                setNativeError('')
                try {
                  const { path: picked } = await api.pickDirectory(path || undefined)
                  if (picked) onPick(picked)
                } catch (problem) {
                  setNativeError(problem instanceof Error ? problem.message : String(problem))
                }
              }}
            >用系统对话框</button>
            {nativeError && <span className="fp-warn">{nativeError}</span>}
          </div>
          <div className="fp-actions">
            <button onClick={onClose}><X size={13} />取消</button>
            <button className="primary" disabled={!path} onClick={() => onPick(path)}>
              <Check size={13} />选择这个文件夹
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
