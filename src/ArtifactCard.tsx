import { useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactSpec } from './artifactSpec.ts'
import { buildShell, prepareSvg, readTokens, sameTokens } from './artifactShell.ts'
import type { Tokens } from './artifactShell.ts'
import { readFrameMessage } from './artifactBridge.ts'
import { readProbeMessage, summarizeProbe } from './artifactProbe.ts'
import type { ProbeReport } from './artifactProbe.ts'
import { scanSvg } from './artifactSvg.ts'
import { useArtifactContext } from './artifactContext.ts'
import { FormCard } from './FormCard.tsx'

/**
 * 产物卡：模型写的 SVG / HTML 挂在这里。
 *
 * 三条渲染路径，取舍都在下面写清：
 * - **纯 SVG 走内联**：文字可选中、可 Ctrl+F、继承主界面字体。前提是过白名单
 *   （内联 = 和主文档同一个运行时，一个 script 就能拿到整个应用）。
 * - **SVG 过不了白名单走 `<img>`**：图片文档不执行脚本，安全兜底。
 * - **HTML/表单走 iframe**：要跑脚本就必须隔离，主题靠 postMessage 热推，
 *   绝不重建 iframe —— 用户拖了一半的滑块不能在换主题时丢。
 */

const KIND_LABEL: Record<ArtifactSpec['kind'], string> = {
  svg: 'SVG',
  html: '交互',
  form: '表单',
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** 读当前主题变量，切主题时更新。盯 data-theme，比传 prop 干净 */
export function useThemeTokens(): Tokens {
  const [tokens, setTokens] = useState<Tokens>(() => readTokens())

  useEffect(() => {
    const target = document.documentElement
    const sync = () => {
      const next = readTokens(target)
      setTokens((prev) => (sameTokens(prev, next) ? prev : next))
    }
    const observer = new MutationObserver(sync)
    observer.observe(target, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
    sync()
    return () => observer.disconnect()
  }, [])

  return tokens
}

export type ArtifactHandlers = {
  /** 产物里点了某个元素：模型据此知道「你说的是哪一个」 */
  onSelect?: (target: { id: string; label: string }) => void
  /** 产物发起的追问，等价于用户说了一句话 */
  onAsk?: (text: string) => void
  /** 交互状态变了，宿主存下来用于「接着调」 */
  onState?: (patch: Record<string, unknown>) => void
}

export function ArtifactCard({ spec, onSelect, onAsk, onState }: { spec: ArtifactSpec } & ArtifactHandlers) {
  /**
   * 表单不走 iframe：它的正文是 JSON 字段定义，不是代码。
   * 分开成两个组件而不是在下面加一个分支，是因为表单不需要探针、不需要对照台、
   * 也不需要「5 秒没 ready」那套机制 —— 它根本没有沙箱。硬塞进来会让 hook 顺序跟着
   * kind 变，那是最难查的一类 bug。
   */
  if (spec.kind === 'form') return <FormCard spec={spec} />
  return <ArtifactFrame spec={spec} onSelect={onSelect} onAsk={onAsk} onState={onState} />
}

function ArtifactFrame({ spec, onSelect, onAsk, onState }: { spec: ArtifactSpec } & ArtifactHandlers) {
  const tokens = useThemeTokens()
  const ctx = useArtifactContext()
  /* 上下文里给了就用它 —— 卡片自己不知道在哪个会话里 */
  const ask = onAsk ?? ctx?.onAsk
  const openDesk = ctx?.onOpen
  /* 首帧快照：iframe 只按它建一次，之后靠消息热切 */
  const [initialTokens] = useState(tokens)
  const frameRef = useRef<HTMLIFrameElement | null>(null)

  const [autoHeight, setAutoHeight] = useState<number | null>(null)
  const [report, setReport] = useState<ProbeReport | null>(null)
  const [ready, setReady] = useState(false)
  const [stale, setStale] = useState(false)
  const [openReport, setOpenReport] = useState(false)

  const svgScan = useMemo(() => (spec.kind === 'svg' ? scanSvg(spec.body) : null), [spec.kind, spec.body])
  const inlineSvg = spec.kind === 'svg' && svgScan?.ok === true

  const image = useMemo(
    () => (spec.kind === 'svg' && !inlineSvg ? svgDataUrl(prepareSvg(spec.body, tokens)) : ''),
    [spec.kind, spec.body, tokens, inlineSvg],
  )

  const doc = useMemo(
    () => (spec.kind === 'svg' ? '' : buildShell({ body: spec.body, tokens: initialTokens })),
    [spec.kind, spec.body, initialTokens],
  )

  /* 主题热切：iframe 不重建，只推变量 */
  useEffect(() => {
    if (spec.kind === 'svg') return
    const win = frameRef.current?.contentWindow
    /* 沙箱是 opaque origin，targetOrigin 只能给 '*'；推的是主题色，不是秘密 */
    win?.postMessage({ t: 'theme', vars: tokens }, '*')
  }, [tokens, spec.kind])

  /* 上行消息。判据只能是 event.source，origin 在沙箱里永远是 "null" */
  useEffect(() => {
    if (spec.kind === 'svg') return
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      if (!frame || event.source !== frame.contentWindow) return

      const probe = readProbeMessage(event.data)
      if (probe) { setReport(probe); return }

      const msg = readFrameMessage(event.data)
      if (!msg) return
      if (msg.t === 'ready') { setReady(true); setStale(false); return }
      if (msg.t === 'height' && spec.height === undefined) { setAutoHeight(msg.h); return }
      if (msg.t === 'select') { onSelect?.({ id: msg.id, label: msg.label }); return }
      if (msg.t === 'ask') { ask?.(msg.text); return }
      if (msg.t === 'state') { onState?.(msg.patch) }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [spec.kind, spec.height, onSelect, ask, onState])

  /* 5 秒没 ready 就标未响应：不能让用户对着一个空白框等 */
  useEffect(() => {
    if (spec.kind === 'svg' || ready) return
    const timer = setTimeout(() => setStale(true), 5000)
    return () => clearTimeout(timer)
  }, [spec.kind, ready, doc])

  const verdict = summarizeProbe(report)
  const level = stale && !report ? 'bad' : verdict.level
  const label = stale && !report ? '未响应' : verdict.label
  const canShowReport = !stale && verdict.details.length > 0
  const height = spec.height ?? autoHeight ?? 340

  return (
    <div className="cb cb-artifact">
      <div className="cb-artifact-head">
        <span className="cb-artifact-title">{spec.title}</span>
        <span className="cb-artifact-kind">{KIND_LABEL[spec.kind]}</span>
        {spec.kind !== 'svg' && (
          <button
            className={`cb-artifact-check ${level}${canShowReport ? ' has-report' : ''}`}
            onClick={() => canShowReport && setOpenReport((open) => !open)}
            title={canShowReport ? '点开看明细' : undefined}
          >
            {label}
          </button>
        )}
        {openDesk && (
          <button className="cb-artifact-open" onClick={() => openDesk(spec.id)} title="在对照台打开">
            对照台
          </button>
        )}
        <span className="cb-artifact-id">{spec.id}</span>
      </div>

      {openReport && canShowReport && (
        <ul className="cb-artifact-report">
          {verdict.details.map((detail, index) => <li key={index}>{detail}</li>)}
        </ul>
      )}

      {spec.kind === 'svg' ? (
        inlineSvg ? (
          <div className="cb-artifact-svg-inline" dangerouslySetInnerHTML={{ __html: spec.body }} />
        ) : (
          <img className="cb-artifact-svg" src={image} alt={spec.title} />
        )
      ) : (
        <iframe
          ref={frameRef}
          className="cb-artifact-frame"
          title={spec.title}
          srcDoc={doc}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          style={{ height }}
        />
      )}

      {spec.warnings.length > 0 && (
        <div className="cb-artifact-warn">已修正：{spec.warnings.join('；')}</div>
      )}
    </div>
  )
}

/** 流式过程中还没闭合的产物：给个骨架，不要闪一段裸代码 */
export function ArtifactPending({ body }: { body: string }) {
  const title = /"title"\s*:\s*"([^"]{0,60})"/.exec(body)?.[1] ?? ''
  return (
    <div className="cb cb-artifact">
      <div className="cb-artifact-head">
        <span className="cb-artifact-title">{title || '正在生成产物'}</span>
        <span className="cb-artifact-kind">生成中</span>
      </div>
      <div className="cb-artifact-skeleton" />
    </div>
  )
}
