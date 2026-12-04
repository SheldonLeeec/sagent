import { useEffect, useState } from 'react'

export type UpdateState = {
  status: 'unsupported' | 'idle' | 'checking' | 'available' | 'none' | 'downloading' | 'downloaded' | 'installing' | 'error'
  current: string
  version: string
  percent: number
  bytes: number
  total: number
  error: string
  notes: string
  feed: string
  autoCheck: boolean
}

const hints: Record<UpdateState['status'], string> = {
  unsupported: '源码运行不会自动更新，安装版才会检查和替换程序。',
  idle: '尚未检查。启动约 8 秒后会自动检查一次。',
  checking: '正在连接更新源…',
  available: '发现新版本，可以开始下载。',
  none: '当前已是最新版本。',
  downloading: '正在下载，仅传输改动过的数据块。',
  downloaded: '下载完成，重启后完成安装。',
  installing: '正在关闭本机服务并启动安装程序…',
  error: '检查或下载失败。',
}

function size(bytes: number) {
  if (!bytes) return ''
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export function Updater() {
  const api = window.sagentDesktop?.update
  const [state, setState] = useState<UpdateState | null>(null)
  const [feed, setFeed] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!api) return
    let alive = true
    api.state().then((next) => {
      if (!alive) return
      setState(next)
      setFeed(next.feed)
    }).catch(() => {})
    const unsubscribe = api.onState((next) => { if (alive) setState(next) })
    return () => {
      alive = false
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [api])

  const run = async (action: () => Promise<UpdateState>) => {
    setBusy(true)
    setMessage('')
    try {
      setState(await action())
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const saveSource = async () => {
    if (!api) return
    setBusy(true)
    setMessage('')
    try {
      const next = await api.source({ url: feed, autoCheck: state?.autoCheck !== false })
      setState(next)
      setFeed(next.feed)
      setMessage('更新源已保存')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  if (!window.sagentDesktop) {
    return <p className="update-hint">浏览器预览不检查更新。安装版会在本机保存更新设置，并在启动后自动检查。</p>
  }

  const status = state?.status || 'idle'
  const version = state?.version || ''
  const available = status === 'available' || status === 'downloading' || status === 'downloaded'
  return (
    <section className="update-card" aria-label="应用更新">
      <header>
        <h3>更新</h3>
        <span className="update-version">
          当前 {state?.current || '—'}{available && version ? ` → 可用 ${version}` : ''}
        </span>
      </header>
      <p className="update-hint">{hints[status]}</p>
      {status === 'error' && state?.error && <p className="update-error" role="alert">{state.error}</p>}
      {status === 'downloading' && (
        <div className="update-progress" role="progressbar" aria-valuenow={Math.round(state?.percent || 0)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${Math.max(2, state?.percent || 0)}%` }} />
          <em>{Math.round(state?.percent || 0)}%{state?.total ? ` · ${size(state.bytes)} / ${size(state.total)}` : ''}</em>
        </div>
      )}
      {status === 'downloaded' && state?.notes && <p className="update-notes">{state.notes}</p>}
      <div className="inline-actions">
        {status === 'available' && <button className="primary-button" disabled={busy} onClick={() => void run(() => api!.download())}>下载新版本</button>}
        {status === 'downloaded'
          ? <button className="primary-button" disabled={busy} onClick={() => void run(() => api!.install())}>重启并安装</button>
          : status !== 'downloading' && status !== 'installing' && (
            <button disabled={busy || status === 'unsupported'} onClick={() => void run(() => api!.check())}>
              {status === 'checking' ? '检查中…' : '检查更新'}
            </button>
          )}
      </div>
      <label className="update-source">更新源
        <input value={feed} spellCheck={false} placeholder="http://127.0.0.1:4319/latest"
          onChange={(event) => setFeed(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void saveSource() }} />
      </label>
      <div className="inline-actions">
        <button disabled={busy || feed.trim() === state?.feed} onClick={() => void saveSource()}>保存更新源</button>
        <span className="update-hint">局域网内可指向发布机的地址，例如 http://192.168.1.20:4319/latest</span>
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  )
}
