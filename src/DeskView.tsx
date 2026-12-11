import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { artifactApi } from './api'
import type { ArtifactView } from './api'
import { buildShell, prepareSvg } from './artifactShell'
import { scanSvg } from './artifactSvg'
import { useThemeTokens } from './ArtifactCard'
import { diffLines, diffStat } from './diff'

/**
 * 对照台。
 *
 * 存在的理由只有一个：**同时看两个以上才成立的事**。所以它不做自由画布 ——
 * 三种固定布局（单窗 / 双栏 / 三栏设备宽度）覆盖了几乎所有对照场景：
 * 版本 A/B、手机/平板/桌面、改版前后。
 *
 * 缩放算法和设计工具一样：按目标宽度渲染，再 `transform: scale` 塞进窗格。
 * 这样媒体查询仍然按真实宽度生效，而不是按窗格宽度。
 */

type Layout = 'single' | 'duo' | 'triple'

const TRIPLE_WIDTHS = [375, 768, 1440]

function Pane({
  item,
  virtualWidth,
  onScroll,
  registerScroll,
}: {
  item: ArtifactView
  /** 给了就按这个 CSS 宽度渲染、再等比缩进窗格（设备宽度对照） */
  virtualWidth?: number
  onScroll?: (ratio: number) => void
  registerScroll?: (el: HTMLDivElement | null) => void
}) {
  const tokens = useThemeTokens()
  const box = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(1)
  const [virtualHeight, setVirtualHeight] = useState(900)

  useEffect(() => {
    if (!virtualWidth) return
    const el = box.current
    if (!el) return
    const apply = () => {
      const width = Math.max(1, el.clientWidth - 2)
      const k = Math.min(1, width / virtualWidth)
      setScale(k)
      /* 按缩放比反推虚拟高度，让三个窗格的「可见高度」一致。
         否则 1440 那一栏缩完只剩一小条，看着像页面断了。 */
      setVirtualHeight(Math.max(400, Math.round((el.clientHeight - 2) / k)))
    }
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    apply()
    return () => observer.disconnect()
  }, [virtualWidth])

  const height = virtualWidth ? virtualHeight : 1800

  const inner = useMemo(() => {
    if (item.kind === 'svg') return null
    return buildShell({ body: item.code, tokens })
  }, [item.kind, item.code, tokens])

  const svg = useMemo(() => (item.kind === 'svg' ? scanSvg(item.code) : null), [item.kind, item.code])

  const track = (event: React.UIEvent<HTMLDivElement>) => {
    if (!onScroll) return
    const el = event.currentTarget
    const max = Math.max(1, el.scrollHeight - el.clientHeight)
    onScroll(el.scrollTop / max)
  }

  return (
    <div
      className="desk-pane-body"
      ref={(el) => { box.current = el; registerScroll?.(el) }}
      onScroll={track}
    >
      <div className="desk-scroll">
        <div
          style={virtualWidth
            ? { width: virtualWidth, height, transform: `scale(${scale})`, transformOrigin: 'top left' }
            : { height }}
        >
          {item.kind === 'svg' ? (
            svg?.ok ? (
              <div className="desk-svg" dangerouslySetInnerHTML={{ __html: item.code }} />
            ) : (
              <img className="desk-svg" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(prepareSvg(item.code, tokens))}`} alt={item.title} />
            )
          ) : (
            <iframe
              className="desk-frame"
              title={`${item.title} v${item.version}`}
              srcDoc={inner ?? ''}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              style={{ width: virtualWidth ?? '100%', height }}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export function DeskView({
  conversationId,
  slug,
  onClose,
}: {
  conversationId: string
  slug: string
  onClose: () => void
}) {
  const [versions, setVersions] = useState<ArtifactView[]>([])
  const [layout, setLayout] = useState<Layout>('triple')
  const [left, setLeft] = useState(0)
  const [right, setRight] = useState(1)
  const [syncScroll, setSyncScroll] = useState(true)
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lastChange, setLastChange] = useState('')

  const panes = useRef<(HTMLDivElement | null)[]>([])

  const reload = useCallback(() => {
    artifactApi.versions(conversationId, slug)
      .then((result) => {
        setVersions(result.versions)
        setLeft(0)
        setRight(Math.min(1, result.versions.length - 1))
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }, [conversationId, slug])

  useEffect(() => { reload() }, [reload])

  /* 同步滚动：按比例推给其它窗格，而不用逐像素对齐 —— 内容高度不同才对得上 */
  const broadcast = (ratio: number, self: number) => {
    if (!syncScroll) return
    panes.current.forEach((el, index) => {
      if (!el || index === self) return
      el.scrollTop = ratio * Math.max(1, el.scrollHeight - el.clientHeight)
    })
  }

  const latest = versions[0]
  const current = versions[left] ?? latest

  const revise = async () => {
    if (!instruction.trim() || busy) return
    setBusy(true); setError(''); setLastChange('')
    try {
      const before = current?.code ?? ''
      const result = await artifactApi.revise(conversationId, slug, instruction.trim())
      const stat = diffStat(diffLines(before, result.artifact.code))
      setLastChange(`+${stat.added} −${stat.removed}`)
      setInstruction('')
      reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const revert = async (version: number) => {
    setBusy(true); setError('')
    try {
      await artifactApi.revert(conversationId, slug, version)
      reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!latest) {
    return (
      <aside className="desk">
        <div className="desk-head"><strong>对照台</strong><button className="ghost" onClick={onClose}>关闭</button></div>
        <div className="desk-empty">{error || '还没有落库的产物。'}</div>
      </aside>
    )
  }

  const paneItems = layout === 'triple'
    ? TRIPLE_WIDTHS.map(() => current)
    : layout === 'duo'
      ? [versions[left] ?? latest, versions[right] ?? latest]
      : [current]

  return (
    <aside className="desk">
      <div className="desk-head">
        <strong>{latest.title}</strong>
        <span className="desk-slug">{slug}</span>
        <div className="desk-actions">
          <div className="tabs">
            <button className={layout === 'single' ? 'on' : ''} onClick={() => setLayout('single')}>单窗</button>
            <button className={layout === 'duo' ? 'on' : ''} onClick={() => setLayout('duo')}>双栏</button>
            <button className={layout === 'triple' ? 'on' : ''} onClick={() => setLayout('triple')}>三栏</button>
          </div>
          <button className={`ghost${syncScroll ? ' on' : ''}`} onClick={() => setSyncScroll((v) => !v)}>同步滚动</button>
          <button className="ghost" onClick={onClose}>关闭</button>
        </div>
      </div>

      {layout !== 'single' && (
        <div className="desk-vers">
          {layout === 'duo' ? (
            <>
              <label>左<select value={left} onChange={(e) => setLeft(Number(e.target.value))}>
                {versions.map((item, index) => <option key={item.version} value={index}>v{item.version}</option>)}
              </select></label>
              <label>右<select value={right} onChange={(e) => setRight(Number(e.target.value))}>
                {versions.map((item, index) => <option key={item.version} value={index}>v{item.version}</option>)}
              </select></label>
            </>
          ) : (
            <span>按 375 / 768 / 1440 渲染同一份代码</span>
          )}
          <span className="desk-hint">{layout === 'duo' ? '双栏用来比两个版本' : '三个窗格的可见高度一致'}</span>
        </div>
      )}

      <div className={`desk-grid ${layout}`}>
        {paneItems.map((item, index) => (
          <div className="desk-pane" key={`${item?.version ?? 0}-${index}`}>
            <div className="desk-pane-head">
              <span>v{item?.version ?? '?'}</span>
              <span>{layout === 'triple' ? `${TRIPLE_WIDTHS[index]}px` : `${item?.kind ?? ''}`}</span>
            </div>
            {item && (
              <Pane
                item={item}
                virtualWidth={layout === 'triple' ? TRIPLE_WIDTHS[index] : undefined}
                onScroll={(ratio) => broadcast(ratio, index)}
                registerScroll={(el) => { panes.current[index] = el }}
              />
            )}
          </div>
        ))}
      </div>

      <div className="desk-foot">
        <div className="desk-versions">
          {versions.map((item) => (
            <button key={item.version} className="ghost" disabled={busy} onClick={() => revert(item.version)}>
              回到 v{item.version}
            </button>
          ))}
          {lastChange && <span className="desk-diff">改动 {lastChange}</span>}
        </div>
        <div className="desk-revise">
          <input
            value={instruction}
            placeholder="一句话改一版，例如：把圆角改小、标题再大一号"
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void revise() }}
            disabled={busy}
          />
          <button className="primary" onClick={() => void revise()} disabled={busy || !instruction.trim()}>
            {busy ? '改…' : '改一版'}
          </button>
        </div>
        {error && <div className="desk-error">{error}</div>}
      </div>
    </aside>
  )
}
