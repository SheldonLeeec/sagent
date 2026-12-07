import { useMemo, useState } from 'react'
import { withCsp } from './sandboxCsp.ts'

/**
 * 沙箱产物：模型写的 HTML 只在 iframe 里跑。
 *
 * 三道约束（缺一条就等于把主文档交出去）：
 * 1. `sandbox="allow-scripts"` —— 不给 allow-same-origin，脚本拿不到父页面；
 * 2. 注入 CSP —— 默认全禁，只放行内联样式、白名单 CDN 与图片；
 * 3. 聊天里只放预览卡，点「放大」才铺开，不占满正文。
 *
 * 注意：CSP 是 iframe **文档内部**的 meta，用来限制外连；父页面的隔离靠 sandbox。
 */
export function Sandbox({ html }: { html: string }) {
  const [expanded, setExpanded] = useState(false)
  const doc = useMemo(() => withCsp(html), [html])
  const empty = !html.trim()

  if (empty) return null

  return (
    <div className={`cb cb-sandbox${expanded ? ' expanded' : ''}`}>
      <div className="cb-sandbox-head">
        <span className="cb-sandbox-tag">交互产物</span>
        <span className="cb-sandbox-hint">在隔离沙箱里运行，不接触页面</span>
        <button className="cb-sandbox-btn" onClick={() => setExpanded((value) => !value)}>
          {expanded ? '收起' : '放大'}
        </button>
      </div>
      <iframe
        className="cb-sandbox-frame"
        title="交互产物"
        srcDoc={doc}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading="lazy"
      />
    </div>
  )
}
