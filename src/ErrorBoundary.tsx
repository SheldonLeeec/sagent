import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { Refresh, X } from './icons'

/** 渲染出错时不要把整页打成白屏：留下一句人话、错误摘要和两个出口。 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('渲染失败', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="crash">
        <div className="crash-card">
          <div className="crash-mark"><X size={18} /></div>
          <h2>界面出错了</h2>
          <p>这一屏渲染失败，但数据还在。可以重载重试，或继续用其他部分。</p>
          <pre>{this.state.error.message}</pre>
          <div className="inline-actions">
            <button className="primary" onClick={() => window.location.reload()}><Refresh size={13} />重新加载</button>
            <button onClick={() => this.setState({ error: null })}>回到上一屏</button>
          </div>
        </div>
      </div>
    )
  }
}
