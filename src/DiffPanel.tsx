import { useEffect, useMemo, useState } from 'react'
import { diffStat, diffLines, withContext } from './diff'
import type { DiffLine } from './diff'

/**
 * 这次回复到底改了什么。
 *
 * 有撤销按钮但看不见改动，等于「先斩后不奏」——用户只能整体回退，没法只判断
 * 某一行改得对不对。这里把台账里的 before/after 拿出来当场比。
 *
 * 数据源是台账而不是磁盘：磁盘上的文件可能已经被用户手工改过，
 * 拿它跟「改完」比会把别人的改动算进来。
 */

type ChangeDetail = {
  id: string
  rel: string
  kind: 'create' | 'update'
  at: number
  before: string
  after: string
  truncated: boolean
}

export function DiffPanel({ runId, onClose, onUndo }: {
  runId: string
  onClose: () => void
  onUndo?: () => void
}) {
  const [items, setItems] = useState<ChangeDetail[] | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    fetch(`/api/changes/${encodeURIComponent(runId)}/detail`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { changes?: ChangeDetail[] }) => {
        if (!alive) return
        const list = data.changes ?? []
        setItems(list)
        /* 默认展开第一条：只改了一个文件时，不该还要点一下才看得到 */
        setOpenId(list[0]?.id ?? null)
      })
      .catch(() => { if (alive) setError('读不到变更记录') })
    return () => { alive = false }
  }, [runId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  /**
   * 按文件合并。
   *
   * 台账是「一次写入一条」，同一个文件改三次就是三条记录。
   * 但用户要看的是「这个文件最后变成什么样」——三条并排只会让人以为
   * 改了三处不同地方。合并规则：最早的 before + 最后的 after。
   */
  const merged = useMemo(() => {
    const byRel = new Map<string, ChangeDetail>()
    for (const item of items ?? []) {
      const previous = byRel.get(item.rel)
      if (!previous) byRel.set(item.rel, { ...item })
      else byRel.set(item.rel, { ...previous, after: item.after, truncated: previous.truncated || item.truncated })
    }
    return [...byRel.values()]
  }, [items])

  return (
    <div className="diff-overlay" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="diff-panel" onClick={(event) => event.stopPropagation()}>
        <header className="diff-head">
          <span className="diff-title">这条回复改了什么</span>
          <span className="diff-sub">
            {items
              ? `${merged.length} 个文件${items.length > merged.length ? ` · ${items.length} 次写入` : ''}`
              : '读取中…'}
          </span>
          <div className="diff-head-actions">
            {onUndo && <button onClick={() => { onUndo(); onClose() }}>全部撤销</button>}
            <button onClick={onClose}>关闭</button>
          </div>
        </header>

        {error && <p className="diff-empty">{error}</p>}
        {!error && items && !merged.length && <p className="diff-empty">这条回复没有改文件</p>}

        <div className="diff-body">
          {merged.map((item) => {
            const lines = diffLines(item.before, item.after)
            const stat = diffStat(lines)
            const shown: DiffLine[] = withContext(lines, 3)
            const opened = openId === item.id
            return (
              <section className={`diff-file${opened ? ' open' : ''}`} key={item.id}>
                <button className="diff-file-head" type="button" onClick={() => setOpenId(opened ? null : item.id)}>
                  <span className="diff-file-name">{item.rel}</span>
                  <span className="diff-file-kind">{item.kind === 'create' ? '新建' : '修改'}</span>
                  <span className="diff-stat">
                    {stat.added > 0 && <span className="plus">+{stat.added}</span>}
                    {stat.removed > 0 && <span className="minus">−{stat.removed}</span>}
                    {stat.added === 0 && stat.removed === 0 && <span className="flat">无变化</span>}
                  </span>
                </button>

                {opened && (
                  <div className="diff-lines">
                    {item.truncated && <div className="diff-trunc">文件太大，只比了前 240KB</div>}
                    {shown.map((line, index) => (
                      <div className={`diff-line ${line.type}`} key={index}>
                        <span className="diff-no">{line.oldNo ?? ''}</span>
                        <span className="diff-no">{line.newNo ?? ''}</span>
                        <span className="diff-text">{line.text || ' '}</span>
                      </div>
                    ))}
                    {lines.length > shown.length && (
                      <div className="diff-trunc">还有 {lines.length - shown.length} 行没显示（只留改动附近的 3 行）</div>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
