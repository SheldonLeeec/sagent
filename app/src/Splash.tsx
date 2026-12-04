import { useEffect, useRef, useState } from 'react'
import './splash.css'

const MIN_MS = 1700
const FADE_MS = 480

/**
 * 开机动画：轨道上的三个节点代表对话、会议、工作流三种模式，
 * 绕中心收敛的 S 标。等本机服务就绪且至少演完一轮再退场。
 */
export function Splash({ ready, onDone }: { ready: boolean; onDone: () => void }) {
  const [leaving, setLeaving] = useState(false)
  const startedAt = useRef(Date.now())

  useEffect(() => { startedAt.current = Date.now() }, [])

  useEffect(() => {
    if (!ready) return
    const remain = Math.max(0, MIN_MS - (Date.now() - startedAt.current))
    const leave = setTimeout(() => setLeaving(true), remain)
    const done = setTimeout(onDone, remain + FADE_MS)
    return () => { clearTimeout(leave); clearTimeout(done) }
  }, [ready, onDone])

  return (
    <div className="splash" data-leaving={leaving} role="status" aria-live="polite" aria-label="Sagent 正在启动">
      <div className="splash-inner">
        <div className="splash-stage" aria-hidden="true">
          <svg viewBox="0 0 200 200" className="splash-svg">
            <defs>
              <linearGradient id="splash-stroke" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#7fd6b0" />
                <stop offset="1" stopColor="#6f9ed6" />
              </linearGradient>
            </defs>
            <circle className="ring ring-1" cx="100" cy="100" r="74" />
            <circle className="ring ring-2" cx="100" cy="100" r="52" />
            <path className="link" d="M100 26 L164 137 L36 137 Z" />
          </svg>
          <div className="splash-core"><span>S</span></div>
          <span className="node node-1" />
          <span className="node node-2" />
          <span className="node node-3" />
        </div>
        <div className="splash-title">Sagent</div>
        <p className="splash-sub">本地优先的 AI 组织与协作</p>
        <div className="splash-bar"><span /></div>
      </div>
    </div>
  )
}
